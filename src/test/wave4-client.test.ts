/**
 * Wave 4 client findings (2026-12-31 review): M7, M9, F2, L6, L7, L8.
 * Each describe pins one finding's fix. Fixtures are synthetic; no
 * network (fetch is stubbed), no real secrets.
 */
import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import {
  fetchRemotePhotos,
  importRecipeFromUrl,
  isPrivateOrLoopbackHost,
  MAX_PAGE_BYTES,
} from '../importers/urlImport'
import { MAX_PHOTO_BYTES } from '../importers/photoImport'

/** A Response whose body streams the given chunks (M7 streaming cap). */
function streamingResponse(
  chunks: Uint8Array[],
  init: { contentType?: string; url?: string } = {},
): { res: Response; cancelled: () => boolean; pulled: () => number } {
  let i = 0
  let wasCancelled = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++])
      else controller.close()
    },
    cancel() {
      wasCancelled = true
    },
  })
  const res = {
    ok: true,
    status: 200,
    url: init.url ?? '',
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? (init.contentType ?? 'image/jpeg') : null,
    },
    body,
  } as unknown as Response
  return { res, cancelled: () => wasCancelled, pulled: () => i }
}

describe('M7: URL import bounds', () => {
  it('classifies private/loopback hosts', () => {
    for (const h of [
      'localhost',
      '127.0.0.1',
      '127.5.0.9',
      '::1',
      '[::1]',
      '10.0.2.2',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.1.1',
      '100.64.0.1',
      'printer.local',
      'fe80::1',
      'fd00::1',
    ]) {
      expect(isPrivateOrLoopbackHost(h), h).toBe(true)
    }
    for (const h of ['example.com', '172.32.0.1', '192.169.1.1', '8.8.8.8', '2606:4700::1']) {
      expect(isPrivateOrLoopbackHost(h), h).toBe(false)
    }
  })

  it('aborts a chunked photo stream the moment it crosses the cap', async () => {
    const chunk = new Uint8Array(1024 * 1024)
    const chunks = Array.from({ length: 20 }, () => chunk)
    const { res, cancelled, pulled } = streamingResponse(chunks)
    const fetchFn = vi.fn(async () => res)
    const { photos, warnings } = await fetchRemotePhotos(['https://example.com/big.jpg'], {
      fetchFn,
      toDataUrl: async () => 'data:image/jpeg;base64,x',
    })
    expect(photos).toEqual([])
    expect(warnings[0]).toMatch(/larger than/)
    // The stream was cancelled at the cap, not drained to the end:
    // at most cap+2 chunks were pulled of the 20 offered (the +2 is
    // the crossing chunk plus ReadableStream's one-chunk prefetch).
    expect(cancelled()).toBe(true)
    expect(pulled()).toBeLessThanOrEqual(MAX_PHOTO_BYTES / chunk.byteLength + 2)
  })

  it('refuses a page-chosen LAN photo URL without fetching it', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('must not be called')
    })
    const { photos, warnings } = await fetchRemotePhotos(
      ['http://192.168.1.1/admin.jpg', 'http://127.0.0.1:8080/x.jpg'],
      { fetchFn, pageUrl: 'https://example.com/recipe', toDataUrl: async () => 'data:,' },
    )
    expect(fetchFn).not.toHaveBeenCalled()
    expect(photos).toEqual([])
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toMatch(/private or local-network/)
  })

  it('allows a LAN photo on the same host the user entered', async () => {
    const { res } = streamingResponse([new Uint8Array([1, 2, 3])])
    const fetchFn = vi.fn(async () => res)
    const { photos, warnings } = await fetchRemotePhotos(['http://192.168.1.1/cake.jpg'], {
      fetchFn,
      pageUrl: 'http://192.168.1.1/recipe',
      toDataUrl: async () => 'data:image/jpeg;base64,x',
    })
    expect(warnings).toEqual([])
    expect(photos).toHaveLength(1)
  })

  it('drops a photo that redirects to a LAN host', async () => {
    const { res } = streamingResponse([new Uint8Array([1])], {
      url: 'http://192.168.1.1/secret.jpg',
    })
    const { photos, warnings } = await fetchRemotePhotos(['https://example.com/x.jpg'], {
      fetchFn: async () => res,
      pageUrl: 'https://example.com/recipe',
      toDataUrl: async () => 'data:,',
    })
    expect(photos).toEqual([])
    expect(warnings[0]).toMatch(/redirected/)
  })

  it('caps the page body and times the page fetch out', async () => {
    const chunk = new Uint8Array(1024 * 1024)
    const { res, cancelled } = streamingResponse(
      Array.from({ length: 20 }, () => chunk),
      { contentType: 'text/html' },
    )
    await expect(
      importRecipeFromUrl('https://example.com/huge', { fetchFn: async () => res }),
    ).rejects.toThrow(/larger than/)
    expect(cancelled()).toBe(true)
    expect(MAX_PAGE_BYTES).toBe(5 * 1024 * 1024)

    const timeout = new Error('timed out')
    timeout.name = 'TimeoutError'
    let sawSignal = false
    await expect(
      importRecipeFromUrl('https://example.com/slow', {
        fetchFn: async (_url, init) => {
          sawSignal = init?.signal instanceof AbortSignal
          throw timeout
        },
      }),
    ).rejects.toThrow(/took too long/)
    expect(sawSignal).toBe(true)
  })
})

