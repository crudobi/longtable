/**
 * P2P sharing via y-webrtc. One room per shared recipe; the signaling server
 * only routes WebRTC handshake messages and never sees recipe content.
 *
 * Flow:
 *   host:  shareRecipe(id) -> QR payload -> guest scans/pastes
 *   guest: joinShare(payload) -> empty Y.Doc with the SAME guid -> y-webrtc
 *          sync populates it from the host -> registered in the guest's index
 *
 * Room authentication: every share created by this build carries a random
 * 32-byte secret in its payload. Both sides pass it to y-webrtc as the
 * room password, so signaling traffic for the room is encrypted with it
 * and a peer without the secret cannot join or inject updates — knowing
 * the recipe id (which is NOT a secret: publishing a recipe exposes it as
 * the record's rkey) is no longer enough. Payloads from older builds have
 * no secret and still join passwordless: they stay exactly as open as
 * they always were (see parseSharePayload).
 *
 * Snapshot plaintext (Sec L3, intended): the embedded snapshot is the
 * recipe itself in plaintext — a QR guest holds no key yet, so there is
 * nothing to decrypt it with, and the snapshot IS the thing being
 * shared. Anyone holding the code can read the recipe; the secret
 * protects the LIVE room (later edits), not the snapshot. The snapshot
 * is schema-checked instead: parseSharePayload validates its keys on a
 * scratch doc and joinShare validates again on the real doc
 * (validateSharedDoc), so a crafted code cannot smuggle unknown
 * fields into the guest's store.
 *
 * Shares persist in the secure store (Keystore on Android, localStorage
 * on web — see src/secrets/secretStore.ts) and are rejoined on every
 * launch, so peers reconnect after app restarts (this is also what
 * heals a partition). Share records carry the room secret, so they are
 * crown-jewel secrets, not plain preferences.
 * A share ends only through leaveShare(), which destroys the provider and
 * deletes the record — deleting the recipe or narrowing its visibility
 * without leaving would resurrect the room on the next launch.
 *
 * Provenance (H5 + L8): a v2 share payload names the recipe's
 * owner DID (SharePayload.ownerDid) — unauthenticated payload data,
 * recorded as a claimed owner. joinShare records received
 * provenance for BOTH versions (v1: owner unknown), so the H4 gate
 * refuses to publish or QR-share the guest's copy onward either
 * way; the Join UI warns before a v1 join. The payload's signaling
 * URL is validated at parse (L8): wss anywhere, ws loopback only —
 * a QR code must not point the guest at a plaintext ws:// attacker
 * signaling server. See src/friends/provenance.ts.
 */
import * as Y from 'yjs'
import { getOrCreateDoc, getRepo, dropDoc } from '../store/repo'
import type { KeyValueStore } from '../identity/identity'
import { getOrCreateIndex, RECIPE_LIMITS, RECIPE_MAP, registerSharedRecipe } from '../store/recipes'
import { DEFAULT_HUB, getActiveHub, getIceServers, getSignalingUrls } from '../hubs/hubs'
import { secretKv } from '../secrets/secretStore'
import {
  CorruptStoreError,
  assertStoreWritable,
  noteCorruptStore,
  readStoredJson,
} from '../store/corrupt'
import {
  getRecipeProvenance,
  receivedRecipeRefusal,
  recordReceivedProvenance,
} from '../friends/provenance'
import { assertSafeWsUrl } from '../hubs/endpointUrls'
import {
  assertIceServersUsable,
  clearPeerError,
  peerErrorFor,
  recordPeerError,
} from './peerConnection'

// y-webrtc is lazy-loaded on first joinRoom: it pulls in WebRTC shims that we
// don't want evaluated at app startup (and it keeps the initial bundle lean).
// The type is imported statically for TypeScript.
import type { WebrtcProvider as WebrtcProviderType } from 'y-webrtc'

/**
 * The built-in default hub's signaling URL (kept for compatibility).
 * New code resolves endpoints from the hub registry instead:
 * `getActiveHub().signalingUrl`, `getIceServers()`, `getSignalingUrls()`.
 */
export const DEFAULT_SIGNALING_URL = 'wss://10.0.2.2:4444'
export const SHARES_KEY = 'longtable:shares'

/** ICE servers for the built-in default hub (compat export; live code uses
 * `getIceServers()` from the hub registry so the ACTIVE hub supplies TURN.
 * Any TURN credential comes from the registry / build-time injection —
 * never from a source constant). */
export const ICE_SERVERS: RTCIceServer[] = getIceServers(DEFAULT_HUB)

/** Encode a Uint8Array as base64 (browser-safe). */
function u8ToBase64(u8: Uint8Array): string {
  let s = ''
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i])
  return btoa(s)
}

