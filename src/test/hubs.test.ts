/**
 * Hub registry unit tests (Phase 4).
 *
 * Covers: default seeding, CRUD, active-hub selection, ICE server
 * construction, the rendezvous signaling list (failover), corrupt-storage
 * fallback, and the zero-loss invariant — hub operations never touch any
 * other localStorage keys (recipes/friends/shares/identity live elsewhere).
 */
import { describe, expect, it } from 'vitest'
import type { KeyValueStore } from '../identity/identity'
import {
  DEFAULT_HUB,
  HUBS_KEY,
  LEGACY_HUB_HASHES,
  addHub,
  getActiveHub,
  getIceServers,
  getSignalingUrls,
  getUserConfiguredHub,
  legacyMatchHash,
  listHubs,
  migrateLegacyDefaultHub,
  parseHubInviteLink,
  removeHub,
  setActiveHub,
  updateHub,
  type HubConfig,
  type HubRegistry,
} from '../hubs/hubs'

function memKv(seed: Record<string, string> = {}): KeyValueStore & { map: Map<string, string> } {
  const map = new Map(Object.entries(seed))
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v)
    },
  }
}

const HUB_B = {
  name: 'Hub B',
  signalingUrl: 'wss://hub-b.example:4444',
  stunUrl: 'stun:hub-b.example:3478',
  turnUrl: 'turn:hub-b.example:3478',
  turnUsername: 'u',
  turnCredential: 'p',
  appviewUrl: 'https://hub-b.example:3211',
  pdsUrl: 'https://hub-b.example:2584',
}