import { CSP } from '../csp'
import {
  isSafeEndpointUrl,
  LOOPBACK_PLAINTEXT_HOSTS,
} from '../hubs/endpointUrls'

describe('F2: endpoint validation and CSP agree on loopback forms', () => {
  it('every plaintext loopback form validation accepts is in connect-src', () => {
    const connectSrc = CSP.split('; ').find((d) => d.startsWith('connect-src '))
    expect(connectSrc).toBeTruthy()
    for (const host of LOOPBACK_PLAINTEXT_HOSTS) {
      const authority = host.includes(':') ? `[${host}]` : host
      for (const scheme of ['http', 'ws'] as const) {
        // Validation accepts it (signaling ws, appview/PDS/PLC http)…
        expect(isSafeEndpointUrl(`${scheme}://${authority}:4444`, scheme)).toBe(true)
        // …and the CSP lets the WebView actually connect to it.
        expect(connectSrc).toContain(`${scheme}://${authority}:*`)
      }
    }
  })

  it('plaintext to non-loopback hosts is still refused and not in the CSP', () => {
    expect(isSafeEndpointUrl('http://example.com:3210', 'http')).toBe(false)
    expect(isSafeEndpointUrl('ws://example.com:4444', 'ws')).toBe(false)
    expect(CSP).not.toContain('http://*:')
    expect(CSP).not.toContain('ws://*:')
    // TLS stays open for user-configured hubs/PDS/AppView/PLC.
    expect(CSP).toContain('https:')
    expect(CSP).toContain('wss:')
  })
})

import { identityFromSeed } from '../identity/identity'
import {
  buildMyHello,
  createFriendInvite,
  HELLO_MAX_AGE_MS,
  INVITE_TTL_MS,
  pairIdFor,
  parseFriendInvite,
  verifyPeerHello,
} from '../friends/friends'

describe('L7: invite/hello replay', () => {
  it('mints a 128-bit pairing room', async () => {
    const me = await identityFromSeed(new Uint8Array(32).fill(41))
    const invite = await createFriendInvite(me, 'Olga', 'wss://hub.example:4444')
    expect(invite.room).toMatch(/^longtable-pair-[0-9a-f]{32}$/)
    expect(parseFriendInvite(JSON.stringify(invite)).room).toBe(invite.room)
  })

  it('refuses no-expiry and far-future-expiry invites', async () => {
    const me = await identityFromSeed(new Uint8Array(32).fill(42))
    const invite = await createFriendInvite(me, 'Olga', 'wss://hub.example:4444')
    const noExpiry = { ...invite, createdAt: undefined, expiresAt: undefined }
    expect(() => parseFriendInvite(JSON.stringify(noExpiry))).toThrow(/no expiry/)
    const farFuture = {
      ...invite,
      expiresAt: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
    }
    expect(() => parseFriendInvite(JSON.stringify(farFuture))).toThrow(/not a valid/)
    const expired = {
      ...invite,
      createdAt: new Date(Date.now() - INVITE_TTL_MS - 60000).toISOString(),
      expiresAt: new Date(Date.now() - 60000).toISOString(),
    }
    expect(() => parseFriendInvite(JSON.stringify(expired))).toThrow(/expired/)
  })

  it('refuses a plaintext remote signaling URL in an invite', async () => {
    const me = await identityFromSeed(new Uint8Array(32).fill(43))
    const invite = await createFriendInvite(me, 'Olga', 'ws://attacker.example:4444')
    expect(() => parseFriendInvite(JSON.stringify(invite))).toThrow(/unsafe signaling/)
  })

  it('accepts a fresh hello and refuses its replay after the window', async () => {
    const me = await identityFromSeed(new Uint8Array(32).fill(44))
    const invite = await createFriendInvite(me, 'Olga', 'wss://hub.example:4444')
    const pairId = await pairIdFor(invite.pairSecret)
    const hello = await buildMyHello(me, 'Olga', invite.room, pairId)
    const ctx = { room: invite.room, pairId, expectedPeerDid: me.did }
    expect((await verifyPeerHello(hello, ctx)).ok).toBe(true)
    // Same genuine hello, judged after the freshness window: replay.
    const replayed = await verifyPeerHello(hello, {
      ...ctx,
      nowMs: Date.now() + HELLO_MAX_AGE_MS + 1000,
    })
    expect(replayed.ok).toBe(false)
    if (!replayed.ok) expect(replayed.reason).toMatch(/stale/)
    // Re-dating the captured hello breaks its signature.
    const redated = { ...hello, issuedAt: Date.now() }
    expect((await verifyPeerHello(redated, ctx)).ok).toBe(false)
    // Stripping the timestamp cannot downgrade it to a legacy hello.
    const stripped = { ...hello, issuedAt: undefined, nonce: undefined }
    expect((await verifyPeerHello(stripped, ctx)).ok).toBe(false)
  })
})

