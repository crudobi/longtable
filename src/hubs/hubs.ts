/**
 * Hub registry — Phase 4 (multi-hub client).
 *
 * A "hub" is a bundle of service endpoints a user chooses to rendezvous
 * through: WebRTC signaling, STUN/TURN, the AppView search API, and a
 * default PDS for publishing. Hubs are trusted for availability and NAT
 * traversal ONLY — never for content (see PLAN.md trust model). All user
 * data (recipes, friends, shares, identity) is local and hub-independent:
 * switching hubs changes endpoints, never data.
 *
 * The registry lives in the Android Keystore (src/secrets/secretStore.ts)
 * on native — in localStorage on web — under HUBS_KEY as
 *   { hubs: HubConfig[], activeId: string }
 * On first run it is seeded with the built-in default hub (the Phase 1–3
 * dev endpoints), so behavior is unchanged until the user
 * adds or selects another hub.
 *
 * Rendezvous: y-webrtc accepts a LIST of signaling servers and maintains a
 * connection to each. Providers are therefore built with the rendezvous
 * list — every known hub, active first — so peers sharing ANY hub find
 * each other, and the death of one hub does not end the session (E8).
 */
import type { KeyValueStore } from '../identity/identity'
import { secretKv } from '../secrets/secretStore'
import {
  assertStoreWritable,
  noteCorruptStore,
  readStoredJson,
} from '../store/corrupt'
import { assertSafeHttpUrl, assertSafeWsUrl } from './endpointUrls'

export interface HubConfig {
  id: string
  name: string
  /** wss:// signaling endpoint (y-webrtc) */
  signalingUrl: string
  /** stun: URL (optional) */
  stunUrl?: string
  /** turn: URL (optional) */
  turnUrl?: string
  turnUsername?: string
  turnCredential?: string
  /** AppView search API base URL */
  appviewUrl: string
  /** Default PDS base URL offered at publishing sign-in */
  pdsUrl: string
  /**
   * PLC directory base URL for this hub's PDS (optional, F6
   * 2026-12-31 review). When set, Discover binding verification
   * resolves author DID documents against THIS PLC first and only
   * falls back to the public plc.directory for authors it does not
   * know — opening a public recipe from a hub-local author no longer
   * leaks that author's DID lookup to a third party.
   */
  plcUrl?: string
}

export const HUBS_KEY = 'longtable:hubs:v1'

export const DEFAULT_HUB_ID = 'local-dev'

/**
 * Build-time dev TURN password for the seeded hub. Non-release builds
 * (CI proofs, dev) inject VITE_LT_DEV_TURN_PASSWORD from the ops
 * password store; release builds never set it, so the published app
 * ships with no TURN credential for the dev hub at all.
 */
const DEV_TURN_PASSWORD: string | undefined =
  import.meta.env.VITE_LT_DEV_TURN_PASSWORD || undefined

/**
 * Recognizing the pre-scrub seeded hub WITHOUT shipping its values.
 *
 * Existing installs carry the old default-hub id/name (and the burned
 * dev TURN credential) in their localStorage registry; loadRegistry
 * renames the entry in place (see migrateLegacyDefaultHub). Those old
 * values must never appear in this repository or in a shipped bundle
 * again -- not even as string fragments, which concatenate at build
 * time. The migration therefore matches on FNV-1a-64 digests of the
 * old values instead of the values themselves.
 *
 * Why a non-cryptographic hash: the old values are already public
 * (pre-scrub git history, old shipped bundles) and the credential is
 * burned/rotated, so the digest is NOT a secrecy boundary -- it only
 * lets the migration recognize the values without writing them down.
 * FNV-1a-64 is deterministic across JS engines (BigInt arithmetic is
 * exact), synchronous (this migration runs inside the synchronous
 * loadRegistry, reachable from React render initializers before
 * libsodium's WASM init -- so the codebase's BLAKE2b helper, which
 * needs `await cryptoReady()`, cannot be used here), and needs no new
 * dependency. The digests below are derived from the values that
 * actually shipped, in d725e40:src/hubs/hubs.ts (the scrub parent);
 * ci/check-legacy-hub-digests.py re-derives them from git history at
 * build time and fails the pipeline on any mismatch, so a wrong
 * digest can never ship silently again. The unit tests pin the hash
 * against the FNV-1a-64 test vectors.
 */