describe('hub registry', () => {
  it('seeds the built-in default hub on first run', () => {
    const kv = memKv()
    const hubs = listHubs(kv)
    expect(hubs).toHaveLength(1)
    expect(hubs[0].id).toBe(DEFAULT_HUB.id)
    expect(getActiveHub(kv).signalingUrl).toBe(DEFAULT_HUB.signalingUrl)
  })

  it('add + setActive + remove round-trip', () => {
    const kv = memKv()
    const b = addHub(HUB_B, kv)
    expect(listHubs(kv).map((h) => h.id)).toContain(b.id)
    // adding does not steal active status
    expect(getActiveHub(kv).id).toBe(DEFAULT_HUB.id)
    setActiveHub(b.id, kv)
    expect(getActiveHub(kv).id).toBe(b.id)
    // active hub sorts first
    expect(listHubs(kv)[0].id).toBe(b.id)
    removeHub(b.id, kv)
    // removing the active hub falls back to the remaining one
    expect(getActiveHub(kv).id).toBe(DEFAULT_HUB.id)
    expect(listHubs(kv)).toHaveLength(1)
  })

  it('refuses to remove the last hub', () => {
    const kv = memKv()
    expect(() => removeHub(DEFAULT_HUB.id, kv)).toThrow(/last hub/)
  })

  it('updateHub patches fields, keeps id', () => {
    const kv = memKv()
    const b = addHub(HUB_B, kv)
    const next = updateHub(b.id, { name: 'Renamed' }, kv)
    expect(next.id).toBe(b.id)
    expect(next.name).toBe('Renamed')
  })

  it('legacyMatchHash matches the FNV-1a-64 test vectors', () => {
    expect(legacyMatchHash('')).toBe('cbf29ce484222325')
    expect(legacyMatchHash('a')).toBe('af63dc4c8601ec8c')
    expect(legacyMatchHash('local-dev')).not.toBe(LEGACY_HUB_HASHES.id)
  })

  it('migrates a persisted legacy default-hub entry in place', () => {
    // The migration matches on digests, so the test exercises the same
    // code path with synthetic values and their digests -- the real
    // legacy literals appear nowhere in this file.
    const oldId = 'old-test-hub'
    const oldName = 'Old Test Hub'
    const oldCred = 'old-test-credential'
    const hashes = {
      id: legacyMatchHash(oldId),
      name: legacyMatchHash(oldName),
      credential: legacyMatchHash(oldCred),
    }
    const legacy: HubConfig = {
      ...DEFAULT_HUB,
      id: oldId,
      name: oldName,
      turnCredential: oldCred,
    }
    const reg: HubRegistry = { hubs: [legacy], activeId: oldId }
    expect(migrateLegacyDefaultHub(reg, hashes)).toBe(true)
    expect(reg.hubs).toHaveLength(1)
    const migrated = reg.hubs[0]
    expect(migrated.id).toBe(DEFAULT_HUB.id)
    expect(migrated.name).toBe(DEFAULT_HUB.name)
    // The burned credential is gone (test builds inject no replacement).
    expect(migrated.turnCredential).toBeUndefined()
    expect(reg.activeId).toBe(DEFAULT_HUB.id)
    // Everything else about the entry is preserved.
    expect(migrated.signalingUrl).toBe(legacy.signalingUrl)
    expect(migrated.appviewUrl).toBe(legacy.appviewUrl)
    expect(migrated.turnUrl).toBe(legacy.turnUrl)
  })

  it('legacy migration keeps a user-renamed hub name', () => {
    const oldId = 'old-test-hub'
    const hashes = {
      id: legacyMatchHash(oldId),
      name: legacyMatchHash('Old Test Hub'),
      credential: legacyMatchHash('old-test-credential'),
    }
    // S23: a renamed legacy hub proves itself by its credential — the
    // name no longer matches, so the burned credential is the evidence
    // the migration requires. A real renamed legacy entry still carries
    // the burned credential (nothing else rotates it).
    const reg: HubRegistry = {
      hubs: [
        {
          ...DEFAULT_HUB,
          id: oldId,
          name: 'My kitchen hub',
          turnCredential: 'old-test-credential',
        },
      ],
      activeId: oldId,
    }
    expect(migrateLegacyDefaultHub(reg, hashes)).toBe(true)
    expect(reg.hubs[0].id).toBe(DEFAULT_HUB.id)
    expect(reg.hubs[0].name).toBe('My kitchen hub')
    expect(reg.hubs[0].turnCredential).toBeUndefined()
    expect(reg.activeId).toBe(DEFAULT_HUB.id)
  })

  it('legacy migration refuses an id-digest-only collision (S23)', () => {
    // The id digest matches the legacy set, but neither the name nor
    // the credential does: this is a user hub that happens to share
    // the 64-bit id digest, not the legacy hub. It must be left
    // exactly as configured — id, name, credential, and activeId.
    const oldId = 'old-test-hub'
    const hashes = {
      id: legacyMatchHash(oldId),
      name: legacyMatchHash('Old Test Hub'),
      credential: legacyMatchHash('old-test-credential'),
    }
    const reg: HubRegistry = {
      hubs: [
        {
          ...DEFAULT_HUB,
          id: oldId,
          name: 'My kitchen hub',
          turnCredential: 'my-own-credential',
        },
      ],
      activeId: oldId,
    }
    expect(migrateLegacyDefaultHub(reg, hashes)).toBe(false)
    expect(reg.hubs[0].id).toBe(oldId)
    expect(reg.hubs[0].name).toBe('My kitchen hub')
    expect(reg.hubs[0].turnCredential).toBe('my-own-credential')
    expect(reg.activeId).toBe(oldId)
  })

  it('legacy migration leaves non-legacy entries untouched', () => {
    const reg: HubRegistry = {
      hubs: [{ ...DEFAULT_HUB, id: 'hub-something-else', name: 'Other' }],
      activeId: 'hub-something-else',
    }
    expect(migrateLegacyDefaultHub(reg)).toBe(false)
    expect(reg.hubs[0].id).toBe('hub-something-else')
    expect(reg.activeId).toBe('hub-something-else')
  })

  it('committed legacy digests are the corrected (V1) set', () => {
    // Review C1 partial (b): no unit test asserted the real digests —
    // the CI check was the sole catcher. These are FNV-1a-64 digests of
    // the values that actually shipped (re-derived by
    // ci/check-legacy-hub-digests.py from d725e40), not secrets, so
    // pinning the literals here is safe and makes a wrong digest fail
    // in the unit suite as well as in the pipeline.
    expect(LEGACY_HUB_HASHES).toEqual({
      id: '5e9a8751d9a03b3f',
      name: '7eca6bcb61324caf',
      credential: '7d1624db0754b5f6',
    })
  })

  it('legacy migration accepts a list of digest sets', () => {
    // The `hashes` parameter still accepts a list: production passes
    // the single corrected set, and a caller may pass more. Synthetic
    // values stand in for both sets. The name/credential checks use
    // the set the id matched, so a mixed entry keeps the fields the
    // matched set does not recognize.
    const oldId = 'old-second-set-hub'
    const oldName = 'Old Second-Set Hub'
    const oldCred = 'old-second-set-credential'
    const secondHashes = {
      id: legacyMatchHash(oldId),
      name: legacyMatchHash(oldName),
      credential: legacyMatchHash(oldCred),
    }
    const firstHashes = {
      id: legacyMatchHash('old-first-set-hub'),
      name: legacyMatchHash('Old First-Set Hub'),
      credential: legacyMatchHash('old-first-set-credential'),
    }
    const reg: HubRegistry = {
      hubs: [{ ...DEFAULT_HUB, id: oldId, name: oldName, turnCredential: oldCred }],
      activeId: oldId,
    }
    expect(migrateLegacyDefaultHub(reg, [firstHashes, secondHashes])).toBe(true)
    expect(reg.hubs[0].id).toBe(DEFAULT_HUB.id)
    expect(reg.hubs[0].name).toBe(DEFAULT_HUB.name)
    expect(reg.hubs[0].turnCredential).toBeUndefined()
    expect(reg.activeId).toBe(DEFAULT_HUB.id)
    // The two synthetic sets are distinct, so the match is
    // unambiguous: the second set is the one that fired.
    expect(secondHashes.id).not.toBe(firstHashes.id)
    expect(secondHashes.name).not.toBe(firstHashes.name)
    expect(secondHashes.credential).not.toBe(firstHashes.credential)
  })

  it('falls back to the default hub on corrupt storage', () => {
    const kv = memKv({ [HUBS_KEY]: '{not json' })
    expect(getActiveHub(kv).id).toBe(DEFAULT_HUB.id)
    const kv2 = memKv({ [HUBS_KEY]: JSON.stringify({ hubs: [], activeId: 'x' }) })
    expect(getActiveHub(kv2).id).toBe(DEFAULT_HUB.id)
  })

  it('builds ICE servers from ALL hubs, primary first (TURN redundancy)', () => {
    const kv = memKv()
    const hubB = addHub({ ...HUB_B }, kv)
    // Primary = hub B: its STUN/TURN lead, the default hub's STUN
    // follows. The default hub's TURN entry is absent: test builds
    // inject no dev TURN password, so it is credential-less and
    // getIceServers must skip it (F1 — emitting it made browsers
    // throw from the RTCPeerConnection constructor).
    expect(getIceServers(hubB, kv)).toEqual([
      { urls: 'stun:hub-b.example:3478' },
      { urls: 'turn:hub-b.example:3478', username: 'u', credential: 'p' },
      { urls: 'stun:10.0.2.2:3478' },
    ])
    // No primary: active hub first (the default hub is active here).
    expect(getIceServers(undefined, kv)[0]).toEqual({ urls: 'stun:10.0.2.2:3478' })
    // A primary with no TURN of its own still yields the other hubs' TURN:
    // a dead or TURN-less hub never strands a peer.
    const bare: HubConfig = { ...DEFAULT_HUB, id: 'bare', stunUrl: undefined, turnUrl: undefined }
    const fromBare = getIceServers(bare, kv)
    expect(fromBare).toContainEqual({
      urls: 'turn:hub-b.example:3478',
      username: 'u',
      credential: 'p',
    })
    // A registry whose only hub has no TURN yields nothing.
    const kv2 = memKv({
      [HUBS_KEY]: JSON.stringify({ hubs: [{ ...bare }], activeId: 'bare' }),
    })
    expect(getIceServers(undefined, kv2)).toEqual([])
  })

  // F1 (2026-12-31 review, Critical): a TURN entry lacking a username
  // OR a credential must never be emitted — browsers throw
  // InvalidAccessError from the RTCPeerConnection constructor for the
  // whole configuration, killing every peer connection. This covers
  // the seeded default hub in release builds (TURN URL + username, no
  // credential by design) and any user-added / invite-imported hub in
  // the same shape.
  it('skips credential-less TURN entries, keeps STUN and complete TURN (F1)', () => {
    const base: HubConfig = {
      id: 'h',
      name: 'H',
      signalingUrl: 'wss://h.example:4444',
      stunUrl: 'stun:h.example:3478',
      turnUrl: 'turn:h.example:3478',
      appviewUrl: 'https://h.example:3211',
      pdsUrl: 'https://h.example:2584',
    }
    const kvFor = (hub: HubConfig) =>
      memKv({
        [HUBS_KEY]: JSON.stringify({ hubs: [hub], activeId: hub.id }),
      })
    // TURN URL + username, no credential (the release default hub).
    expect(
      getIceServers(undefined, kvFor({ ...base, turnUsername: 'u' })),
    ).toEqual([{ urls: 'stun:h.example:3478' }])
    // TURN URL + credential, no username.
    expect(
      getIceServers(undefined, kvFor({ ...base, turnCredential: 'p' })),
    ).toEqual([{ urls: 'stun:h.example:3478' }])
    // TURN URL alone; empty/blank username counts as missing.
    expect(getIceServers(undefined, kvFor({ ...base }))).toEqual([
      { urls: 'stun:h.example:3478' },
    ])
    expect(
      getIceServers(
        undefined,
        kvFor({ ...base, turnUsername: '  ', turnCredential: 'p' }),
      ),
    ).toEqual([{ urls: 'stun:h.example:3478' }])
    expect(
      getIceServers(
        undefined,
        kvFor({ ...base, turnUsername: 'u', turnCredential: '' }),
      ),
    ).toEqual([{ urls: 'stun:h.example:3478' }])
    // Both fields present: TURN is kept, with its credentials.
    expect(
      getIceServers(
        undefined,
        kvFor({ ...base, turnUsername: 'u', turnCredential: 'p' }),
      ),
    ).toEqual([
      { urls: 'stun:h.example:3478' },
      { urls: 'turn:h.example:3478', username: 'u', credential: 'p' },
    ])
    // The seeded default hub alone (release shape: no injected dev
    // TURN password in test builds) yields STUN only.
    expect(getIceServers(undefined, memKv())).toEqual([
      { urls: DEFAULT_HUB.stunUrl },
    ])
  })

  it('mixed hubs: a credential-less TURN does not poison or shadow a complete one (F1)', () => {
    const kv = memKv()
    // A proper hub sharing the default hub's TURN endpoint, WITH
    // credentials — the realistic add-a-hub configuration from the
    // review. The default hub is active (first), so its
    // credential-less entry is seen first: it must be skipped
    // without claiming the URL, or the complete entry would be
    // deduplicated away and no TURN relay would remain.
    addHub(
      {
        name: 'Proper hub',
        signalingUrl: 'wss://proper.example:4444',
        stunUrl: DEFAULT_HUB.stunUrl,
        turnUrl: DEFAULT_HUB.turnUrl,
        turnUsername: 'u',
        turnCredential: 'p',
        appviewUrl: 'https://proper.example:3211',
        pdsUrl: 'https://proper.example:2584',
      },
      kv,
    )
    expect(getIceServers(undefined, kv)).toEqual([
      { urls: DEFAULT_HUB.stunUrl },
      { urls: DEFAULT_HUB.turnUrl, username: 'u', credential: 'p' },
    ])
    // Every emitted TURN entry carries both fields, in any order.
    for (const s of getIceServers(undefined, kv)) {
      if (String(s.urls).startsWith('turn')) {
        expect(s.username).toBeTruthy()
        expect(s.credential).toBeTruthy()
      }
    }
  })

  it('rendezvous list: primary first, then all hubs, deduplicated', () => {
    const kv = memKv()
    const b = addHub(HUB_B, kv)
    const urls = getSignalingUrls('wss://invite.example:4444', kv)
    expect(urls[0]).toBe('wss://invite.example:4444')
    expect(urls).toContain(DEFAULT_HUB.signalingUrl)
    expect(urls).toContain(b.signalingUrl)
    expect(new Set(urls).size).toBe(urls.length)
    // primary equal to a hub URL is not duplicated
    const urls2 = getSignalingUrls(b.signalingUrl, kv)
    expect(urls2.filter((u) => u === b.signalingUrl)).toHaveLength(1)
  })

  it('zero-loss invariant: hub ops never touch other keys', () => {
    const kv = memKv({
      'longtable:shares': '[{"recipeId":"r1"}]',
      'longtable:friends': '[{"did":"did:key:zX"}]',
      'longtable:identity': '{"did":"did:key:zMe"}',
    })
    const b = addHub(HUB_B, kv)
    setActiveHub(b.id, kv)
    updateHub(b.id, { name: 'B2' }, kv)
    removeHub(b.id, kv)
    expect(kv.map.get('longtable:shares')).toBe('[{"recipeId":"r1"}]')
    expect(kv.map.get('longtable:friends')).toBe('[{"did":"did:key:zX"}]')
    expect(kv.map.get('longtable:identity')).toBe('{"did":"did:key:zMe"}')
  })
})