import { parseSharePayload, roomForRecipe } from '../p2p/share'

describe('L8: share signaling validation', () => {
  const base = {
    v: 2,
    room: roomForRecipe('recipe-1'),
    recipeId: 'recipe-1',
    title: 'Soup',
    snapshot: undefined,
    ownerDid: 'did:plc:hostowner',
  }
  it('refuses a plaintext ws:// remote signaling server from a QR code', () => {
    expect(() =>
      parseSharePayload(JSON.stringify({ ...base, signaling: 'ws://attacker.example:4444' })),
    ).toThrow(/unsafe signaling/)
    expect(() =>
      parseSharePayload(JSON.stringify({ ...base, signaling: 'http://example.com' })),
    ).toThrow(/unsafe signaling/)
  })
  it('accepts wss anywhere and ws on loopback', () => {
    for (const signaling of [
      'wss://hub.example:4444',
      'ws://localhost:4444',
      'ws://127.0.0.1:4444',
      'ws://[::1]:4444',
    ]) {
      expect(parseSharePayload(JSON.stringify({ ...base, signaling })).signaling).toBe(
        signaling,
      )
    }
  })
})

import { signDetached } from '../identity/identity'
import { u8ToBase64, utf8ToU8 } from '../identity/codec'
import {
  fetchAuthorBinding,
  resolveAuthorPdsUrlDetailed,
} from '../public/binding'
import {
  pubkeyBindingMessage,
  pubkeyRkeyForDeviceDid,
} from '../public/publish'

