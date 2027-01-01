import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest'
import { cidForRecord } from '@atproto/repo'
import { RecipeIndex } from '../db.mjs'
import { createIngestor } from '../ingest.mjs'
import { createAppView, createRateLimiter, MAX_RATE_LIMIT_WINDOWS } from '../server.mjs'
import { makeDevice, bindingRecord, signedRecipeRecord, perDeviceBindingEntry } from './signed-fixtures.mjs'

// Local entry helpers (same shape as ingest.appview-test.mjs): the repo
// rkey IS the record's longtableId (S16), so the entry uses the record's
// own id as its rkey.
function recipeEntry(rkey, rec, cid = `cid-${rkey}`) {
  return { collection: 'kitchen.longtable.recipe', rkey: rec?.longtableId ?? rkey, cid, record: rec }
}
function bindingEntryFor(d, accountDid) {
  return { collection: 'kitchen.longtable.pubkey', rkey: 'self', cid: 'cid-pk', record: bindingRecord(d, accountDid) }
}

const DID = 'did:plc:fakeauthor'
const OTHER = 'did:plc:fakeother'

function fakeProvider(state) {
  return async (did) => {
    if (state.error) throw state.error
    return { did, commitCid: 'bafyfakecommit', records: state.records ?? [] }
  }
}

const quietLog = { info() {}, warn() {}, error() {} }

describe('Wave 6 D5: ingestClaim reason distinguishes validation from signature', () => {
  let index, state, ingestor, device
  beforeEach(() => {
    index = new RecipeIndex(':memory:')
    state = { records: [] }
    device = makeDevice()
    ingestor = createIngestor({
      index,
      repoStateProvider: fakeProvider(state),
      pdsUrl: 'http://localhost:2583',
      log: quietLog,
    })
  })
  afterEach(() => index.close())

  it('ingestClaim: an invalid record present in the verified repo is dropped as validation-rejected', async () => {
    // Bare-string image ref: fails validateRecipeRecord (Int M1/S16)
    // before any crypto check, so the signature gate never runs.
    const record = signedRecipeRecord(device, DID, 'Bare Ref Soup', ['1 egg'])
    record.images = [{ ref: 'bafyimg1' }]
    const cid = (await cidForRecord(record)).toString()
    state.records = [
      { collection: 'kitchen.longtable.recipe', rkey: 'lt-bare-ref-soup', cid, record },
      bindingEntryFor(device, DID),
    ]
    const res = await ingestor.ingestClaim({
      did: DID,
      collection: 'kitchen.longtable.recipe',
      rkey: 'lt-bare-ref-soup',
      record,
    })
    expect(res.indexed).toBe(false)
    expect(res.reason).toBe('validation-rejected')
    expect(ingestor.stats.validationRejected).toBe(1)
    expect(ingestor.stats.signatureRejected).toBe(0)
    expect(index.count()).toBe(0)
  })

  it('ingestClaim: a well-formed tampered record still reports device-signature-rejected', async () => {
    const tampered = signedRecipeRecord(device, DID, 'Genuine Borscht', ['3 beets', '1 onion'])
    tampered.ingredients = [...tampered.ingredients, '1 cup motor oil']
    const cid = (await cidForRecord(tampered)).toString()
    state.records = [
      { collection: 'kitchen.longtable.recipe', rkey: 'lt-genuine-borscht', cid, record: tampered },
      bindingEntryFor(device, DID),
    ]
    const res = await ingestor.ingestClaim({
      did: DID,
      collection: 'kitchen.longtable.recipe',
      rkey: 'lt-genuine-borscht',
      record: tampered,
    })
    expect(res.indexed).toBe(false)
    expect(res.reason).toBe('device-signature-rejected')
    expect(ingestor.stats.signatureRejected).toBe(1)
    expect(ingestor.stats.validationRejected).toBe(0)
  })
})

