// wave3-server.appview-test.mjs — 2026-12-31 review Wave 3 (server):
// M2 endpoint-change protection must not self-erase on save, M3 a
// second reseed in one process must auto-reset again, M4 a
// present-but-invalid binding freezes (not purges) indexed rows,
// M5 the rate-limiter map has a hard cap, L9 robustness bounds.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { cborEncode } from '@atproto/common'
import { RecipeIndex } from '../db.mjs'
import {
  createIngestor,
  loadFirehoseCursorMeta,
  saveFirehoseCursor,
  readJsonCapped,
} from '../ingest.mjs'
import { createAppView, createRateLimiter, MAX_SEARCH_OFFSET } from '../server.mjs'
import {
  makeDevice,
  signedRecipeRecord,
  signMsg,
  perDeviceBindingEntry,
  bindingRecord,
} from './signed-fixtures.mjs'
import { pubkeyBindingMessage } from '../device-signature.mjs'

const quietLog = { info() {}, warn() {}, error() {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const DID = 'did:plc:wave3author'

function fakeIngestor(index, state, opts = {}) {
  return createIngestor({
    index,
    repoStateProvider: async () => state,
    pdsUrl: 'http://localhost:2583',
    log: quietLog,
    ...opts,
  })
}

describe('M2: cursor save preserves a mismatched stored endpoint', () => {
  it('force-save does not rewrite the endpoint; a real frame clears the mismatch', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-wave3-m2-'))
    const file = path.join(dir, 'firehose-cursor.json')
    const index = new RecipeIndex(':memory:')
    try {
      saveFirehoseCursor(file, 79, 'http://old-pds.test:2583')
      const ingestor = fakeIngestor(index, { records: [] }, {
        pdsUrl: 'http://new-pds.test:2583',
        firehoseCursorPath: file,
      })
      // The close-path force-save used to rewrite the file claiming
      // seq 79 belonged to the new PDS, erasing the endpoint change.
      ingestor.persistFirehoseCursor()
      expect(loadFirehoseCursorMeta(file)).toEqual({
        seq: 79,
        endpoint: 'http://old-pds.test:2583',
      })
      ingestor.close()
      expect(loadFirehoseCursorMeta(file).endpoint).toBe('http://old-pds.test:2583')

      // A commit frame on the current connection proves the new PDS
      // accepted the stream: saves now record the current endpoint.
      const ingestor2 = fakeIngestor(index, { records: [] }, {
        pdsUrl: 'http://new-pds.test:2583',
        firehoseCursorPath: file,
      })
      ingestor2.handleFrame(
        { op: 1, t: '#commit' },
        { seq: 80, repo: DID, ops: [] },
      )
      ingestor2.persistFirehoseCursor()
      expect(loadFirehoseCursorMeta(file)).toEqual({
        seq: 80,
        endpoint: 'http://new-pds.test:2583',
      })
      ingestor2.close()
    } finally {
      index.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('L9: a negative seq is never accepted as a cursor', () => {
    const index = new RecipeIndex(':memory:')
    try {
      const ingestor = fakeIngestor(index, { records: [] })
      ingestor.handleFrame({ op: 1, t: '#commit' }, { seq: -5, repo: DID, ops: [] })
      expect(ingestor.firehoseSeq).toBeNull()
      ingestor.handleFrame({ op: 1, t: '#commit' }, { seq: 3, repo: DID, ops: [] })
      expect(ingestor.firehoseSeq).toBe(3)
      ingestor.handleFrame({ op: 1, t: '#commit' }, { seq: -1, repo: DID, ops: [] })
      expect(ingestor.firehoseSeq).toBe(3)
      ingestor.close()
    } finally {
      index.close()
    }
  })
})

describe('M3: a second reseed in one process auto-resets again', () => {
  it('FutureCursor -> reset -> fresh cursor -> FutureCursor -> reset again', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-wave3-m3-'))
    const file = path.join(dir, 'firehose-cursor.json')
    const device = makeDevice()
    const record = signedRecipeRecord(device, DID, 'Reseed Twice Soup', ['1 egg'])
    const state = {
      records: [
        { collection: 'kitchen.longtable.recipe', rkey: record.longtableId, cid: 'cid-1', record },
        perDeviceBindingEntry(device, DID),
      ],
    }
    const frameBytes = (header, body) =>
      Buffer.concat([Buffer.from(cborEncode(header)), Buffer.from(cborEncode(body))])
    const futureCursorFrame = () =>
      frameBytes({ op: -1, t: '#error' }, { error: 'FutureCursor', message: 'Cursor in the future.' })
    const commitFrame = (seq) =>
      frameBytes(
        { op: 1, t: '#commit' },
        { seq, repo: DID, ops: [{ action: 'create', path: `kitchen.longtable.recipe/${record.longtableId}`, cid: null }] },
      )

    const wss = new WebSocketServer({ port: 0 })
    await new Promise((r) => wss.once('listening', r))
    const pdsUrl = `http://127.0.0.1:${wss.address().port}`
    saveFirehoseCursor(file, 79, pdsUrl)
    const seenUrls = []
    let connCount = 0
    wss.on('connection', (ws, req) => {
      seenUrls.push(req.url)
      connCount++
      const n = connCount
      if (n === 1 || n === 3) {
        // Cursor'd connections (79, then the fresh 1): FutureCursor.
        ws.send(futureCursorFrame())
        setTimeout(() => { try { ws.close(1008) } catch { /* gone */ } }, 50)
      } else if (n === 2) {
        // Cursorless after the first reset: replay seq 1 (establishes
        // the fresh cursor — this must re-arm the drop logic), then
        // drop the connection so the ingestor reconnects cursor'd.
        setTimeout(() => { try { ws.send(commitFrame(1)) } catch { /* gone */ } }, 200)
        setTimeout(() => { try { ws.close() } catch { /* gone */ } }, 600)
      }
      // n >= 4: cursorless after the second reset — stay open.
    })
    const index = new RecipeIndex(':memory:')
    const ingestor = createIngestor({
      index,
      repoStateProvider: async () => state,
      pdsUrl,
      log: quietLog,
      firehoseCursorPath: file,
      fetchImpl: async () => ({ ok: true, json: async () => ({ repos: [] }) }),
    })
    try {
      ingestor.startFirehose()
      for (let i = 0; i < 150 && seenUrls.length < 4; i++) await sleep(100)
      expect(seenUrls.length).toBeGreaterThanOrEqual(4)
      expect(seenUrls[0]).toContain('cursor=79')
      expect(seenUrls[1]).not.toContain('cursor=')
      expect(seenUrls[2]).toContain('cursor=1')
      // The second reseed dropped the cursor too — before M3 this
      // reconnect looped on cursor=1 forever.
      expect(seenUrls[3]).not.toContain('cursor=')
      expect(ingestor.stats.futureCursorDropped).toBe(2)
    } finally {
      ingestor.close()
      index.close()
      wss.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 20000)
})

describe('M4: present-but-invalid binding freezes indexed rows + media', () => {
  it('sweep is skipped and media is not purged when every binding is invalid', async () => {
    const index = new RecipeIndex(':memory:')
    const device = makeDevice()
    const record = signedRecipeRecord(device, DID, 'Frozen Soup', ['1 egg'])
    const state = {
      records: [
        { collection: 'kitchen.longtable.recipe', rkey: record.longtableId, cid: 'cid-1', record },
        perDeviceBindingEntry(device, DID),
      ],
    }
    let purges = 0
    const media = { purgeImages() { purges++ }, purgeUnreferenced() { return 0 } }
    const ingestor = fakeIngestor(index, state, { media })
    try {
      await ingestor.reconcileRepo(DID)
      expect(index.count()).toBe(1)

      // The binding record is still present but now fails verification
      // (signed by an attacker's key) — candidates > 0, bindings = 0.
      const bad = bindingRecord(device, DID)
      const attacker = makeDevice()
      bad.signature = signMsg(
        attacker,
        pubkeyBindingMessage(DID, device.deviceDid, device.devicePublicKey),
      )
      state.records = [
        { collection: 'kitchen.longtable.recipe', rkey: record.longtableId, cid: 'cid-1', record },
        { collection: 'kitchen.longtable.pubkey', rkey: 'self', cid: 'cid-pk', record: bad },
      ]
      const res = await ingestor.reconcileRepo(DID)
      expect(res.bindingReason).toBe('binding-signature-invalid')
      expect(res.sweepSkipped).toBe(true)
      expect(res.deleted).toBe(0)
      expect(index.count()).toBe(1)
      expect(purges).toBe(0)
    } finally {
      index.close()
    }
  })
})

describe('M5: rate-limiter map hard cap', () => {
  it('new IPs past the cap share an overflow bucket; tracked IPs keep exact counts', () => {
    const limiter = createRateLimiter(
      { windowMs: 60_000, maxRequests: 2 },
      { maxWindows: 3 },
    )
    expect(limiter.check('192.0.2.1').allowed).toBe(true)
    expect(limiter.check('192.0.2.2').allowed).toBe(true)
    expect(limiter.check('192.0.2.3').allowed).toBe(true)
    expect(limiter.size).toBe(3)
    // Past the cap: not inserted (size stays 3), overflow bucket counts.
    expect(limiter.check('192.0.2.4').allowed).toBe(true)
    expect(limiter.check('192.0.2.5').allowed).toBe(true)
    expect(limiter.size).toBe(3)
    const rejected = limiter.check('192.0.2.6')
    expect(rejected.allowed).toBe(false)
    expect(rejected.retryAfterMs).toBeGreaterThan(0)
    expect(limiter.size).toBe(3)
    // A tracked IP is unaffected by the overflow flood.
    expect(limiter.check('192.0.2.1').allowed).toBe(true)
    expect(limiter.check('192.0.2.1').allowed).toBe(false)
  })
})

describe('L9: AppView HTTP robustness bounds', () => {
  it('offset past the cap is a 400; malformed percent-encoding is a 400; timeouts are set', async () => {
    const app = createAppView({
      dbPath: ':memory:',
      repoStateProvider: async () => { throw new Error('no network') },
      log: quietLog,
    })
    const addr = await app.listen(0)
    const base = `http://127.0.0.1:${addr.port}`
    try {
      expect((await fetch(`${base}/search?offset=${MAX_SEARCH_OFFSET + 1}`)).status).toBe(400)
      expect((await fetch(`${base}/search?offset=${MAX_SEARCH_OFFSET}`)).status).toBe(200)
      expect((await fetch(`${base}/recipe/%E0%A4%A/some-rkey`)).status).toBe(400)
      expect((await fetch(`${base}/author/%E0%A4%A`)).status).toBe(400)
      expect(app.server.headersTimeout).toBeGreaterThan(0)
      expect(app.server.requestTimeout).toBeGreaterThan(0)
      expect(app.server.keepAliveTimeout).toBeGreaterThan(0)
    } finally {
      await app.close()
    }
  })

  it('readJsonCapped refuses an over-cap body and parses an under-cap one', async () => {
    const big = { text: async () => 'x'.repeat(1025) }
    await expect(readJsonCapped(big, 1024)).rejects.toThrow(/exceeds 1024 bytes/)
    const small = { text: async () => JSON.stringify({ repos: [] }) }
    await expect(readJsonCapped(small, 1024)).resolves.toEqual({ repos: [] })
    // Streamed shape: chunks past the cap abort instead of buffering.
    const streamed = {
      body: {
        getReader() {
          let n = 0
          return {
            async read() {
              n++
              if (n > 3) return { done: true }
              return { done: false, value: new Uint8Array(512) }
            },
            async cancel() {},
          }
        },
      },
    }
    await expect(readJsonCapped(streamed, 1024)).rejects.toThrow(/exceeds 1024 bytes/)
  })
})