/** Decode a base64 string to Uint8Array (browser-safe). */
function base64ToU8(b64: string): Uint8Array {
  const s = atob(b64)
  const u8 = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i)
  return u8
}

export interface SharePayload {
  /**
   * Payload version. 1 = the original shape (no owner); 2 = carries
   * `ownerDid` (H5), so a guest can record provenance and the H4 gate
   * refuses re-publish / re-share of the host's recipe. v1 payloads
   * are still accepted (fallback) but stay ungated until re-shared —
   * see docs/architecture.md (p2p) and src/friends/provenance.ts.
   * A v1 payload carrying `ownerDid` is rejected: no build mints
   * that shape, so it is forged or corrupted.
   */
  v: 1 | 2
  /** y-webrtc room both devices join */
  room: string
  /** signaling server URL both devices use */
  signaling: string
  /** recipe id (= Yjs doc guid, identical on both devices) */
  recipeId: string
  /** human-readable, shown on the join confirmation */
  title: string
  /** base64-encoded Yjs state update (snapshot) for instant initial sync */
  snapshot: string
  /**
   * DID of the recipe's owner (v2 only). The guest records it as
   * provenance (recordReceivedProvenance in joinShare), so the H4
   * gate at every wide-exposure exit refuses to publish or QR-share
   * the copy onward. Absent on v1 payloads minted before this field
   * existed — those copies stay ungated until the host re-shares
   * (minting a v2 payload) and the guest re-joins.
   */
  ownerDid?: string
  /**
   * Base64 32-byte room secret, used as the y-webrtc password. Absent in
   * payloads minted by builds before room authentication existed.
   */
  secret?: string
  /**
   * Set when this share upgraded a legacy (pre-auth, passwordless) share:
   * the secret is fresh, so guests holding the old code can no longer sync
   * and need this new code. Surfaced so the UI can say so at share time.
   * Not part of the invitation itself; joiners ignore it.
   */
  upgradedFromLegacy?: boolean
}

export interface ShareRecord {
  recipeId: string
  room: string
  signaling: string
  role: 'host' | 'guest'
  /** Room secret from the payload; absent for legacy (pre-auth) shares. */
  secret?: string
}

/** A fresh random room secret (32 bytes, base64). */
function newShareSecret(): string {
  return u8ToBase64(crypto.getRandomValues(new Uint8Array(32)))
}

const providers = new Map<string, WebrtcProviderType>()

/**
 * Callbacks fired when any shared doc updates (local or remote edit).
 * The argument says whether the update arrived over the wire: y-webrtc
 * applies remote sync with a non-null transaction origin (the room),
 * while local transacts and IndexedDB loads carry a null origin
 * (NEW-M7 merge notice — the app only warns about REMOTE changes
 * landing under an open detail view, never about the user's own save).
 */
const updateListeners = new Set<(remote: boolean) => void>()

/**
 * Subscribe to shared-doc updates. The app uses this to refresh the list and
 * the open detail view when a friend's edit arrives. Returns an unsubscribe.
 */
/**
 * Debug hook for e2e proof: export/import Yjs updates as base64.
 * Used to verify CRDT merge when y-webrtc transport is unavailable
 * (e.g. emulator NAT). Not for production use.
 */
export function onShareUpdate(cb: (remote: boolean) => void): () => void {
  updateListeners.add(cb)
  return () => {
    updateListeners.delete(cb)
  }
}

/**
 * The doc 'update' listener attached in joinRoom (named so leaveShare
 * can detach exactly this function). The origin is the Yjs transaction
 * origin: non-null only for updates applied from a peer over y-webrtc
 * (see the updateListeners comment above).
 */
function handleDocUpdate(_update: Uint8Array, origin: unknown): void {
  notifyUpdate(origin)
}

function notifyUpdate(origin?: unknown): void {
  const remote = origin !== null && origin !== undefined
  for (const cb of updateListeners) {
    try {
      cb(remote)
    } catch (e) {
      console.warn('share update listener failed', e)
    }
  }
}

export function roomForRecipe(recipeId: string): string {
  return `longtable-share-${recipeId}`
}

/**
 * The only keys a shared recipe doc may carry (Sec L3). Exactly the
 * keys createRecipe / updateRecipe write (src/store/recipes.ts) — a
 * snapshot naming any other key is a crafted doc, not a recipe this
 * app produced. This matters because getRecipe reads `visibility`
 * straight off the map: without the allowlist a crafted snapshot
 * could stamp a guest's local copy `visibility: 'public'` (or any
 * other field the render path trusts) before it is ever listed.
 */
const SHARED_DOC_KEYS = new Set([
  'schemaVersion',
  'title',
  'ingredients',
  'steps',
  'photos',
  'createdAt',
  'updatedAt',
  'visibility',
  'prepMinutes',
  'cookMinutes',
  'description',
  'recipeYield',
  'tags',
  'author',
  'sourceUrl',
])