export function legacyMatchHash(value: string): string {
  let hash = BigInt('0xcbf29ce484222325')
  const bytes = new TextEncoder().encode(value)
  for (const b of bytes) {
    hash ^= BigInt(b)
    hash = (hash * BigInt('0x100000001b3')) & BigInt('0xffffffffffffffff')
  }
  return hash.toString(16).padStart(16, '0')
}

/**
 * FNV-1a-64 digests of the pre-scrub legacy hub id, name, and TURN
 * credential — the values that actually shipped (d725e40:src/hubs/hubs.ts).
 *
 * Correction (2026-11-15, review C1): the digests committed by 440c8ac
 * hashed the fragment-joined strings from 0d4423e, which never shipped,
 * so migrateLegacyDefaultHub could never fire on a real device. The
 * corrected digests below are the ones ci/check-legacy-hub-digests.py
 * re-derives from the pre-scrub file at build time.
 */
export interface LegacyHubHashes {
  id: string
  name: string
  credential: string
}

export const LEGACY_HUB_HASHES: LegacyHubHashes = {
  id: '5e9a8751d9a03b3f',
  name: '7eca6bcb61324caf',
  credential: '7d1624db0754b5f6',
}

/**
 * The built-in hub: Phase 1–3 dev endpoints (emulator view of the dev rig).
 *
 * Release builds inject no dev TURN password, so this entry carries a
 * TURN URL + username with no credential. That shape is kept (rather
 * than dropping turnUrl/turnUsername when no password is injected) so
 * dev/proof builds with the password keep their TURN relay and a user
 * can fill the password in Hubs settings — but it must never reach an
 * RTCPeerConnection as-is: browsers reject the whole constructor for a
 * credential-less TURN entry (F1, 2026-12-31 review). getIceServers
 * is the load-bearing guard: it skips any TURN entry lacking a
 * username or credential, from any hub, including registries already
 * persisted by older builds.
 */
export const DEFAULT_HUB: HubConfig = {
  id: DEFAULT_HUB_ID,
  name: 'Local dev hub',
  signalingUrl: 'wss://10.0.2.2:4444',
  stunUrl: 'stun:10.0.2.2:3478',
  turnUrl: 'turn:10.0.2.2:3478',
  turnUsername: 'longtable',
  turnCredential: DEV_TURN_PASSWORD,
  appviewUrl: 'http://localhost:3210',
  pdsUrl: 'http://localhost:2583',
  // No plcUrl on the seeded placeholder (Wave 3 follow-up): this hub
  // is not a configured discovery service (U-M5), and a seeded
  // http://localhost:2582 PLC is actively harmful on Android, where
  // localhost is the device/emulator itself — the rig PLC is
  // unreachable there, so every Discover open of an author the
  // public directory does not know (testnet / hub-local authors)
  // became inconclusive ('binding-unknown') and the session-PDS
  // hint fallback that previously verified them was never
  // consulted. Even reachable, the rig PLC's DID documents name
  // http://localhost:2583 as the PDS, equally unreachable from the
  // emulator. A PLC is a property of a hub the user actually
  // configured (invite link or Hub settings, F6); the placeholder
  // claims none. Persisted registries seeded with the old value
  // are healed by stripSeededPlcUrl below.
}

/**
 * Rename a persisted pre-scrub default-hub entry in place: new id,
 * the default name restored (only when the entry still carries the
 * legacy default name — a user-renamed hub keeps its name), the burned
 * TURN credential swapped for the build-injected one or dropped, and
 * activeId followed. All other fields are preserved; no entry is added
 * or removed, so an existing hub list migrates without loss or
 * duplication. Returns true when anything changed.
 *
 * Matching is by digest (see legacyMatchHash): the stored id, name,
 * and credential are hashed and compared against the digest set, so
 * the old values never appear in this file or the shipped bundle.
 * `hashes` is injectable so unit tests can exercise the same code path
 * with synthetic values; it accepts one set or a list of sets.
 * Production matches LEGACY_HUB_HASHES only (the corrected digests);
 * the name/credential checks use the same set the id matched, so a
 * mixed entry keeps the fields it does not recognize. The defensive
 * second set (LEGACY_HUB_HASHES_V0, fragment-joined strings that never
 * shipped) was matched for one release only (v0.2.2) and removed after
 * it — no real device can carry fragment-valued entries.
 *
 * S23: the id digest ALONE is not enough to rename an entry. FNV-1a-64
 * is 64-bit, so a user hub id could in principle collide with the
 * legacy id digest — and renaming it would silently rewire the user's
 * hub to the default. The entry is renamed only when the id digest
 * matches AND the same set's name digest or credential digest also
 * matches: a real legacy entry always carries the legacy default name
 * (unless the user renamed it, in which case it still carries the
 * burned credential) — so a genuine legacy hub always satisfies one
 * of the two, and an id-only collision satisfies neither. activeId
 * follows only when it named the renamed entry itself, never on its
 * own digest match.
 */