// F6 (2026-12-31 review): hub config carries a PLC URL so Discover
// resolves hub-local authors locally first.
describe('F6: hub PLC URL', () => {
  it('seeded placeholder hub claims no PLC', () => {
    // Wave 3 follow-up: a seeded localhost PLC is unreachable from
    // Android (localhost is the device/emulator itself) and made
    // Discover verification inconclusive for every author the
    // public directory does not know. A PLC belongs to a hub the
    // user configured, never to the placeholder.
    expect(DEFAULT_HUB.plcUrl).toBeUndefined()
    expect(getUserConfiguredHub(memKv())).toBeNull()
  })

  it('persisted seeded PLC on the untouched default hub is healed away', () => {
    const kv = memKv({
      [HUBS_KEY]: JSON.stringify({
        hubs: [{ ...DEFAULT_HUB, plcUrl: 'http://localhost:2582' }],
        activeId: DEFAULT_HUB.id,
      }),
    })
    expect(listHubs(kv)[0].plcUrl).toBeUndefined()
    expect(getUserConfiguredHub(kv)).toBeNull()
    // The heal is persisted, not just applied in memory.
    const stored = JSON.parse(kv.map.get(HUBS_KEY)!)
    expect(stored.hubs[0].plcUrl).toBeUndefined()
  })

  it('a default hub the user edited keeps its PLC URL as configured', () => {
    const kv = memKv({
      [HUBS_KEY]: JSON.stringify({
        hubs: [
          {
            ...DEFAULT_HUB,
            appviewUrl: 'https://hub.example:3211',
            plcUrl: 'http://localhost:2582',
          },
        ],
        activeId: DEFAULT_HUB.id,
      }),
    })
    expect(listHubs(kv)[0].plcUrl).toBe('http://localhost:2582')
    expect(getUserConfiguredHub(kv)?.plcUrl).toBe('http://localhost:2582')
  })

  it('invite link plc param round-trips; absent stays absent', () => {
    const withPlc = parseHubInviteLink(
      'longtable://hub?name=H&signaling=wss://hub.example:4444' +
        '&appview=https://hub.example:3211&pds=https://hub.example:2584' +
        '&plc=https://hub.example:2582',
    )
    expect(withPlc.plcUrl).toBe('https://hub.example:2582')
    const without = parseHubInviteLink(
      'longtable://hub?name=H&signaling=wss://hub.example:4444' +
        '&appview=https://hub.example:3211&pds=https://hub.example:2584',
    )
    expect(without.plcUrl).toBeUndefined()
  })

  it('addHub validates the PLC URL like other endpoints', () => {
    const kv = memKv()
    expect(() =>
      addHub(
        {
          name: 'Bad PLC',
          signalingUrl: 'wss://hub.example:4444',
          appviewUrl: 'https://hub.example:3211',
          pdsUrl: 'https://hub.example:2584',
          plcUrl: 'http://hub.example:2582',
        },
        kv,
      ),
    ).toThrow()
    const ok = addHub(
      {
        name: 'Good PLC',
        signalingUrl: 'wss://hub.example:4444',
        appviewUrl: 'https://hub.example:3211',
        pdsUrl: 'https://hub.example:2584',
        plcUrl: 'https://hub.example:2582',
      },
      kv,
    )
    expect(ok.plcUrl).toBe('https://hub.example:2582')
    expect(listHubs(kv).find((h) => h.id === ok.id)?.plcUrl).toBe(
      'https://hub.example:2582',
    )
  })
})