/**
 * Validate the content of a shared recipe doc before it is registered
 * (S9). A share snapshot is unauthenticated bytes from a QR code or a
 * pasted string: a crafted code could carry a non-string title, huge
 * arrays, or thousands of photos that would otherwise be persisted into
 * IndexedDB and handed straight to the render path. Returns the title to
 * list (trimmed, capped at RECIPE_LIMITS.titleChars, matching the
 * importer and store caps). Throws on anything that cannot be safely
 * listed; an over-long title alone is truncated, not refused, so a
 * pre-fix recipe with a long title still joins.
 *
 * Sec L3: the snapshot's keys are schema-checked too — any map key
 * outside SHARED_DOC_KEYS is refused, on parse (parseSharePayload
 * applies the snapshot to a scratch doc and calls this) and on apply
 * (joinShare calls this after applying the snapshot to the real doc).
 */
export function validateSharedDoc(doc: Y.Doc): string {
  const map = doc.getMap(RECIPE_MAP)
  for (const key of map.keys()) {
    if (!SHARED_DOC_KEYS.has(key)) {
      throw new Error(`That share code carries an unknown recipe field (${key}).`)
    }
  }
  const title = map.get('title')
  if (typeof title !== 'string' || !title.trim()) {
    throw new Error('That share code does not contain a readable recipe.')
  }
  const checkList = (key: string, max: number): void => {
    const value = map.get(key)
    if (value === undefined) return
    if (!(value instanceof Y.Array)) {
      throw new Error(`That share code has a malformed ${key} list.`)
    }
    if (value.length > max) {
      throw new Error(`That share code has too many ${key} entries (${value.length}).`)
    }
    for (const item of value.toArray()) {
      if (typeof item !== 'string' || item.length > RECIPE_LIMITS.itemChars) {
        throw new Error(`That share code has a malformed ${key} entry.`)
      }
    }
  }
  checkList('ingredients', RECIPE_LIMITS.listItems)
  checkList('steps', RECIPE_LIMITS.listItems)
  checkList('photos', RECIPE_LIMITS.photos)
  return title.trim().slice(0, RECIPE_LIMITS.titleChars)
}

/**
 * Load the saved share records (H9). Absent reads as empty; corrupt
 * JSON — or a top-level value that is not an array — is quarantined
 * (bytes preserved, see src/store/corrupt.ts) and reads as empty.
 * Records that fail the shape check are dropped individually: one bad
 * record never wipes the other shares. Exported for App's startup
 * corruption probe (the app's live store is the secure store).
 */
export function loadShares(): ShareRecord[] {
  return listShares(secretKv)
}

/**
 * Key/value-parameterized share-record access (Wave 3 C3: the encrypted
 * backup reads/writes share records through an injectable store instead
 * of the app's global store). Same key, same shape, same
 * validation-light parse as loadShares. The default is secretKv —
 * share records carry the 32-byte room secret, so they are crown
 * jewels and route to the Keystore on native, exactly like
 * loadShares(); the old raw-localStorage default was a stale
 * pre-Keystore default that read a different store than the app
 * writes to on native.
 */
export function listShares(kv: KeyValueStore = secretKv): ShareRecord[] {
  const read = readStoredJson(kv, SHARES_KEY)
  if (read.status === 'absent') return []
  if (read.status === 'corrupt') return []
  if (!Array.isArray(read.value)) {
    noteCorruptStore(kv, SHARES_KEY, read.raw, 'not a JSON array')
    return []
  }
  return (read.value as ShareRecord[]).filter(
    (s): s is ShareRecord =>
      typeof s === 'object' &&
      s !== null &&
      typeof (s as ShareRecord).recipeId === 'string' &&
      typeof (s as ShareRecord).room === 'string' &&
      typeof (s as ShareRecord).signaling === 'string' &&
      ((s as ShareRecord).role === 'host' || (s as ShareRecord).role === 'guest'),
  )
}

/**
 * Replace the whole saved share-record list (backup restore). Refuses
 * (throws CorruptStoreError) when the stored list is corrupt: a
 * restore that saved over the damaged bytes would drop every other
 * share. Backup restore clears the corruption record first — it is
 * the deliberate replacement path.
 */
export function saveShares(kv: KeyValueStore, shares: ShareRecord[]): void {
  assertStoreWritable(SHARES_KEY)
  kv.setItem(SHARES_KEY, JSON.stringify(shares))
}

function saveShare(rec: ShareRecord): void {
  const shares = loadShares().filter((s) => s.recipeId !== rec.recipeId)
  shares.push(rec)
  // H9: refuse to persist over a corrupt share list (throws
  // CorruptStoreError — NOT swallowed by the storage catch below, so
  // joining a share can never silently drop the other shares' records).
  assertStoreWritable(SHARES_KEY)
  try {
    secretKv.setItem(SHARES_KEY, JSON.stringify(shares))
  } catch {
    /* storage full or unavailable — sharing still works for this session */
  }
}