export function migrateLegacyDefaultHub(
  reg: HubRegistry,
  hashes: LegacyHubHashes | LegacyHubHashes[] = LEGACY_HUB_HASHES,
): boolean {
  const sets = Array.isArray(hashes) ? hashes : [hashes]
  const legacy = reg.hubs.find((h) =>
    sets.some((s) => legacyMatchHash(h.id) === s.id),
  )
  if (!legacy) return false
  const matched = sets.find((s) => legacyMatchHash(legacy.id) === s.id) as LegacyHubHashes
  const nameMatches = legacyMatchHash(legacy.name) === matched.name
  const credentialMatches =
    legacy.turnCredential !== undefined &&
    legacyMatchHash(legacy.turnCredential) === matched.credential
  // S23 dedupe guard: an id-digest collision with neither the legacy
  // name nor the legacy credential is not the legacy hub — leave it
  // exactly as the user configured it.
  if (!nameMatches && !credentialMatches) return false
  const wasActive = reg.activeId === legacy.id
  legacy.id = DEFAULT_HUB_ID
  if (nameMatches) legacy.name = DEFAULT_HUB.name
  if (credentialMatches) {
    if (DEV_TURN_PASSWORD) legacy.turnCredential = DEV_TURN_PASSWORD
    else delete legacy.turnCredential
  }
  if (wasActive) {
    reg.activeId = DEFAULT_HUB_ID
  }
  return true
}

/**
 * The PLC URL Wave 3 briefly seeded on the default hub. Recognized
 * here only so persisted registries carrying that exact seeded
 * shape can be healed (see stripSeededPlcUrl); it is not a value
 * any hub should be seeded with again.
 */
const SEEDED_PLC_URL = 'http://localhost:2582'

/**
 * Heal a persisted default hub still carrying the Wave 3 seeded
 * PLC URL (Wave 3 follow-up): an entry with the default id, the
 * seeded plcUrl, and every other endpoint still at its default is
 * the untouched placeholder, so the plcUrl came from seeding, not
 * from the user — drop it, restoring the placeholder to claiming
 * no PLC (see DEFAULT_HUB). An entry the user edited (any endpoint
 * moved off its default) keeps its plcUrl exactly as configured:
 * at that point the PLC is part of a hub they chose. Returns true
 * when anything changed.
 */
function stripSeededPlcUrl(reg: HubRegistry): boolean {
  const hub = reg.hubs.find((h) => h.id === DEFAULT_HUB_ID)
  if (!hub || hub.plcUrl !== SEEDED_PLC_URL) return false
  if (
    hub.appviewUrl !== DEFAULT_HUB.appviewUrl ||
    hub.pdsUrl !== DEFAULT_HUB.pdsUrl ||
    hub.signalingUrl !== DEFAULT_HUB.signalingUrl
  ) {
    return false
  }
  delete hub.plcUrl
  return true
}

export interface HubRegistry {
  hubs: HubConfig[]
  activeId: string
}

/**
 * The default store: the secure store (src/secrets/secretStore.ts).
 * It routes the registry (which carries TURN credentials) to the
 * Keystore on Android and to localStorage on web, and it never throws
 * when localStorage is absent (unit tests run under node) — endpoint
 * resolution must never crash a caller that only wanted the default hub.
 */
export function defaultKv(): KeyValueStore {
  return secretKv
}

function isHubConfig(o: unknown): o is HubConfig {
  if (typeof o !== 'object' || o === null) return false
  const h = o as Record<string, unknown>
  return (
    typeof h.id === 'string' && !!h.id &&
    typeof h.name === 'string' &&
    typeof h.signalingUrl === 'string' && !!h.signalingUrl &&
    typeof h.appviewUrl === 'string' && !!h.appviewUrl &&
    typeof h.pdsUrl === 'string' && !!h.pdsUrl &&
    (h.plcUrl === undefined || (typeof h.plcUrl === 'string' && !!h.plcUrl))
  )
}