describe('L6: binding hint fallback and did:web sanitization', () => {
  const ACCT = 'did:plc:l6testacct'
  const HINT_PDS = 'http://localhost:2583'

  async function bindingFetch(plc: (url: string) => Response | null) {
    const identity = await identityFromSeed(new Uint8Array(32).fill(51))
    const devicePublicKey = u8ToBase64(identity.publicKey)
    const record = {
      $type: 'kitchen.longtable.pubkey',
      deviceDid: identity.did,
      devicePublicKey,
      signature: u8ToBase64(
        await signDetached(
          identity,
          utf8ToU8(pubkeyBindingMessage(ACCT, identity.did, devicePublicKey)),
        ),
      ),
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const rkey = await pubkeyRkeyForDeviceDid(identity.did)
    const calls: string[] = []
    const fetchFn = async (url: string): Promise<Response> => {
      calls.push(url)
      const fromPlc = plc(url)
      if (fromPlc) return fromPlc
      if (url.includes('com.atproto.repo.getRecord')) {
        return new Response(
          JSON.stringify({
            uri: `at://${ACCT}/kitchen.longtable.pubkey/${rkey}`,
            value: record,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      throw new Error(`unexpected fetch ${url}`)
    }
    return { identity, fetchFn, calls }
  }
  const json = (obj: unknown, status = 200) =>
    new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  const plcDoc = (pds: string) =>
    json({
      id: ACCT,
      service: [
        { id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds },
      ],
    })

  it('PLC 404 + hint binding is hint-unverified, never authoritative', async () => {
    const { identity, fetchFn } = await bindingFetch((url) =>
      url.startsWith('https://plc.directory/')
        ? json({ error: 'not found' }, 404)
        : null,
    )
    const binding = await fetchAuthorBinding(ACCT, identity.did, fetchFn, {
      authorPdsUrl: HINT_PDS,
    })
    expect(binding.attribution).toBe('hint-unverified')
  })

  it('PLC 404 with no hint is binding-not-registered', async () => {
    const { identity, fetchFn } = await bindingFetch((url) =>
      url.startsWith('https://plc.directory/')
        ? json({ error: 'not found' }, 404)
        : null,
    )
    await expect(fetchAuthorBinding(ACCT, identity.did, fetchFn)).rejects.toMatchObject({
      reason: 'binding-not-registered',
    })
  })

  it('F6 ordering: hub PLC 404 falls through to public PLC authority', async () => {
    const { identity, fetchFn } = await bindingFetch((url) => {
      if (url.startsWith('http://localhost:2582/')) return json({ error: 'nf' }, 404)
      if (url.startsWith('https://plc.directory/')) return plcDoc(HINT_PDS)
      return null
    })
    const binding = await fetchAuthorBinding(ACCT, identity.did, fetchFn, {
      plcUrls: ['http://localhost:2582', 'https://plc.directory'],
      authorPdsUrl: 'http://localhost:9999',
    })
    expect(binding.attribution).toBe('authoritative')
  })

  it('F6 ordering: an inconclusive hub PLC poisons to binding-unknown, hint untouched', async () => {
    const { identity, fetchFn, calls } = await bindingFetch((url) => {
      if (url.startsWith('http://localhost:2582/')) return json({ error: 'boom' }, 500)
      if (url.startsWith('https://plc.directory/')) return json({ error: 'nf' }, 404)
      return null
    })
    await expect(
      fetchAuthorBinding(ACCT, identity.did, fetchFn, {
        plcUrls: ['http://localhost:2582', 'https://plc.directory'],
        authorPdsUrl: HINT_PDS,
      }),
    ).rejects.toMatchObject({ reason: 'binding-unknown' })
    expect(calls.some((u) => u.includes('getRecord'))).toBe(false)
  })

  it('did:web segments cannot reshape the fetched URL; LAN hosts refused', async () => {
    const fetched: string[] = []
    const fetchFn = async (url: string): Promise<Response> => {
      fetched.push(url)
      return json({ id: 'x', service: [] })
    }
    for (const did of [
      'did:web:example.com%2Fevil',
      'did:web:user%40example.com',
      'did:web:example.com:..%2Fadmin',
      'did:web:192.168.1.1',
      'did:web:localhost',
      'did:web:example.com%3Aabc',
    ]) {
      const res = await resolveAuthorPdsUrlDetailed(did, fetchFn)
      expect(res.status, did).toBe('no-pds')
    }
    expect(fetched).toEqual([])
    // A legitimate did:web with path still resolves, canonically encoded.
    const ok = await resolveAuthorPdsUrlDetailed('did:web:example.com:users:alice', fetchFn)
    expect(fetched).toEqual(['https://example.com/users/alice/.well-known/did.json'])
    expect(ok.status).toBe('unavailable') // doc id mismatch in this stub
  })
})

import { getOrCreateIdentity, restoreIdentitySecret } from '../identity/identity'
import { memoryStore } from '../store/recipes'
import { createRepo } from '../store/repo'
import {
  collectBackup,
  createEncryptedBackup,
  restoreBackup,
} from '../backup/backup'
import { addHub, listHubs, HUBS_KEY } from '../hubs/hubs'
import { loadSession, saveSession, APPVIEW_URL_KEY } from '../public/atproto'
import {
  loadLocalApiSettings,
  saveLocalApiSettings,
} from '../localapi/settings'
import {
  resetSecretStoreForTests,
  secretKv,
  type LocalStore,
  type SecretBackend,
} from '../secrets/secretStore'

describe('M9: restore is a full replace (no mixed identity)', () => {
  const PASS = 'correct horse battery staple backup'
  let repoCounter = 0
  const makeRepo = () => createRepo(`longtable-wave4-m9-${++repoCounter}`)

  async function sourceBackup() {
    const kv = memoryStore()
    const repo = makeRepo()
    const identity = await getOrCreateIdentity(kv)
    addHub(
      {
        name: 'Source hub',
        signalingUrl: 'wss://hub.example:4444',
        appviewUrl: 'https://hub.example:3210',
        pdsUrl: 'https://hub.example:2583',
        turnUrl: 'turn:hub.example:3478',
        turnUsername: 'longtable',
        turnCredential: 'synthetic-turn-credential',
      },
      kv,
    )
    kv.setItem(APPVIEW_URL_KEY, 'https://hub.example:3210')
    const plain = await collectBackup(repo, kv, identity)
    return { identity, plain, fileText: await createEncryptedBackup(plain, PASS) }
  }

  function seedTarget(kv: ReturnType<typeof memoryStore>) {
    saveSession(
      {
        did: 'did:plc:otheraccount',
        handle: 'other.example',
        pdsUrl: 'https://other.example',
        accessJwt: 'synthetic-access',
        refreshJwt: 'synthetic-refresh',
      },
      kv,
    )
    saveLocalApiSettings(
      { enabled: true, port: 17337, token: 'synthetic-token' },
      kv,
    )
    addHub(
      {
        name: 'Target hub',
        signalingUrl: 'wss://target.example:4444',
        appviewUrl: 'https://target.example:3210',
        pdsUrl: 'https://target.example:2583',
      },
      kv,
    )
    kv.setItem(APPVIEW_URL_KEY, 'https://target.example:3210')
  }

  it('clears session + local API, replaces hubs + AppView URL', { timeout: 30_000 }, async () => {
    const { identity, fileText } = await sourceBackup()
    const kv = memoryStore()
    seedTarget(kv)
    const report = await restoreBackup(makeRepo(), kv, fileText, PASS)
    expect(report.did).toBe(identity.did)
    // The previous identity's login and API token are gone.
    expect(loadSession(kv)).toBeNull()
    expect(loadLocalApiSettings(kv)).toEqual({
      enabled: false,
      port: 17337,
      token: '',
    })
    // Hubs + AppView override are the backup's, not the target's.
    expect(listHubs(kv).map((h) => h.name)).toContain('Source hub')
    expect(listHubs(kv).map((h) => h.name)).not.toContain('Target hub')
    expect(kv.getItem(APPVIEW_URL_KEY)).toBe('https://hub.example:3210')
    expect(report.hubs).toBeGreaterThan(0)
  })

  it('old backup without hub/AppView fields clears them to defaults', { timeout: 30_000 }, async () => {
    const { plain } = await sourceBackup()
    const oldPlain = { ...plain, hubs: undefined, appviewUrl: undefined }
    const fileText = await createEncryptedBackup(oldPlain, PASS)
    const kv = memoryStore()
    seedTarget(kv)
    const report = await restoreBackup(makeRepo(), kv, fileText, PASS)
    expect(report.hubs).toBe(0)
    expect(loadSession(kv)).toBeNull()
    expect(kv.getItem(HUBS_KEY)).toBeNull()
    expect(listHubs(kv).map((h) => h.name)).toEqual(['Local dev hub'])
    expect(kv.getItem(APPVIEW_URL_KEY)).toBeNull()
  })

  it('rollback flushes secrets before reporting (delayed Keystore)', { timeout: 30_000 }, async () => {
    const { fileText } = await sourceBackup()
    // Delayed fake Keystore: without the rollback flush, the backend
    // would still lag the rolled-back values when restore rejects.
    const backendMap = new Map<string, string>()
    const backend: SecretBackend = {
      isAvailable: async () => true,
      get: async (k) => backendMap.get(k) ?? null,
      set: async (k, v) => {
        await new Promise((r) => setTimeout(r, 30))
        backendMap.set(k, v)
      },
      remove: async (k) => {
        await new Promise((r) => setTimeout(r, 30))
        backendMap.delete(k)
      },
      keys: async () => [...backendMap.keys()],
    }
    const localMap = new Map<string, string>()
    const local: LocalStore = {
      getItem: (k) => localMap.get(k) ?? null,
      setItem: (k, v) => void localMap.set(k, v),
      removeItem: (k) => void localMap.delete(k),
    }
    resetSecretStoreForTests(backend, local)
    const other = await identityFromSeed(new Uint8Array(32).fill(61))
    await restoreIdentitySecret(u8ToBase64(other.secretKey), secretKv)
    seedTarget(secretKv as ReturnType<typeof memoryStore>)
    // Fail the first identity write of the write phase (wipe done).
    let identityWrites = 0
    const failingKv = {
      getItem: (k: string) => secretKv.getItem(k),
      setItem: (k: string, v: string) => {
        if (k === 'longtable:identity-secret' && ++identityWrites === 1) {
          throw new Error('simulated Keystore failure')
        }
        secretKv.setItem(k, v)
      },
      removeItem: (k: string) => secretKv.removeItem(k),
    }
    await expect(
      restoreBackup(makeRepo(), failingKv, fileText, PASS),
    ).rejects.toThrow(/previous data was put back/)
    // Rollback already durable in the (delayed) backend: identity,
    // session, and hubs are the pre-restore values, not the backup's.
    expect(backendMap.get('longtable:identity-secret')).toBe(
      u8ToBase64(other.secretKey),
    )
    expect(backendMap.get('longtable:atproto-session')).toContain(
      'did:plc:otheraccount',
    )
    expect(backendMap.get(HUBS_KEY)).toContain('Target hub')
  })
})