/**
 * Remove the saved share record for a recipe, if one exists. Returns
 * whether the record is gone afterwards (N-E): false when the removal
 * was refused — the stored list is corrupt, so the record is
 * unreadable but the bytes stay preserved, and a later restore could
 * bring the record back. The refusal is logged, not thrown —
 * leaveShare never throws for a missing share.
 */
function deleteShareRecord(recipeId: string): boolean {
  const shares = loadShares().filter((s) => s.recipeId !== recipeId)
  try {
    assertStoreWritable(SHARES_KEY)
    secretKv.setItem(SHARES_KEY, JSON.stringify(shares))
    return true
  } catch (e) {
    if (e instanceof CorruptStoreError) {
      console.warn(
        'share record not removed: the saved share list is damaged — ' +
          'restore from an encrypted backup to recover it',
      )
      return false
    }
    /* storage unavailable — the provider is already dead (leaveShare
       destroys it before this runs), and rejoinShares re-reads storage,
       so a record that cannot be removed here can only come back if
       storage starts working again with the stale record still in it */
    return false
  }
}

/** The saved share for a recipe, if this device shares or joined it. */
export function getShare(recipeId: string): ShareRecord | undefined {
  return loadShares().find((s) => s.recipeId === recipeId)
}

/**
 * Whether this device currently has a live provider for the recipe's
 * room. Introspection for tests and debug UI — the behavioral proof is
 * always "no further updates flow", never this flag alone.
 */
export function hasShareProvider(recipeId: string): boolean {
  return providers.has(roomForRecipe(recipeId))
}

/** Number of connected peers in a room (excluding self), 0 when not joined. */
export function peerCount(room: string): number {
  const p: WebrtcProviderType | undefined = providers.get(room)
  if (!p) return 0
  return Math.max(0, p.awareness.getStates().size - 1)
}

/**
 * The peer-connection error recorded for a share room, if its last
 * join failed to construct a peer connection (F1). The share UI shows
 * this instead of "waiting for your friend to join…" forever; a
 * successful (re)join or leaving the share clears it.
 */
export function sharePeerError(room: string): string | null {
  return peerErrorFor(room)
}

// In-flight room joins (D4): two concurrent joins for one room must
// share one provider build, not race past the `providers.get` check
// and create two providers (the first would leak — leaveShare only
// destroys the one in the map).
const joiningRooms = new Map<string, Promise<WebrtcProviderType>>()

// In-flight joinShare attempts (D4), keyed by recipe id. This is the
// first layer: a second concurrent join for one recipe shares the first
// attempt instead of tripping the fresh-GUID check on the doc the first
// call's snapshot apply just filled in.
const joiningShares = new Map<string, Promise<void>>()

async function joinRoom(
  room: string,
  doc: Y.Doc,
  signaling: string,
  secret?: string,
): Promise<WebrtcProviderType> {
  const existing = providers.get(room)
  if (existing) return existing
  const inFlight = joiningRooms.get(room)
  if (inFlight) return inFlight
  const joining = (async () => {
    const iceServers = getIceServers()
    try {
      // F1: prove the ICE config constructs before joining. y-webrtc
      // would otherwise swallow the constructor rejection into a
      // silent announce loop and the UI would wait forever.
      assertIceServersUsable(iceServers)
      const { WebrtcProvider } = await import('y-webrtc')
      const p = new WebrtcProvider(room, doc, {
        // Rendezvous list: this share's signaling first, then every hub in
        // the registry — peers find each other on ANY live hub (Phase 4).
        signaling: getSignalingUrls(signaling),
        // Room password: y-webrtc encrypts the room's signaling traffic
        // with it; peers without the secret cannot join or inject updates.
        // Omitted entirely for legacy shares (no secret in their payload),
        // which remain passwordless exactly as before.
        ...(secret ? { password: secret } : {}),
        peerOpts: {
          config: {
            iceServers,
          },
        },
      })
      providers.set(room, p)
      doc.on('update', handleDocUpdate)
      clearPeerError(room)
      return p
    } catch (e) {
      // Recorded for the share UI (rejoin-on-launch has no awaiting
      // caller to show it to), then rethrown for callers that do.
      recordPeerError(room, e)
      throw e
    }
  })()
  joiningRooms.set(room, joining)
  try {
    return await joining
  } finally {
    if (joiningRooms.get(room) === joining) {
      joiningRooms.delete(room)
    }
  }
}

/**
 * Destroy every share provider (hub switch): the next join/rejoin rebuilds
 * providers against the new active hub's endpoints. Docs and share records
 * are untouched — switching hubs loses nothing.
 */