/**
 * Load the hub registry (H9). Absent reads as the seeded default hub.
 * Corrupt JSON — or a value with no valid hub entry at all — is
 * quarantined (bytes preserved, see src/store/corrupt.ts) and reads
 * as the seeded default. Entries that fail validation are dropped
 * individually: one bad hub entry no longer wipes every hub (the old
 * `.every(isHubConfig)` check discarded the whole registry for a
 * single bad entry).
 *
 * rel NEW-L23 (accepted residual — see docs/accepted-risks.md): the
 * corrupt and zero-valid branches below return the seeded default
 * WITHOUT running migrateLegacyDefaultHub, so a device whose registry
 * is damaged never migrates its legacy default hub — it must re-enter
 * its hubs. Migration against the quarantined bytes is not possible:
 * unparseable JSON has no entries to migrate, and entries that fail
 * validation fail it for reasons the migration (id/name/credential
 * rename) cannot repair. The quarantined bytes are inert (never read
 * as config, never sent anywhere); discarding them heals to the
 * seeded default.
 */
function loadRegistry(kv: KeyValueStore): HubRegistry {
  const read = readStoredJson(kv, HUBS_KEY)
  if (read.status === 'absent') {
    return { hubs: [{ ...DEFAULT_HUB }], activeId: DEFAULT_HUB_ID }
  }
  if (read.status === 'corrupt') {
    return { hubs: [{ ...DEFAULT_HUB }], activeId: DEFAULT_HUB_ID }
  }
  const obj = read.value
  if (typeof obj !== 'object' || obj === null || !Array.isArray((obj as HubRegistry).hubs)) {
    noteCorruptStore(kv, HUBS_KEY, read.raw, 'not a hub registry object')
    return { hubs: [{ ...DEFAULT_HUB }], activeId: DEFAULT_HUB_ID }
  }
  const reg = obj as HubRegistry
  const hubs = reg.hubs.filter(isHubConfig)
  if (hubs.length === 0) {
    noteCorruptStore(kv, HUBS_KEY, read.raw, 'no valid hub entries')
    return { hubs: [{ ...DEFAULT_HUB }], activeId: DEFAULT_HUB_ID }
  }
  const clean: HubRegistry = { hubs, activeId: reg.activeId }
  const migrated = migrateLegacyDefaultHub(clean)
  const stripped = stripSeededPlcUrl(clean)
  if (migrated || stripped) saveRegistry(clean, kv)
  if (!clean.hubs.some((h) => h.id === clean.activeId)) {
    clean.activeId = clean.hubs[0].id
  }
  return clean
}

/**
 * Persist the registry. Refuses (throws CorruptStoreError) when the
 * stored registry is corrupt: a hub change that saved over the
 * damaged bytes would drop every configured hub. Backup restore does
 * not cover hubs (they are re-enterable settings) — a corrupt
 * registry heals by discarding the damaged copy from the app's
 * corruption banner, which restores the seeded default.
 */
function saveRegistry(reg: HubRegistry, kv: KeyValueStore): void {
  assertStoreWritable(HUBS_KEY)
  try {
    kv.setItem(HUBS_KEY, JSON.stringify(reg))
  } catch {
    /* storage unavailable — hub selection is session-only then */
  }
}

/** All configured hubs, active hub first. */
export function listHubs(kv: KeyValueStore = defaultKv()): HubConfig[] {
  const reg = loadRegistry(kv)
  const active = reg.hubs.find((h) => h.id === reg.activeId) ?? reg.hubs[0]
  return [active, ...reg.hubs.filter((h) => h.id !== active.id)]
}

/** The currently selected hub. */
export function getActiveHub(kv: KeyValueStore = defaultKv()): HubConfig {
  return listHubs(kv)[0]
}

/**
 * The active hub if the user actually configured one, else null
 * (U-M5). The seeded built-in hub is a development placeholder
 * pointing at localhost endpoints; treating it as a configured
 * discovery/publishing service made Discover fail opaquely against
 * http://localhost:3210 on a fresh install. A built-in entry whose
 * endpoints the user edited away from the defaults counts as
 * configured — they chose those endpoints.
 */