describe('Wave 6 NEW-M13: firehose reconcile coalescing', () => {
  it('a burst of frames for one DID enqueues one reconcile; another DID still queues', async () => {
    const index = new RecipeIndex(':memory:')
    const calls = []
    let release
    const gate = new Promise((r) => {
      release = r
    })
    const ingestor = createIngestor({
      index,
      repoStateProvider: async (did) => {
        calls.push(did)
        await gate
        return { did, records: [] }
      },
      pdsUrl: 'http://localhost:2583',
      log: quietLog,
    })
    try {
      const frame = () => ({ op: 1, t: '#commit' })
      const body = (did) => ({ repo: did, ops: [{ action: 'create', path: 'kitchen.longtable.recipe/x', cid: null }] })
      expect(ingestor.handleFrame(frame(), body(DID))).toBe(true)
      expect(ingestor.queuedReconciles).toBe(1)
      // Same DID again while the reconcile is still running: coalesced,
      // not a second full reconcile.
      expect(ingestor.handleFrame(frame(), body(DID))).toBe(true)
      expect(ingestor.queuedReconciles).toBe(1)
      expect(ingestor.stats.coalesced).toBe(1)
      // A different DID still queues behind it.
      expect(ingestor.handleFrame(frame(), body(OTHER))).toBe(true)
      expect(ingestor.queuedReconciles).toBe(2)
      release()
      // F4 follow-through (2026-12-31 review): the coalesced second
      // frame marked the DID dirty — the in-flight reconcile may have
      // listed the repo before that commit landed — so ONE follow-up
      // reconcile runs after the queue drains. (The old expectation
      // [DID, OTHER] pinned the lost-commit race the revived AppView
      // e2e exposed.)
      const deadline = Date.now() + 5000
      while (calls.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      await ingestor.pending
      expect(calls).toEqual([DID, OTHER, DID])
      expect(ingestor.queuedReconciles).toBe(0)
    } finally {
      index.close()
    }
  })
})

describe('Wave 6 N-L1: sweep yields between DIDs (per-DID queue items)', () => {
  it('a firehose frame for a later DID queues while the sweep is on an earlier one, and the sweep skips it', async () => {
    const index = new RecipeIndex(':memory:')
    const deviceA = makeDevice()
    const deviceB = makeDevice()
    const recordsByDid = {
      [DID]: [
        recipeEntry('a', signedRecipeRecord(deviceA, DID, 'Alpha Soup', ['1 egg'])),
        perDeviceBindingEntry(deviceA, DID, 'cid-pk-a'),
      ],
      [OTHER]: [
        recipeEntry('b', signedRecipeRecord(deviceB, OTHER, 'Beta Stew', ['2 potatoes'])),
        perDeviceBindingEntry(deviceB, OTHER, 'cid-pk-b'),
      ],
    }
    // Seed the index directly so listDids() has both DIDs.
    for (const [did, device] of [[DID, deviceA], [OTHER, deviceB]]) {
      const rec = signedRecipeRecord(device, did, did === DID ? 'Alpha Soup' : 'Beta Stew', ['1 egg'])
      index.upsert({
        uri: `at://${did}/kitchen.longtable.recipe/seed`,
        did,
        rkey: 'seed',
        cid: 'cid-seed',
        record: { ...rec, deviceDid: device.deviceDid, deviceSignature: 'c2lnbmF0dXJl' },
        deviceKey: device.devicePublicKey,
      })
    }
    // Gates arm the provider per DID before the sweep starts, so the
    // first sweep reconcile blocks deterministically.
    let releaseFirst
    let releaseOther
    const gates = {
      [DID]: new Promise((r) => { releaseFirst = r }),
      [OTHER]: new Promise((r) => { releaseOther = r }),
    }
    const releases = { [DID]: () => releaseFirst(), [OTHER]: () => releaseOther() }
    const calls = []
    const provider = async (did) => {
      calls.push(did)
      if (gates[did]) await gates[did]
      return { did, commitCid: 'bafyfakecommit', records: recordsByDid[did] ?? [] }
    }
    const ingestor = createIngestor({
      index,
      repoStateProvider: provider,
      pdsUrl: 'http://localhost:2583',
      log: quietLog,
    })
    try {
      const sweepP = ingestor.reconcileAllDids()
      // Let the sweep enqueue + start its first DID.
      await new Promise((r) => setTimeout(r, 0))
      await new Promise((r) => setTimeout(r, 0))
      expect(calls.length).toBe(1)
      const firstDid = calls[0]
      const otherDid = firstDid === DID ? OTHER : DID
      // A firehose frame for the other DID queues while the sweep is
      // still on the first one (the sweep has not reached it yet).
      expect(
        ingestor.handleFrame(
          { op: 1, t: '#commit' },
          { repo: otherDid, ops: [{ action: 'create', path: 'kitchen.longtable.recipe/x', cid: null }] },
        ),
      ).toBe(true)
      expect(ingestor.queuedReconciles).toBe(2)
      // Release the first DID: the sweep finishes it, reaches the other
      // DID, sees the firehose reconcile already pending, and skips it.
      releases[firstDid]()
      const results = await sweepP
      expect(results).toHaveLength(1)
      expect(results[0].did).toBe(firstDid)
      expect(ingestor.stats.coalesced).toBe(1)
      // Release the other DID's gate so its firehose reconcile runs.
      releases[otherDid]()
      await ingestor.pending
      expect(index.count()).toBe(2)
    } finally {
      index.close()
    }
  })
})

describe('Wave 6 N-L2: rate-limiter windows are pruned', () => {
  it('prune() drops expired windows and keeps live ones', () => {
    vi.useFakeTimers()
    try {
      const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 5 })
      const ip = (i) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`
      for (let i = 0; i < 10; i++) {
        expect(limiter.check(ip(i)).allowed).toBe(true)
      }
      expect(limiter.size).toBe(10)
      // Nothing expired yet: prune is a no-op.
      expect(limiter.prune()).toBe(10)
      // Past the window: everything expires.
      vi.setSystemTime(new Date(Date.now() + 61_000))
      expect(limiter.prune()).toBe(0)
      expect(limiter.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('check() auto-prunes once the map is large and the window turned over', () => {
    vi.useFakeTimers()
    try {
      const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 5 })
      const ip = (i) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`
      for (let i = 0; i < MAX_RATE_LIMIT_WINDOWS; i++) {
        limiter.check(ip(i))
      }
      expect(limiter.size).toBe(MAX_RATE_LIMIT_WINDOWS)
      // Fresh entries are not pruned even at the cap.
      expect(limiter.prune()).toBe(MAX_RATE_LIMIT_WINDOWS)
      vi.setSystemTime(new Date(Date.now() + 61_000))
      // Next check prunes the expired windows, then records the new IP.
      expect(limiter.check('203.0.113.99').allowed).toBe(true)
      expect(limiter.size).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Wave 6 N-L3/N-L10: /author/ SQL filter + pagination, nosniff', () => {
  let app
  let base
  const did = 'did:plc:pageauthor'

  beforeAll(async () => {
    app = createAppView({
      dbPath: ':memory:',
      pdsUrl: 'http://localhost:2583',
      plcUrl: 'http://localhost:2582',
      repoStateProvider: async () => {
        throw new Error('no network in server tests')
      },
      log: quietLog,
    })
    // Unverified rows sort FIRST (name ASC, same updated_at) so a
    // post-LIMIT filter would return short pages; the SQL filter must
    // apply before LIMIT.
    const device = makeDevice()
    const rows = [
      { name: 'Apple Unverified', verified: false },
      { name: 'Apricot Unverified', verified: false },
      { name: 'Zebra Verified', verified: true },
      { name: 'Yak Verified', verified: true },
      { name: 'Xerus Verified', verified: true },
    ]
    rows.forEach((row, i) => {
      const record = {
        $type: 'kitchen.longtable.recipe',
        name: row.name,
        ingredients: ['1 egg'],
        instructions: ['Cook it.'],
        longtableId: `lt-page-${i}`,
        createdAt: '2026-10-12T00:00:00.000Z',
      }
      const upsert = { uri: `at://${did}/kitchen.longtable.recipe/r${i}`, did, rkey: `r${i}`, cid: `cid-r${i}`, record }
      if (row.verified) {
        upsert.record = { ...record, deviceDid: device.deviceDid, deviceSignature: 'c2lnbmF0dXJl' }
        upsert.deviceKey = device.devicePublicKey
      }
      app.index.upsert(upsert)
    })
    const addr = await app.listen(0)
    base = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await app.close()
  })

  it('GET /author/ returns verified rows only, with total + nosniff', async () => {
    const res = await fetch(`${base}/author/${did}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    const body = await res.json()
    expect(body.results).toHaveLength(3)
    expect(body.total).toBe(3)
    expect(body.limit).toBe(100)
    expect(body.offset).toBe(0)
    expect(body.results.every((r) => r.deviceDid)).toBe(true)
  })

  it('GET /author/ pages through verified rows (filter before LIMIT)', async () => {
    const page1 = await (await fetch(`${base}/author/${did}?limit=2&offset=0`)).json()
    expect(page1.results).toHaveLength(2)
    expect(page1.total).toBe(3)
    const page2 = await (await fetch(`${base}/author/${did}?limit=2&offset=2`)).json()
    expect(page2.results).toHaveLength(1)
    expect(page2.total).toBe(3)
    expect(page2.results[0].name).not.toBe(page1.results[0].name)
  })

  it('GET /author/ rejects bad limit/offset like /search', async () => {
    expect((await fetch(`${base}/author/${did}?limit=0`)).status).toBe(400)
    expect((await fetch(`${base}/author/${did}?limit=101`)).status).toBe(400)
    expect((await fetch(`${base}/author/${did}?offset=-1`)).status).toBe(400)
  })

  it('GET /search carries nosniff too (sendJson)', async () => {
    const res = await fetch(`${base}/search?q=Zebra`)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('index byAuthor filters + pages in SQL', () => {
    expect(app.index.byAuthor(did, { verifiedOnly: true })).toHaveLength(3)
    expect(app.index.byAuthorCount(did, { verifiedOnly: true })).toBe(3)
    expect(app.index.byAuthor(did, { verifiedOnly: true, limit: 2, offset: 2 })).toHaveLength(1)
    // Direct index callers keep the old unfiltered view by default.
    expect(app.index.byAuthor(did)).toHaveLength(5)
  })
})