export function destroyAllShareProviders(): void {
  for (const p of providers.values()) {
    try {
      p.destroy()
    } catch {
      /* already gone */
    }
  }
  providers.clear()
}

/**
 * Stop sharing a recipe (H1/H7 + H-N2): destroy this device's room
 * provider, detach the share-update listener the provider attached to
 * the doc, and delete the saved share record — so rejoinShares can never
 * resurrect the room on the next launch, and no further local edits
 * reach (ex-)guests.
 *
 * The recipe doc itself is untouched: the recipe stays on this device
 * (a visibility flip or "Stop sharing" must not delete the user's
 * recipe). Deleting the recipe as well is performDeleteFlow's job, which
 * calls this first and then wipes the doc.
 *
 * Idempotent and total: leaving a recipe that was never shared, or
 * leaving twice, is a no-op. Never throws for a missing share; provider
 * teardown is best-effort (destroy() on a live provider does not throw,
 * and a dead one is already gone).
 */
/**
 * Leave a share: destroy the provider and remove the saved record.
 * Returns whether the record is gone afterwards (N-E) — false when
 * the removal was refused (damaged share list), so callers can warn
 * instead of reporting success. The room is left either way.
 */
export function leaveShare(recipeId: string): boolean {
  const room = roomForRecipe(recipeId)
  clearPeerError(room)
  const p = providers.get(room)
  if (p) {
    try {
      p.destroy()
    } catch {
      /* already gone */
    }
    providers.delete(room)
  }
  // The provider attached this listener to the doc in joinRoom; drop it
  // so a left share stops triggering UI refreshes on local edits. Only
  // when the doc is already loaded — an unloaded doc never had one.
  const cached = getRepo().docs.get(recipeId)
  if (cached) {
    try {
      cached.doc.off('update', handleDocUpdate)
    } catch {
      /* ignore */
    }
  }
  return deleteShareRecord(recipeId)
}

/**
 * Host side: start sharing one of my recipes. Idempotent — calling twice
 * returns the same room. The returned payload is what goes in the QR code.
 *
 * H4: a recipe received from a friend is never QR-shared onward — the
 * code would hand the plaintext to anyone who scans it.
 */
export async function shareRecipe(
  recipeId: string,
  title: string,
  signaling: string = getActiveHub().signalingUrl,
  kv: KeyValueStore = secretKv,
  /**
   * The owner's DID (H5). When given, the payload is v2 and carries
   * it, so guests record provenance and cannot re-publish or re-share
   * the recipe as their own. When omitted the payload is v1 (the
   * pre-fix shape) and guests stay ungated — the App always passes
   * its identity DID; only programmatic callers without an identity
   * mint v1.
   */
  ownerDid?: string,
): Promise<SharePayload> {
  const provenance = getRecipeProvenance(recipeId, kv)
  if (provenance) throw new Error(receivedRecipeRefusal(provenance))
  const repo = getRepo()
  const doc = await getOrCreateDoc(repo, recipeId)
  const room = roomForRecipe(recipeId)
  // Reuse the share's existing secret so re-sharing is idempotent; a
  // legacy record (pre-auth) gains a fresh secret here, which upgrades
  // the share: earlier guests hold a passwordless payload and must be
  // given the new code to keep syncing. That upgrade is surfaced to the
  // caller (upgradedFromLegacy on the payload) so the UI can say so at
  // share time instead of silently stranding the old guests.
  const existing = getShare(recipeId)
  const secret = existing?.secret ?? newShareSecret()
  const upgradedFromLegacy =
    existing !== undefined && existing.secret === undefined
  await joinRoom(room, doc, signaling, secret)
  saveShare({ recipeId, room, signaling, role: 'host', secret })
  // Embed a snapshot so the guest gets content instantly, even if y-webrtc
  // hasn't synced yet. y-webrtc handles live updates after the join.
  const snapshot = u8ToBase64(Y.encodeStateAsUpdate(doc))
  // H5: a v2 payload names the owner, so the guest can record
  // provenance. A caller without an identity mints v1 — same bytes
  // as before, ungated until re-shared.
  if (ownerDid !== undefined) {
    return {
      v: 2 as const,
      room,
      signaling,
      recipeId,
      title,
      snapshot,
      secret,
      ownerDid,
      ...(upgradedFromLegacy ? { upgradedFromLegacy: true as const } : {}),
    }
  }
  return {
    v: 1 as const,
    room,
    signaling,
    recipeId,
    title,
    snapshot,
    secret,
    ...(upgradedFromLegacy ? { upgradedFromLegacy: true as const } : {}),
  }
}