export function getUserConfiguredHub(
  kv: KeyValueStore = defaultKv(),
): HubConfig | null {
  const hub = getActiveHub(kv)
  if (hub.id !== DEFAULT_HUB_ID) return hub
  if (
    hub.appviewUrl !== DEFAULT_HUB.appviewUrl ||
    hub.pdsUrl !== DEFAULT_HUB.pdsUrl ||
    hub.signalingUrl !== DEFAULT_HUB.signalingUrl ||
    hub.plcUrl !== DEFAULT_HUB.plcUrl
  ) {
    return hub
  }
  return null
}

/** Select a hub by id. Purely an endpoint change — no data moves. */
export function setActiveHub(id: string, kv: KeyValueStore = defaultKv()): HubConfig {
  const reg = loadRegistry(kv)
  const hub = reg.hubs.find((h) => h.id === id)
  if (!hub) throw new Error(`unknown hub: ${id}`)
  reg.activeId = id
  saveRegistry(reg, kv)
  return hub
}

let idCounter = 0

/**
 * Sec L14: validate a hub's endpoint URLs. Signaling is ws(s),
 * AppView + PDS are http(s); plaintext is loopback-only in each
 * case (see endpointUrls.ts). Throws a plain-language Error.
 */
function assertHubUrls(hub: HubConfig): void {
  assertSafeWsUrl(hub.signalingUrl, 'Signaling URL')
  assertSafeHttpUrl(hub.appviewUrl, 'Discovery (AppView) URL')
  assertSafeHttpUrl(hub.pdsUrl, 'Publishing (PDS) URL')
  if (hub.plcUrl) assertSafeHttpUrl(hub.plcUrl, 'PLC URL')
}

/** Add a hub; returns it (with its generated id). Does not activate it. */
export function addHub(
  input: Omit<HubConfig, 'id'> & { id?: string },
  kv: KeyValueStore = defaultKv(),
): HubConfig {
  const reg = loadRegistry(kv)
  const id =
    input.id ??
    `hub-${Date.now().toString(36)}-${(idCounter++).toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`
  if (reg.hubs.some((h) => h.id === id)) throw new Error(`duplicate hub id: ${id}`)
  const hub: HubConfig = { ...input, id }
  if (!isHubConfig(hub)) throw new Error('invalid hub configuration')
  // Sec L14: a hub's URLs carry JWTs / sync traffic — refuse
  // plaintext to a non-local host at write time, before anything
  // is saved. (A registry saved before this rule keeps loading;
  // its URLs fail closed at first use instead — see
  // endpointUrls.ts.)
  assertHubUrls(hub)
  reg.hubs.push(hub)
  saveRegistry(reg, kv)
  return hub
}

/**
 * Parse a hub invite link (Wave 7, U-M12): one link carrying all six
 * hub fields, so adding a hub is a paste instead of six hand-typed
 * fields:
 *   longtable://hub?name=…&signaling=wss://…&turn=turn:…&turnUser=…&turnPass=…&appview=https://…&pds=https://…&plc=https://…
 * Only name/signaling/appview/pds are required (the same four the
 * manual form requires); TURN and PLC fields are optional. Throws a plain
 * Error when the text is not a hub invite link or a required field is
 * missing. URL safety (no plaintext to a non-local host) is enforced
 * later, by addHub — parsing alone never writes.
 */
export function parseHubInviteLink(text: string): Omit<HubConfig, 'id'> {
  const trimmed = text.trim()
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('That is not a hub invite link — it should start with longtable://hub?')
  }
  if (url.protocol !== 'longtable:' || url.hostname !== 'hub') {
    throw new Error('That is not a hub invite link — it should start with longtable://hub?')
  }
  const q = url.searchParams
  const name = q.get('name')?.trim()
  const signaling = q.get('signaling')?.trim()
  const appview = q.get('appview')?.trim()
  const pds = q.get('pds')?.trim()
  if (!name) throw new Error('The invite link has no hub name.')
  if (!signaling) throw new Error('The invite link has no signaling URL.')
  if (!appview) throw new Error('The invite link has no discovery (AppView) URL.')
  if (!pds) throw new Error('The invite link has no publishing (PDS) URL.')
  const turn = q.get('turn')?.trim() || undefined
  const turnUser = q.get('turnUser')?.trim() || undefined
  const turnPass = q.get('turnPass') || undefined
  const plc = q.get('plc')?.trim() || undefined
  return {
    name,
    signalingUrl: signaling,
    ...(turn
      ? { turnUrl: turn, stunUrl: turn.replace(/^turn:/, 'stun:') }
      : {}),
    ...(turnUser ? { turnUsername: turnUser } : {}),
    ...(turnPass ? { turnCredential: turnPass } : {}),
    appviewUrl: appview,
    pdsUrl: pds,
    ...(plc ? { plcUrl: plc } : {}),
  }
}