/**
 * Guest side: join a share from a scanned or pasted payload. Creates the
 * local Y.Doc with the same guid; applies the embedded snapshot for instant
 * content, then y-webrtc handles live sync. Registers the recipe in the
 * local index so it appears in the list.
 *
 * Rel L5 residual: a join that fails AFTER the room is up — the
 * content wait times out, or the synced content fails validation —
 * tears itself down (provider destroyed, doc wiped) instead of
 * leaving a live provider attached to an orphaned doc no index entry
 * points at. Only a FRESH join tears down: when this device already
 * held the share, the doc is the user's own (or an earlier join's)
 * and is never wiped from under it — the error just propagates.
 */
/**
 * Wait until the shared doc has content (title set) or timeout.
 * Without this, a fast join can register the recipe in the index before its
 * content arrives via sync — it would list but not open.
 */
async function waitForContent(doc: Y.Doc, timeoutMs: number): Promise<void> {
  const map = doc.getMap(RECIPE_MAP)
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (typeof map.get('title') === 'string') return
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error('Timed out waiting for the shared recipe to arrive.')
}

export async function joinShare(
  payload: SharePayload,
  opts: {
    contentTimeoutMs?: number
    /**
     * Store the provenance record reads/writes (H5). Defaults to the
     * app's secret store — the same store the H4 gates read. Tests
     * pass their injected store here.
     */
    kv?: KeyValueStore
  } = {},
): Promise<void> {
  // D4: two concurrent joins for one recipe share one attempt. The
  // dedup must sit here, above getOrCreateDoc — the first call's
  // snapshot apply makes the shared doc non-empty, so a second call
  // that runs past the fresh-GUID check would refuse a join that is
  // already in progress. (joinRoom's own dedup below is the second
  // layer, for callers that reach the room directly.)
  const inFlight = joiningShares.get(payload.recipeId)
  if (inFlight) return inFlight
  const joining = doJoinShare(payload, opts)
  joiningShares.set(payload.recipeId, joining)
  try {
    await joining
  } finally {
    if (joiningShares.get(payload.recipeId) === joining) {
      joiningShares.delete(payload.recipeId)
    }
  }
}

async function doJoinShare(
  payload: SharePayload,
  opts: {
    contentTimeoutMs?: number
    /**
     * Store the provenance record reads/writes (H5). Defaults to the
     * app's secret store — the same store the H4 gates read. Tests
     * pass their injected store here.
     */
    kv?: KeyValueStore
  } = {},
): Promise<void> {
  const repo = getRepo()
  const doc = await getOrCreateDoc(repo, payload.recipeId)
  // Fresh-GUID binding: a payload names the recipe id its content merges
  // into. If this device already has a NON-EMPTY doc under that id that
  // is not already this share's doc (no share record), refuse — merging
  // a stranger's snapshot/sync into an existing local recipe (e.g. one
  // the user authored, whose id a crafted payload can know from its
  // public record) is never what "join this share" should do.
  if (!getShare(payload.recipeId) && doc.getMap(RECIPE_MAP).size > 0) {
    throw new Error(
      'That share code points at a recipe you already have, outside this share. ' +
        'Nothing was changed. (If you meant to re-join, delete your local copy first, then join again.)',
    )
  }
  // Apply the embedded snapshot for instant content. y-webrtc then handles
  // live updates. Falls back to waiting for sync if no snapshot (old payloads).
  if (payload.snapshot) {
    // M8: refuse an oversized snapshot before applying it — a crafted
    // code must not make the app apply an unbounded Yjs update.
    if (estimatedDecodedBytes(payload.snapshot) > MAX_SNAPSHOT_BYTES) {
      throw new Error('That share code carries a snapshot that is too large.')
    }
    // Sec L3: validate the snapshot on a SCRATCH doc before it touches
    // the real doc or the room is joined — a crafted snapshot must
    // leave nothing behind: no provider, no share record, and no
    // content in the guest's store. (Parse-time callers already did
    // this on their own scratch doc; this covers programmatic callers
    // that skip parsing.)
    const scratch = new Y.Doc()
    try {
      Y.applyUpdate(scratch, base64ToU8(payload.snapshot))
      validateSharedDoc(scratch)
    } finally {
      scratch.destroy()
    }
    Y.applyUpdate(doc, base64ToU8(payload.snapshot))
  }
  // Fresh join (no share record yet): a failure from here on tears the
  // join down completely — see the header comment. A re-join of an
  // existing share keeps today's behavior (error propagates, nothing
  // is torn down).
  const hadShare = getShare(payload.recipeId) !== undefined
  try {
    await joinRoom(payload.room, doc, payload.signaling, payload.secret)
    if (!payload.snapshot) {
      await waitForContent(doc, opts.contentTimeoutMs ?? 20000)
    }
    // Content validation (S9): the snapshot / synced content is
    // unauthenticated bytes. Validate shape + caps before registering — a
    // failure leaves the recipe unlisted and saves no share record. (When
    // the payload came through parseSharePayload its snapshot was already
    // validated on a scratch doc; this covers the no-snapshot path and
    // programmatic callers that skip parsing.) The VALIDATED doc title is
    // registered — not payload.title, which used to be trusted verbatim.
    const title = validateSharedDoc(doc)
    await registerSharedRecipe(repo, payload.recipeId, title)
    saveShare({
      recipeId: payload.recipeId,
      room: payload.room,
      signaling: payload.signaling,
      role: 'guest',
      ...(payload.secret ? { secret: payload.secret } : {}),
    })
    // H5 + L8: record provenance now, so the H4 gate refuses to
    // publish or QR-share this copy onward. A v2 payload's ownerDid
    // is unauthenticated payload data — recorded as 'claimed',
    // never verified. A v1 payload names nobody — recorded as
    // 'unknown' and gated the same way (the Join UI warns first);
    // it no longer joins ungated. The write is inside the try: a
    // corrupt provenance store fails the join closed (teardown
    // above) rather than landing an ungated copy.
    recordReceivedProvenance(
      payload.recipeId,
      payload.ownerDid !== undefined
        ? {
            ownerDid: payload.ownerDid,
            ownerClaim: 'claimed' as const,
            ownerName: '',
            recipeId: payload.recipeId,
            receivedAt: new Date().toISOString(),
          }
        : {
            ownerDid: '',
            ownerClaim: 'unknown' as const,
            ownerName: '',
            recipeId: payload.recipeId,
            receivedAt: new Date().toISOString(),
          },
      opts.kv ?? secretKv,
    )
  } catch (e) {
    if (!hadShare) {
      // Provider teardown never throws (leaveShare); the doc wipe is
      // best-effort — if IndexedDB refuses, the provider is still
      // dead and the doc is unreachable (no index entry, no record),
      // so the failure is a disk leak, logged, not a live sync.
      leaveShare(payload.recipeId)
      try {
        await dropDoc(repo, payload.recipeId)
      } catch (wipeError) {
        console.warn(
          'timed-out join: provider torn down but the orphaned doc could not be wiped',
          wipeError,
        )
      }
    }
    throw e
  }
}

/**
 * Rejoin every saved share on app launch. Peers rediscover each other through
 * signaling and Yjs sync converges — this is also the partition-healing path.
 */
export async function rejoinShares(): Promise<void> {
  const repo = getRepo()
  // Orphan cleanup (H1/H7): a share record whose recipe is no longer in
  // the index is a leftover of a delete that predates leaveShare (or of
  // a delete path that bypassed it). Rejoining it would resurrect the doc
  // and keep the room syncing, unlisted, forever — so tear the share
  // down (leaveShare) instead of joining. Records are only written after
  // the recipe is
  // registered in the index (joinShare) or created there (shareRecipe),
  // so a missing entry is never a live share. If the index itself cannot
  // be read, rejoin everything (today's behavior) rather than dropping
  // shares on a transient failure.
  let indexed: Set<string> | null = null
  try {
    const snap = await (await getOrCreateIndex(repo)).doc()
    indexed = new Set(Object.keys(snap?.recipes ?? {}))
  } catch (e) {
    console.warn('rejoin shares: index unreadable, rejoining all', e)
  }
  for (const s of loadShares()) {
    if (indexed !== null && !indexed.has(s.recipeId)) {
      // Full teardown, not just a record delete: a provider for this
      // room may already be live in this session (e.g. the share was
      // joined, then the recipe deleted without leaving). Leaving it
      // would keep the room syncing with a doc that no longer exists.
      leaveShare(s.recipeId)
      continue
    }
    try {
      const doc = await getOrCreateDoc(repo, s.recipeId)
      await joinRoom(s.room, doc, s.signaling, s.secret)
    } catch (e) {
      console.warn('rejoin share failed', s.recipeId, e)
    }
  }
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Max decoded snapshot bytes accepted in a share payload (M8): a
 * snapshot is unauthenticated bytes from a QR code or pasted string,
 * and a share doc holds at most 20 photos — 32 MiB bounds the Yjs
 * update a crafted code can make the app apply, while leaving ample
 * headroom for real photo-carrying recipes.
 */
export const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024

/** Approximate decoded byte length of a base64 string (no decode). */
function estimatedDecodedBytes(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.floor((b64.length * 3) / 4) - padding
}

/** Parse and validate a pasted/scanned share payload. Throws on invalid. */
export function parseSharePayload(text: string): SharePayload {
  let obj: unknown
  try {
    obj = JSON.parse(text.trim())
  } catch {
    throw new Error('That code did not parse as a share invitation.')
  }
  const o = obj as Partial<SharePayload> | null
  if (
    typeof obj !== 'object' ||
    obj === null ||
    (o?.v !== 1 && o?.v !== 2) ||
    typeof o.room !== 'string' ||
    !o.room ||
    typeof o.signaling !== 'string' ||
    !o.signaling ||
    typeof o.recipeId !== 'string' ||
    !o.recipeId ||
    typeof o.title !== 'string'
  ) {
    throw new Error('That code is not a valid Longtable share invitation.')
  }
  // L8: the signaling URL is peer-supplied (QR/paste) — validate it
  // before any connection: wss anywhere, ws loopback only. A
  // plaintext ws:// remote signaling server would see (and could
  // tamper with) the pairing handshake.
  try {
    assertSafeWsUrl(o.signaling as string, 'Signaling URL')
  } catch {
    throw new Error(
      'That share code points at an unsafe signaling server (plain ws:// ' +
        'to a non-local host), so it was not joined.',
    )
  }
  // H5: v2 carries the owner's DID (non-empty string, required — a
  // v2 payload without one is forged or corrupted); v1 carries none
  // (a v1 payload WITH one is a shape no build mints — same verdict).
  if (o.v === 2) {
    if (typeof o.ownerDid !== 'string' || !o.ownerDid) {
      throw new Error('That code is not a valid Longtable share invitation.')
    }
  } else if (o.ownerDid !== undefined) {
    throw new Error('That code is not a valid Longtable share invitation.')
  }
  // Sec L3: the envelope is schema-checked too — an unknown top-level
  // key is a forged or corrupted code, not a newer payload (the only
  // keys this build mints are the SharePayload fields). Unknown keys
  // are refused rather than silently ignored.
  const knownKeys = new Set([
    'v',
    'room',
    'signaling',
    'recipeId',
    'title',
    'snapshot',
    'secret',
    'upgradedFromLegacy',
    'ownerDid',
  ])
  for (const key of Object.keys(o)) {
    if (!knownKeys.has(key)) {
      throw new Error('That code is not a valid Longtable share invitation.')
    }
  }
  // The room is a pure function of the recipe id (roomForRecipe). A
  // payload whose room disagrees is forged or corrupted — accepting it
  // would join an attacker-chosen room under this recipe's id.
  if (o.room !== roomForRecipe(o.recipeId as string)) {
    throw new Error('That code is not a valid Longtable share invitation.')
  }
  // Snapshot, when present, must be well-formed base64 carrying a real
  // Yjs update (applied to a scratch doc here — the target doc is only
  // touched by joinShare after this validation passes).
  if (o.snapshot !== undefined) {
    if (
      typeof o.snapshot !== 'string' ||
      !o.snapshot ||
      o.snapshot.length % 4 !== 0 ||
      !BASE64_RE.test(o.snapshot)
    ) {
      throw new Error('That code is not a valid Longtable share invitation.')
    }
    // M8: size cap before decoding/applying — see MAX_SNAPSHOT_BYTES.
    if (estimatedDecodedBytes(o.snapshot) > MAX_SNAPSHOT_BYTES) {
      throw new Error('That code is not a valid Longtable share invitation.')
    }
    const scratch = new Y.Doc()
    try {
      Y.applyUpdate(scratch, base64ToU8(o.snapshot))
      // Content validation (S9): the snapshot is unauthenticated bytes —
      // reject unbounded/malformed recipe content here, on the scratch
      // doc, before joinShare ever touches the real doc (and its
      // IndexedDB persistence).
      validateSharedDoc(scratch)
    } catch {
      throw new Error('That code is not a valid Longtable share invitation.')
    } finally {
      scratch.destroy()
    }
  }
  if (
    o.secret !== undefined &&
    (typeof o.secret !== 'string' || !o.secret)
  ) {
    throw new Error('That code is not a valid Longtable share invitation.')
  }
  // M8: a room secret must be well-formed strict base64. The 32-byte
  // length rule is enforced at the friend-invite boundary
  // (validatePairSecret), where the secret derives channel passwords;
  // share payloads validate format only — the existing fixtures pin
  // short test secrets as valid, and a short room secret is still a
  // secret the guest must hold. Real shares mint 32-byte secrets
  // (newShareSecret); a malformed or non-base64 secret is a forged or
  // corrupted code, not a legacy share (legacy shares carry no secret
  // at all).
  if (o.secret !== undefined) {
    if (
      typeof o.secret !== 'string' ||
      !o.secret ||
      o.secret.length % 4 !== 0 ||
      !BASE64_RE.test(o.secret)
    ) {
      throw new Error('That code is not a valid Longtable share invitation.')
    }
    try {
      base64ToU8(o.secret)
    } catch {
      throw new Error('That code is not a valid Longtable share invitation.')
    }
  }
  return obj as SharePayload
}