/** Replace a hub's fields in place (id is immutable). */
export function updateHub(
  id: string,
  patch: Partial<Omit<HubConfig, 'id'>>,
  kv: KeyValueStore = defaultKv(),
): HubConfig {
  const reg = loadRegistry(kv)
  const i = reg.hubs.findIndex((h) => h.id === id)
  if (i < 0) throw new Error(`unknown hub: ${id}`)
  const next = { ...reg.hubs[i], ...patch, id }
  if (!isHubConfig(next)) throw new Error('invalid hub configuration')
  assertHubUrls(next)
  reg.hubs[i] = next
  saveRegistry(reg, kv)
  return next
}

/**
 * Remove a hub. Removing the active hub activates the first remaining one.
 * The built-in default hub can be removed like any other once another hub
 * exists — a hub is just endpoints; nothing else references it.
 */
export function removeHub(id: string, kv: KeyValueStore = defaultKv()): void {
  const reg = loadRegistry(kv)
  if (reg.hubs.length <= 1) throw new Error('cannot remove the last hub')
  reg.hubs = reg.hubs.filter((h) => h.id !== id)
  if (reg.activeId === id) reg.activeId = reg.hubs[0].id
  saveRegistry(reg, kv)
}

/**
 * ICE servers from ALL configured hubs, the given (or active) hub first.
 * The redundancy is the point (E8): if one hub's TURN is dead, peers can
 * still relay via any other hub's TURN. Duplicate URLs are dropped —
 * first occurrence wins, so the primary hub's credentials apply to a
 * shared TURN endpoint.
 *
 * F1 (2026-12-31 review, Critical): a TURN entry without BOTH a
 * username and a credential is skipped, never emitted. Browsers throw
 * InvalidAccessError from the RTCPeerConnection constructor when any
 * turn:/turns: URL lacks either field, which killed every peer
 * connection in release builds (the seeded default hub carries a TURN
 * URL + username and, by design, no credential) and stayed broken
 * after adding a proper hub until the default hub was removed. The
 * same poison arrives via any user-added or invite-imported hub with
 * a TURN URL but a missing username/password, so the guard is here,
 * for every hub — not only in DEFAULT_HUB. A skipped entry does not
 * claim its URL in `seen`: a later hub carrying the same TURN endpoint
 * WITH credentials must still contribute it.
 */
export function getIceServers(
  hub?: HubConfig,
  kv: KeyValueStore = defaultKv(),
): RTCIceServer[] {
  const hubs = listHubs(kv)
  const ordered = hub ? [hub, ...hubs.filter((h) => h.id !== hub.id)] : hubs
  const servers: RTCIceServer[] = []
  const seen = new Set<string>()
  for (const h of ordered) {
    if (h.stunUrl && !seen.has(h.stunUrl)) {
      seen.add(h.stunUrl)
      servers.push({ urls: h.stunUrl })
    }
    if (h.turnUrl && !seen.has(h.turnUrl)) {
      const username = h.turnUsername?.trim()
      if (!username || !h.turnCredential) continue
      seen.add(h.turnUrl)
      servers.push({
        urls: h.turnUrl,
        username,
        credential: h.turnCredential,
      })
    }
  }
  return servers
}

/**
 * The rendezvous list for y-webrtc: `primary` first (e.g. the signaling a
 * share/friend invite was created with), then every configured hub's
 * signaling, deduplicated. Peers rendezvous on ANY of these — this is the
 * hub-death failover mechanism: if the primary dies, the remaining
 * connections were already established and keep working.
 */
export function getSignalingUrls(
  primary?: string,
  kv: KeyValueStore = defaultKv(),
): string[] {
  const urls: string[] = []
  const push = (u?: string) => {
    if (u && !urls.includes(u)) urls.push(u)
  }
  push(primary)
  for (const h of listHubs(kv)) push(h.signalingUrl)
  return urls
}
