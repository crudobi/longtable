/**
 * Encrypted backup + restore — Wave 3 C3 (the standing data-loss Critical).
 *
 * One file holds everything a phone loss would otherwise destroy:
 * the identity key (so the DID survives), the display name, friends +
 * pair secrets, the key vault, P2P share records, the received-shares
 * mapping, every recipe (with original ids and timestamps), and every
 * friend-channel shelf document (so shares a friend sent me survive
 * even while they are offline). Since the 2026-11-28 fix wave it also
 * carries the publications registry (so a restored public recipe still
 * refuses a signed-out delete/unpublish), the secondary security state
 * (used invites, pending revocations, device pins, received-recipe
 * provenance), and a manifest (recipe count + index checksum) that
 * restore verifies.
 *
 * Design decisions (each made here, documented here — see docs/backup.md
 * for the full write-up):
 *
 * - Encryption: libsodium secretbox (XSalsa20-Poly1305) over a JSON
 *   plaintext, keyed by Argon2id. The brief's "libsodium pwhash" needs
 *   a correction: the pinned `libsodium-wrappers@0.8.4` STANDARD build
 *   ships NO `crypto_pwhash` at all (verified at runtime: every
 *   `crypto_pwhash*` member is `undefined`, as are scrypt and
 *   HMAC-SHA256 — the standard build omits them; friends.ts already
 *   notes the sha256 omission). So this module adds the SUMO build
 *   (`libsodium-wrappers-sumo@0.8.4`, same libsodium, full function
 *   set) as a dependency, imported DYNAMICALLY so the main bundle —
 *   and the rest of the app, which stays on the standard build — is
 *   untouched. Only the backup code paths ever load sumo.
 * - KDF: Argon2id, libsodium MODERATE preset — opsLimit 3, memLimit
 *   256 MiB, 16-byte random salt, 32-byte key. Measured on the build
 *   machine: ~430 ms (INTERACTIVE ~80 ms, SENSITIVE ~2.2 s). MODERATE
 *   is the right weight for a one-shot user action guarding an identity
 *   key. The ops/mem limits are stored in the file, so a future version
 *   can raise them; restore enforces bounds (ops 1–4, mem 8 MiB–
 *   512 MiB) BEFORE deriving, so a crafted file cannot force a
 *   1 GiB / ops-10 derivation on a phone. The cap is what the app
 *   writes plus modest headroom, not the old 10 / 1 GiB bound.
 * - Passphrase: entered by the user at create and at restore, kept only
 *   in the panel's component state for the duration of the operation,
 *   never written to storage, never logged. Minimum 12 characters at
 *   create, and a bundled common-password list is refused. There is no
 *   recovery: a forgotten passphrase means the backup cannot be opened,
 *   and the UI says so in plain words.
 * - Fail-closed restore: decrypt (secretbox MAC) → full structural
 *   validation (identity DID re-derived from the secret key, seed→
 *   pubkey consistency checked, recipe contents re-validated, shelf
 *   updates trial-applied to scratch docs, share rooms re-derived,
 *   manifest count + checksum verified, array counts capped) → ONLY
 *   then wipe local state and write. A wrong passphrase and a corrupt
 *   file are indistinguishable by construction (both fail the MAC) and
 *   get the same message; nothing is ever partially imported.
 *   Validation happens before ANY write, so a backup that fails
 *   validation leaves local state untouched.
 * - Rollback: the wipe + write phases are wrapped, and a snapshot of
 *   the pre-restore state (every key-value store restore writes, plus
 *   the full Yjs state of the index, every current recipe, and every
 *   shelf doc) is taken BEFORE the wipe. Any throw in the wipe/write
 *   phases — including the final flush — triggers a best-effort
 *   rollback that puts the snapshot back; the throw then reports
 *   whether the rollback succeeded. The DID-mismatch check happens
 *   before the identity write (restoreIdentitySecret takes the
 *   expected DID and throws before storing), so a mismatch can no
 *   longer strand a half-written identity.
 * - Replace, not merge: restore REPLACES local state (after the UI's
 *   explicit confirmation). Merging would duplicate recipes and could
 *   keep a stale identity key alongside the restored one — two DIDs on
 *   one device is exactly the conflict a backup must not create. The
 *   app reloads after a restore so the restored identity and channels
 *   take effect.
 * - Shares: share records restore verbatim (same room, same secret, same
 *   role), and the vault keys + shelf docs they depend on restore with
 *   them — so a friends-only recipe keeps working with no re-pairing.
 *   A share record whose recipe is missing from the backup is an orphan
 *   (the delete flow removes the record with the recipe, so this should
 *   not happen); it is dropped at restore and counted in the report,
 *   never silently kept. Same for received-mapping entries whose local
 *   recipe is gone — the mapping is only an upsert cache, and a dropped
 *   entry is rebuilt the next time that share is imported. Same for
 *   publications whose recipe is missing.
 * - Backwards compatibility: the new payload fields (publications,
 *   usedInvites, pendingRevocations, devicePins, provenance, manifest)
 *   are all OPTIONAL on read. A v0.3.0-format backup without them
 *   restores exactly as before; a field that is absent leaves the
 *   corresponding local store untouched (the old device's registry
 *   entries for recipes restored under the same ids stay valid),
 *   while a field that is present replaces that store wholesale.
 *
 * M9 (2026-12-31 review) — restore is a FULL replace, including
 * the stores outside the payload: hub configuration and the
 * AppView URL are IN the backup (hub TURN credentials ride inside
 * the encrypted file, exactly as they ride in a hub invite link;
 * restoring another device's hubs is the device-migration case a
 * backup exists for) and replace the local registry wholesale.
 * The ATProto publishing session and the local API settings are
 * deliberately NOT in the backup (a login is re-created by signing
 * in; an API token must not silently re-enable on a new device) —
 * so restore CLEARS both instead of leaving the previous identity's
 * session/token live beside the restored identity (the mixed-
 * identity state M9 found). An old backup without the hub/AppView
 * fields clears them to defaults for the same reason. The
 * pre-restore snapshot covers all four keys, and rollback flushes
 * the secret store before reporting, so a kill after a "clean
 * rollback" cannot leave the half-restored identity durable.
 *
 * NOT in the backup (deliberate, documented in docs/backup.md):
 * the ATProto publishing session, public PDS records (they live on
 * the PDS, not on the device), the local API settings (incl. its
 * token), and the stable Yjs client id (device-local, regenerable).
 */
import * as Y from 'yjs'
import sodium from 'libsodium-wrappers'
import {
  cryptoReady,
  didFromPublicKey,
  restoreIdentitySecret,
  IDENTITY_SECRET_KEY,
  type Identity,
  type KeyValueStore,
} from '../identity/identity'
import { base64ToU8, u8ToBase64, utf8ToU8, u8ToUtf8 } from '../identity/codec'
import { FRIENDS_KEY, listFriends, loadUsedInvites, removeFriend, saveFriendsList, saveUsedInvites, shelfGuidFor, disconnectAllFriendChannels, USED_INVITES_KEY, type FriendRecord } from '../friends/friends'
import { NAME_KEY, PENDING_REVOCATIONS_KEY, RECEIVED_KEY, getDisplayName, loadPendingRevocations, loadReceivedMap, savePendingRevocations, saveReceivedMap, setDisplayName, type PendingRevocation } from '../friends/service'
import { VAULT_KEY, loadVault, saveVault, type KeyVault } from '../friends/shelf'
import { SHARES_KEY, destroyAllShareProviders, listShares, roomForRecipe, saveShares, type ShareRecord } from '../p2p/share'
import { DEVICE_PINS_KEY, loadDevicePins, saveDevicePins, type DevicePins } from '../public/binding'
import { PUBLICATIONS_KEY, loadPublications, savePublications } from '../public/publish'
import {
  APPVIEW_URL_KEY,
  clearSession,
  SESSION_KEY,
  type Publication,
} from '../public/atproto'
import {
  getActiveHub,
  HUBS_KEY,
  listHubs,
  type HubConfig,
  type HubRegistry,
} from '../hubs/hubs'
import { isSafeEndpointUrl } from '../hubs/endpointUrls'
import { LOCAL_API_SETTINGS_KEY } from '../localapi/settings'
import { flushSecrets } from '../secrets/secretStore'
import { PROVENANCE_KEY, loadProvenance, saveProvenance, type ReceivedProvenance } from '../friends/provenance'
import {
  clearCorruptStore,
  corruptStoreLabel,
  fnv1a64Hex,
  isStoreCorrupt,
} from '../store/corrupt'
import {
  deleteRecipe,
  getOrCreateIndex,
  getRecipe,
  listRecipes,
  restoreRecipe,
  sanitizeRecipeInput,
} from '../store/recipes'
import { INDEX_GUID, getOrCreateDoc, type YjsStore } from '../store/repo'
import type { Recipe, RecipeInput } from '../types'
import { isCommonPassword } from './commonPasswords'
import { localDateStamp } from './lastBackup'

export const BACKUP_FORMAT = 'longtable-backup' as const
export const BACKUP_VERSION = 1 as const
export const BACKUP_KDF = 'argon2id' as const
/** Minimum passphrase length enforced when CREATING a backup. */
export const BACKUP_MIN_PASSPHRASE = 12
/** KDF bounds enforced on restore before any derivation (DoS guard).
 *  Capped at what the app writes (MODERATE: ops 3, 256 MiB) plus
 *  modest headroom — a crafted file demanding more is refused. */
export const BACKUP_KDF_OPS_MIN = 1
export const BACKUP_KDF_OPS_MAX = 4
export const BACKUP_KDF_MEM_MIN = 8 * 1024 * 1024
export const BACKUP_KDF_MEM_MAX = 512 * 1024 * 1024
/** Size caps (sec L-NEW-2): a crafted backup file is bounded before
 *  any decode / derive / parse of attacker-controlled bytes. */
export const BACKUP_MAX_FILE_BYTES = 50 * 1024 * 1024
export const BACKUP_MAX_CIPHERTEXT_BYTES = 50 * 1024 * 1024
export const BACKUP_MAX_PLAINTEXT_BYTES = 50 * 1024 * 1024
/** Per-array count caps, checked in validation before any per-entry
 *  work — a multi-hundred-thousand-entry array must fail fast. */
export const BACKUP_MAX_RECIPES = 10_000
export const BACKUP_MAX_FRIENDS = 1_000
export const BACKUP_MAX_SHARES = 10_000
export const BACKUP_MAX_SHELVES = 1_000
export const BACKUP_MAX_VAULT_ENTRIES = 10_000
export const BACKUP_MAX_RECEIVED_ENTRIES = 10_000
export const BACKUP_MAX_PUBLICATIONS = 10_000
export const BACKUP_MAX_USED_INVITES = 10_000
export const BACKUP_MAX_PENDING_REVOCATIONS = 1_000
export const BACKUP_MAX_DEVICE_PIN_ACCOUNTS = 1_000
export const BACKUP_MAX_PROVENANCE_ENTRIES = 10_000
export const BACKUP_MAX_HUBS = 50

export class BackupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BackupError'
  }
}

/** The encrypted file, as stored (JSON). The ciphertext is the whole story. */
export interface BackupFileV1 {
  format: typeof BACKUP_FORMAT
  version: typeof BACKUP_VERSION
  kdf: typeof BACKUP_KDF
  opsLimit: number
  memLimit: number
  /** Base64 16-byte Argon2id salt. */
  salt: string
  /** Base64 24-byte secretbox nonce. */
  nonce: string
  /** Base64 secretbox ciphertext of the plaintext JSON. */
  ciphertext: string
}

/** One recipe as stored inside the backup (id + full content). */
export interface BackupRecipe extends Recipe {
  id: string
}

/** One friend-channel shelf document, as a Yjs state update. */
export interface BackupShelf {
  friendDid: string
  guid: string
  /** Base64 Yjs state update for the whole shelf doc. */
  update: string
}

/** One used single-use invite, as recorded by the pairing flow. */
export interface BackupUsedInvite {
  pairId: string
  room: string
  peerDid: string
  usedAt: string
}

/** Manifest: the recipe count + index checksum, verified on restore. */
export interface BackupManifest {
  recipeCount: number
  /** FNV-1a-64 hex over the sorted recipe ids, one per line. */
  recipeIndexChecksum: string
}

/**
 * The decrypted backup payload. The fields added in the 2026-11-28
 * fix wave (publications, usedInvites, pendingRevocations,
 * devicePins, provenance, manifest) are all OPTIONAL: a v0.3.0-format
 * backup has none of them, and restore must not fail on their
 * absence — an absent field leaves the local store untouched.
 */
export interface BackupPlaintextV1 {
  format: typeof BACKUP_FORMAT
  version: typeof BACKUP_VERSION
  exportedAt: string
  displayName: string
  identity: { did: string; secretKey: string }
  friends: FriendRecord[]
  vault: KeyVault
  shares: ShareRecord[]
  received: Record<string, { localId: string; updatedAt: string }>
  recipes: BackupRecipe[]
  shelves: BackupShelf[]
  /** Local publications registry (recipe id → PDS record). */
  publications?: Record<string, Publication>
  /** Single-use invites already consumed (replay protection). */
  usedInvites?: BackupUsedInvite[]
  /** Interrupted unfriend revocations, to resume after restore. */
  pendingRevocations?: PendingRevocation[]
  /** TOFU device pins (account DID → device DID → first-seen time). */
  devicePins?: DevicePins
  /** Received-recipe provenance (local id → owner). */
  provenance?: Record<string, ReceivedProvenance>
  /** Recipe count + index checksum, verified on restore. */
  manifest?: BackupManifest
  /**
   * Hub registry (M9): replaces the local registry wholesale on
   * restore. Absent in old backups — restore then clears hubs to
   * the seeded default rather than keeping the previous identity's.
   */
  hubs?: HubRegistry
  /**
   * Saved AppView URL override (M9), or null when none was saved.
   * Absent in old backups — restore clears the override.
   */
  appviewUrl?: string | null
}

export interface RestoreReport {
  did: string
  exportedAt: string
  recipes: number
  friends: number
  shares: number
  vaultEntries: number
  shelves: number
  publications: number
  usedInvites: number
  pendingRevocations: number
  devicePins: number
  provenance: number
  /** Orphan share records dropped (recipe missing from the backup). */
  droppedShares: number
  /** Received-mapping entries dropped (local recipe missing). */
  droppedReceived: number
  /** Publication entries dropped (recipe missing from the backup). */
  droppedPublications: number
  /** Hubs restored from the backup (0 = cleared to the default). */
  hubs: number
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

function isDid(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('did:key:z')
}

/** Decode base64, throwing BackupError (never a raw atob error) on bad input. */
function b64(v: unknown, what: string): Uint8Array {
  if (typeof v !== 'string' || !v) throw new BackupError(`Backup is damaged: ${what} is missing.`)
  try {
    return base64ToU8(v)
  } catch {
    throw new BackupError(`Backup is damaged: ${what} is not valid base64.`)
  }
}

/** Checksum over the recipe ids in a backup: sorted, one per line. */
export function recipeIndexChecksum(recipeIds: string[]): string {
  return fnv1a64Hex([...recipeIds].sort().join('\n'))
}

/** The sumo build, loaded on demand (see module header). */
async function loadSumo() {
  const mod = await import('libsodium-wrappers-sumo')
  const sumo = mod.default
  await sumo.ready
  return sumo
}

function assertPassphrase(passphrase: unknown): asserts passphrase is string {
  if (typeof passphrase !== 'string' || passphrase.length < BACKUP_MIN_PASSPHRASE) {
    throw new BackupError(
      `Choose a passphrase of at least ${BACKUP_MIN_PASSPHRASE} characters — ` +
        'it is the only thing protecting this backup, and there is no way to recover it.',
    )
  }
  if (isCommonPassword(passphrase)) {
    throw new BackupError(
      'That passphrase is one of the most commonly used passwords — pick a less ' +
        'guessable one. A phrase of several random words works well.',
    )
  }
}

/**
 * Encrypt a validated plaintext payload into a backup file (JSON text).
 * The passphrase is used only to derive the key; it is never stored.
 */
export async function createEncryptedBackup(
  plain: BackupPlaintextV1,
  passphrase: string,
): Promise<string> {
  assertPassphrase(passphrase)
  const sumo = await loadSumo()
  await cryptoReady()
  const salt = sodium.randombytes_buf(sumo.crypto_pwhash_SALTBYTES)
  const key = sumo.crypto_pwhash(
    sodium.crypto_secretbox_KEYBYTES,
    sodium.from_string(passphrase),
    salt,
    sumo.crypto_pwhash_OPSLIMIT_MODERATE,
    sumo.crypto_pwhash_MEMLIMIT_MODERATE,
    sumo.crypto_pwhash_ALG_ARGON2ID13,
  )
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES)
  const ct = sodium.crypto_secretbox_easy(utf8ToU8(JSON.stringify(plain)), nonce, key)
  const file: BackupFileV1 = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    kdf: BACKUP_KDF,
    opsLimit: sumo.crypto_pwhash_OPSLIMIT_MODERATE,
    memLimit: sumo.crypto_pwhash_MEMLIMIT_MODERATE,
    salt: u8ToBase64(salt),
    nonce: u8ToBase64(nonce),
    ciphertext: u8ToBase64(ct),
  }
  return JSON.stringify(file, null, 2) + '\n'
}

/** Parse the outer backup file (no decryption). Throws BackupError. */
function parseBackupFile(text: string): BackupFileV1 {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new BackupError('That file is not a Longtable backup — it is not valid JSON.')
  }
  if (!isRecord(parsed)) {
    throw new BackupError('That file is not a Longtable backup (expected a JSON object).')
  }
  if (
    parsed.format === BACKUP_FORMAT &&
    typeof parsed.version === 'number' &&
    parsed.version > BACKUP_VERSION
  ) {
    // L6: a newer format version means a newer app made this file —
    // say so, instead of the generic "not a backup" rejection.
    throw new BackupError(
      `That backup was made by a newer version of Longtable ` +
        `(v${parsed.version}) — update the app to open it.`,
    )
  }
  if (parsed.format !== BACKUP_FORMAT || parsed.version !== BACKUP_VERSION) {
    throw new BackupError(
      `That file is not a ${BACKUP_FORMAT} v${BACKUP_VERSION} backup ` +
        `(found format ${String(parsed.format)} v${String(parsed.version)}).`,
    )
  }
  if (parsed.kdf !== BACKUP_KDF) {
    throw new BackupError(
      `That backup uses key derivation "${String(parsed.kdf)}", which this app cannot open.`,
    )
  }
  const opsLimit = parsed.opsLimit
  const memLimit = parsed.memLimit
  if (
    typeof opsLimit !== 'number' ||
    !Number.isInteger(opsLimit) ||
    opsLimit < BACKUP_KDF_OPS_MIN ||
    opsLimit > BACKUP_KDF_OPS_MAX ||
    typeof memLimit !== 'number' ||
    !Number.isInteger(memLimit) ||
    memLimit < BACKUP_KDF_MEM_MIN ||
    memLimit > BACKUP_KDF_MEM_MAX
  ) {
    throw new BackupError('That backup file is damaged: its key-derivation settings are out of range.')
  }
  return parsed as unknown as BackupFileV1
}

/**
 * Decrypt a backup file. A wrong passphrase and a corrupt file both fail
 * the secretbox MAC and get the SAME message — they are indistinguishable
 * by construction, and no partial plaintext ever exists to import.
 * Does NOT fully validate the payload; restoreBackup does that before
 * writing anything.
 */
export async function decryptBackupFile(
  fileText: string,
  passphrase: string,
): Promise<BackupPlaintextV1> {
  if (typeof passphrase !== 'string') {
    throw new BackupError(
      'The passphrase was wrong, or the backup file is damaged. ' +
        'Nothing was changed — check the passphrase and try again.',
    )
  }
  // Size cap first: no decode / derive / parse of unbounded input.
  if (fileText.length > BACKUP_MAX_FILE_BYTES) {
    throw new BackupError(
      `That backup file is too large (${(fileText.length / 1048576).toFixed(1)} MB; ` +
        `at most ${BACKUP_MAX_FILE_BYTES / 1048576} MB). Nothing was changed.`,
    )
  }
  const file = parseBackupFile(fileText)
  const sumo = await loadSumo()
  await cryptoReady()
  const salt = b64(file.salt, 'salt')
  const nonce = b64(file.nonce, 'nonce')
  const ct = b64(file.ciphertext, 'ciphertext')
  if (salt.length !== sumo.crypto_pwhash_SALTBYTES) {
    throw new BackupError('That backup file is damaged: its salt has the wrong length.')
  }
  if (nonce.length !== sodium.crypto_secretbox_NONCEBYTES) {
    throw new BackupError('That backup file is damaged: its nonce has the wrong length.')
  }
  if (ct.length > BACKUP_MAX_CIPHERTEXT_BYTES) {
    throw new BackupError('That backup file is damaged: its ciphertext is too large.')
  }
  const key = sumo.crypto_pwhash(
    sodium.crypto_secretbox_KEYBYTES,
    sodium.from_string(passphrase),
    salt,
    file.opsLimit,
    file.memLimit,
    sumo.crypto_pwhash_ALG_ARGON2ID13,
  )
  let plainBytes: Uint8Array
  try {
    plainBytes = sodium.crypto_secretbox_open_easy(ct, nonce, key)
  } catch {
    throw new BackupError(
      'The passphrase was wrong, or the backup file is damaged. ' +
        'Nothing was changed — check the passphrase and try again.',
    )
  }
  if (plainBytes.length > BACKUP_MAX_PLAINTEXT_BYTES) {
    throw new BackupError('That backup file is damaged: its contents are too large.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(u8ToUtf8(plainBytes))
  } catch {
    throw new BackupError('That backup file is damaged: its contents do not parse.')
  }
  if (!isRecord(parsed) || parsed.format !== BACKUP_FORMAT || parsed.version !== BACKUP_VERSION) {
    throw new BackupError('That backup file is damaged: its contents are not a Longtable backup.')
  }
  return parsed as unknown as BackupPlaintextV1
}

// ---------------------------------------------------------------------------
// Validation (runs entirely before restore writes anything)
// ---------------------------------------------------------------------------

const HEX64 = /^[0-9a-f]{64}$/

/** A publication entry is valid only when every field is present text. */
function isPublicationEntry(v: unknown): v is Publication {
  if (!isRecord(v)) return false
  return (
    typeof v.did === 'string' &&
    typeof v.uri === 'string' &&
    typeof v.rkey === 'string' &&
    typeof v.cid === 'string' &&
    typeof v.pdsUrl === 'string' &&
    typeof v.updatedAt === 'string'
  )
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}

/**
 * Fully validate a decrypted payload: shape, cross-references, the
 * identity DID re-derived from the secret key (including the pubkey
 * derived from the seed, so a crafted `seed || attackerPubkey` cannot
 * pass), recipe contents through the store's own sanitizer, every
 * shelf update trial-applied to a scratch doc, the manifest count +
 * checksum, and the per-array count caps. Throws BackupError on the
 * first problem. Pure w.r.t. local state: reads nothing, writes
 * nothing.
 */
export async function validateBackupPlaintext(plain: unknown): Promise<BackupPlaintextV1> {
  await cryptoReady()
  if (!isRecord(plain)) throw new BackupError('That backup file is damaged: its contents are not an object.')
  if (typeof plain.exportedAt !== 'string' || !plain.exportedAt) {
    throw new BackupError('That backup file is damaged: it has no export date.')
  }
  if (typeof plain.displayName !== 'string') {
    throw new BackupError('That backup file is damaged: the display name is not text.')
  }
  // Identity: the DID must be exactly the one the secret key derives —
  // an Ed25519 secret key is seed(32) || publicKey(32). The pubkey half
  // alone is not enough: derive the pubkey from the seed and require
  // it to equal the stored half, so a crafted backup carrying
  // `seed || attackerPubkey` (DID matching the attacker half, seed
  // deriving a different key) is refused here, before any write.
  if (!isRecord(plain.identity) || !isDid(plain.identity.did)) {
    throw new BackupError('That backup file is damaged: the identity has no valid DID.')
  }
  const secretBytes = b64(plain.identity.secretKey, 'identity secret key')
  if (secretBytes.length !== 64) {
    throw new BackupError('That backup file is damaged: the identity key has the wrong length.')
  }
  const seed = secretBytes.slice(0, sodium.crypto_sign_SEEDBYTES)
  const derived = sodium.crypto_sign_seed_keypair(seed)
  if (u8ToBase64(derived.publicKey) !== u8ToBase64(secretBytes.slice(32))) {
    throw new BackupError(
      'That backup file is damaged: the identity key does not match its DID. Nothing was changed.',
    )
  }
  if (didFromPublicKey(secretBytes.slice(32)) !== plain.identity.did) {
    throw new BackupError(
      'That backup file is damaged: the identity key does not match its DID. Nothing was changed.',
    )
  }
  if (!Array.isArray(plain.friends)) {
    throw new BackupError('That backup file is damaged: the friends list is missing.')
  }
  if (plain.friends.length > BACKUP_MAX_FRIENDS) {
    throw new BackupError(`That backup file is damaged: it lists too many friends (${plain.friends.length}).`)
  }
  const friends: FriendRecord[] = plain.friends.map((raw, i) => {
    const where = `friend ${i + 1}`
    if (!isRecord(raw) || !isDid(raw.did)) {
      throw new BackupError(`That backup file is damaged: ${where} has no valid DID.`)
    }
    if (typeof raw.name !== 'string') {
      throw new BackupError(`That backup file is damaged: ${where} has no name.`)
    }
    const pairSecret = b64(raw.pairSecret, `${where} pair secret`)
    if (pairSecret.length !== 32) {
      throw new BackupError(`That backup file is damaged: ${where} pair secret has the wrong length.`)
    }
    if (typeof raw.pairId !== 'string' || !HEX64.test(raw.pairId)) {
      throw new BackupError(`That backup file is damaged: ${where} pair id is malformed.`)
    }
    if (typeof raw.signaling !== 'string' || !raw.signaling) {
      throw new BackupError(`That backup file is damaged: ${where} has no signaling server.`)
    }
    if (typeof raw.addedAt !== 'string' || !raw.addedAt) {
      throw new BackupError(`That backup file is damaged: ${where} has no added date.`)
    }
    if (raw.channelTag !== undefined && typeof raw.channelTag !== 'string') {
      throw new BackupError(`That backup file is damaged: ${where} channel tag is malformed.`)
    }
    return raw as unknown as FriendRecord
  })
  const friendByDid = new Map(friends.map((f) => [f.did, f]))
  if (!isRecord(plain.vault)) {
    throw new BackupError('That backup file is damaged: the key vault is missing.')
  }
  if (Object.keys(plain.vault).length > BACKUP_MAX_VAULT_ENTRIES) {
    throw new BackupError('That backup file is damaged: its key vault has too many entries.')
  }
  for (const [recipeId, rec] of Object.entries(plain.vault)) {
    if (!isRecord(rec)) {
      throw new BackupError('That backup file is damaged: a key-vault entry is not an object.')
    }
    if (typeof rec.keyId !== 'string' || !rec.keyId) {
      throw new BackupError(`That backup file is damaged: the vault key for ${recipeId} has no key id.`)
    }
    const keyBytes = b64(rec.key, `vault key for ${recipeId}`)
    if (keyBytes.length !== 32) {
      throw new BackupError(`That backup file is damaged: the vault key for ${recipeId} has the wrong length.`)
    }
    if (typeof rec.version !== 'number' || !Number.isInteger(rec.version) || rec.version < 1) {
      throw new BackupError(`That backup file is damaged: the vault key for ${recipeId} has a bad version.`)
    }
    if (!isStringArray(rec.friends) || !rec.friends.every(isDid)) {
      throw new BackupError(`That backup file is damaged: the vault key for ${recipeId} lists a bad friend.`)
    }
  }
  if (!Array.isArray(plain.shares)) {
    throw new BackupError('That backup file is damaged: the shares list is missing.')
  }
  if (plain.shares.length > BACKUP_MAX_SHARES) {
    throw new BackupError(`That backup file is damaged: it lists too many shares (${plain.shares.length}).`)
  }
  const shares: ShareRecord[] = plain.shares.map((raw, i) => {
    const where = `share ${i + 1}`
    if (!isRecord(raw) || typeof raw.recipeId !== 'string' || !raw.recipeId) {
      throw new BackupError(`That backup file is damaged: ${where} has no recipe id.`)
    }
    if (typeof raw.room !== 'string' || raw.room !== roomForRecipe(raw.recipeId)) {
      throw new BackupError(`That backup file is damaged: ${where} has a room that does not match its recipe.`)
    }
    if (typeof raw.signaling !== 'string' || !raw.signaling) {
      throw new BackupError(`That backup file is damaged: ${where} has no signaling server.`)
    }
    if (raw.role !== 'host' && raw.role !== 'guest') {
      throw new BackupError(`That backup file is damaged: ${where} has an unknown role.`)
    }
    if (raw.secret !== undefined) {
      const secret = b64(raw.secret, `${where} room secret`)
      if (secret.length !== 32) {
        throw new BackupError(`That backup file is damaged: ${where} room secret has the wrong length.`)
      }
    }
    return raw as unknown as ShareRecord
  })
  if (!isRecord(plain.received)) {
    throw new BackupError('That backup file is damaged: the received-shares mapping is missing.')
  }
  if (Object.keys(plain.received).length > BACKUP_MAX_RECEIVED_ENTRIES) {
    throw new BackupError('That backup file is damaged: its received-shares mapping has too many entries.')
  }
  for (const [key, m] of Object.entries(plain.received)) {
    if (!key.includes(':') || !isRecord(m) || typeof m.localId !== 'string' || !m.localId) {
      throw new BackupError('That backup file is damaged: a received-share entry is malformed.')
    }
    if (typeof m.updatedAt !== 'string' || !m.updatedAt) {
      throw new BackupError('That backup file is damaged: a received-share entry has no date.')
    }
  }
  if (!Array.isArray(plain.recipes)) {
    throw new BackupError('That backup file is damaged: the recipes list is missing.')
  }
  if (plain.recipes.length > BACKUP_MAX_RECIPES) {
    throw new BackupError(`That backup file is damaged: it lists too many recipes (${plain.recipes.length}).`)
  }
  const seenIds = new Set<string>()
  const recipes: BackupRecipe[] = plain.recipes.map((raw, i) => {
    const where = `recipe ${i + 1}`
    if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) {
      throw new BackupError(`That backup file is damaged: ${where} has no id.`)
    }
    if (seenIds.has(raw.id)) {
      throw new BackupError(`That backup file is damaged: recipe id ${raw.id} appears twice.`)
    }
    seenIds.add(raw.id)
    if (typeof raw.createdAt !== 'string' || !raw.createdAt || typeof raw.updatedAt !== 'string' || !raw.updatedAt) {
      throw new BackupError(`That backup file is damaged: ${where} is missing timestamps.`)
    }
    if (raw.visibility !== undefined && raw.visibility !== 'private' && raw.visibility !== 'friends-only' && raw.visibility !== 'public') {
      throw new BackupError(`That backup file is damaged: ${where} has an unknown visibility.`)
    }
    // Shape first (explicit, so a malformed recipe fails here instead of
    // being silently coerced), then the store's own sanitizer as the
    // authority on the title: a title that is not text throws here,
    // before anything is written.
    if (typeof raw.title !== 'string' || !raw.title.trim()) {
      throw new BackupError(`That backup file is damaged: ${where} failed validation.`)
    }
    if (!isStringArray(raw.ingredients) || !isStringArray(raw.steps)) {
      throw new BackupError(`That backup file is damaged: ${where} failed validation.`)
    }
    if (raw.photos !== undefined && !isStringArray(raw.photos)) {
      throw new BackupError(`That backup file is damaged: ${where} failed validation.`)
    }
    for (const key of ['prepMinutes', 'cookMinutes'] as const) {
      const v = raw[key]
      if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
        throw new BackupError(`That backup file is damaged: ${where} failed validation.`)
      }
    }
    try {
      sanitizeRecipeInput(raw as unknown as RecipeInput)
    } catch {
      throw new BackupError(`That backup file is damaged: ${where} failed validation.`)
    }
    return raw as unknown as BackupRecipe
  })
  if (!Array.isArray(plain.shelves)) {
    throw new BackupError('That backup file is damaged: the shelf-doc list is missing.')
  }
  if (plain.shelves.length > BACKUP_MAX_SHELVES) {
    throw new BackupError(`That backup file is damaged: it lists too many shelf docs (${plain.shelves.length}).`)
  }
  const shelves: BackupShelf[] = plain.shelves.map((raw, i) => {
    const where = `shelf ${i + 1}`
    if (!isRecord(raw) || typeof raw.friendDid !== 'string' || !friendByDid.has(raw.friendDid)) {
      throw new BackupError(`That backup file is damaged: ${where} names an unknown friend.`)
    }
    const friend = friendByDid.get(raw.friendDid)!
    if (typeof raw.guid !== 'string' || raw.guid !== shelfGuidFor(friend)) {
      throw new BackupError(`That backup file is damaged: ${where} has a guid that does not match its friend.`)
    }
    const bytes = b64(raw.update, `${where} update`)
    if (bytes.length === 0) {
      throw new BackupError(`That backup file is damaged: ${where} update is empty.`)
    }
    // Trial-apply to a scratch doc: a malformed Yjs update must fail
    // here, during validation — never halfway through the write phase.
    const scratch = new Y.Doc()
    try {
      Y.applyUpdate(scratch, bytes)
    } catch {
      throw new BackupError(`That backup file is damaged: ${where} update does not apply.`)
    } finally {
      scratch.destroy()
    }
    return raw as unknown as BackupShelf
  })
  // Optional new fields (absent in v0.3.0-format backups — a missing
  // field is an old backup, not damage). When present, validate the
  // shape; the counts are capped before any per-entry work.
  let publications: Record<string, Publication> | undefined
  if (plain.publications !== undefined) {
    if (!isRecord(plain.publications)) {
      throw new BackupError('That backup file is damaged: the publications list is malformed.')
    }
    if (Object.keys(plain.publications).length > BACKUP_MAX_PUBLICATIONS) {
      throw new BackupError('That backup file is damaged: its publications list has too many entries.')
    }
    publications = {}
    for (const [key, pub] of Object.entries(plain.publications)) {
      if (!isPublicationEntry(pub) || pub.rkey !== key) {
        throw new BackupError('That backup file is damaged: a publication entry is malformed.')
      }
      publications[key] = pub
    }
  }
  let usedInvites: BackupUsedInvite[] | undefined
  if (plain.usedInvites !== undefined) {
    if (!Array.isArray(plain.usedInvites)) {
      throw new BackupError('That backup file is damaged: the used-invites list is malformed.')
    }
    if (plain.usedInvites.length > BACKUP_MAX_USED_INVITES) {
      throw new BackupError('That backup file is damaged: its used-invites list has too many entries.')
    }
    usedInvites = plain.usedInvites.map((raw, i) => {
      if (
        !isRecord(raw) ||
        !isNonEmptyString(raw.pairId) ||
        !isNonEmptyString(raw.room) ||
        !isNonEmptyString(raw.peerDid) ||
        !isNonEmptyString(raw.usedAt)
      ) {
        throw new BackupError(`That backup file is damaged: used invite ${i + 1} is malformed.`)
      }
      return raw as unknown as BackupUsedInvite
    })
  }
  let pendingRevocations: PendingRevocation[] | undefined
  if (plain.pendingRevocations !== undefined) {
    if (!Array.isArray(plain.pendingRevocations)) {
      throw new BackupError('That backup file is damaged: the pending-revocations list is malformed.')
    }
    if (plain.pendingRevocations.length > BACKUP_MAX_PENDING_REVOCATIONS) {
      throw new BackupError('That backup file is damaged: its pending-revocations list has too many entries.')
    }
    pendingRevocations = plain.pendingRevocations.map((raw, i) => {
      if (
        !isRecord(raw) ||
        !isNonEmptyString(raw.friendDid) ||
        !isRecord(raw.friend) ||
        !isStringArray(raw.recipeIds) ||
        !isStringArray(raw.completedRecipeIds) ||
        !isNonEmptyString(raw.createdAt) ||
        !isNonEmptyString(raw.lastAttemptAt) ||
        !isRecord(raw.failures)
      ) {
        throw new BackupError(`That backup file is damaged: pending revocation ${i + 1} is malformed.`)
      }
      return raw as unknown as PendingRevocation
    })
  }
  let devicePins: DevicePins | undefined
  if (plain.devicePins !== undefined) {
    if (!isRecord(plain.devicePins)) {
      throw new BackupError('That backup file is damaged: the device-pins list is malformed.')
    }
    if (Object.keys(plain.devicePins).length > BACKUP_MAX_DEVICE_PIN_ACCOUNTS) {
      throw new BackupError('That backup file is damaged: its device-pins list has too many entries.')
    }
    devicePins = {}
    for (const [accountDid, devices] of Object.entries(plain.devicePins)) {
      if (!isRecord(devices)) {
        throw new BackupError('That backup file is damaged: a device-pins entry is malformed.')
      }
      const per: Record<string, string> = {}
      for (const [deviceDid, at] of Object.entries(devices)) {
        if (typeof at !== 'string') {
          throw new BackupError('That backup file is damaged: a device-pins entry is malformed.')
        }
        per[deviceDid] = at
      }
      devicePins[accountDid] = per
    }
  }
  let provenance: Record<string, ReceivedProvenance> | undefined
  if (plain.provenance !== undefined) {
    if (!isRecord(plain.provenance)) {
      throw new BackupError('That backup file is damaged: the provenance list is malformed.')
    }
    if (Object.keys(plain.provenance).length > BACKUP_MAX_PROVENANCE_ENTRIES) {
      throw new BackupError('That backup file is damaged: its provenance list has too many entries.')
    }
    provenance = {}
    for (const [localId, prov] of Object.entries(plain.provenance)) {
      if (
        !isRecord(prov) ||
        // L8: ownerDid is empty exactly when ownerClaim is 'unknown'
        // (v1 share join); every other entry must name an owner.
        !(prov.ownerClaim === 'unknown'
          ? prov.ownerDid === ''
          : isNonEmptyString(prov.ownerDid)) ||
        (prov.ownerClaim !== undefined &&
          prov.ownerClaim !== 'verified' &&
          prov.ownerClaim !== 'claimed' &&
          prov.ownerClaim !== 'unknown') ||
        typeof prov.ownerName !== 'string' ||
        !isNonEmptyString(prov.recipeId) ||
        !isNonEmptyString(prov.receivedAt)
      ) {
        throw new BackupError(`That backup file is damaged: the provenance entry for ${localId} is malformed.`)
      }
      provenance[localId] = prov as unknown as ReceivedProvenance
    }
  }
  // Hub registry + AppView URL (M9; absent in old backups). When
  // present, every hub must be well-formed with safe endpoint URLs
  // — a crafted backup must not plant a plaintext-remote hub that
  // later receives a JWT.
  let hubs: HubRegistry | undefined
  if (plain.hubs !== undefined) {
    if (
      !isRecord(plain.hubs) ||
      !Array.isArray(plain.hubs.hubs) ||
      typeof plain.hubs.activeId !== 'string'
    ) {
      throw new BackupError('That backup file is damaged: its hub list is malformed.')
    }
    if (plain.hubs.hubs.length > BACKUP_MAX_HUBS) {
      throw new BackupError('That backup file is damaged: its hub list has too many entries.')
    }
    const seenHubIds = new Set<string>()
    const cleanHubs: HubConfig[] = plain.hubs.hubs.map((raw, i) => {
      const where = `hub ${i + 1}`
      if (
        !isRecord(raw) ||
        !isNonEmptyString(raw.id) ||
        typeof raw.name !== 'string' ||
        !isNonEmptyString(raw.signalingUrl) ||
        !isNonEmptyString(raw.appviewUrl) ||
        !isNonEmptyString(raw.pdsUrl)
      ) {
        throw new BackupError(`That backup file is damaged: ${where} is malformed.`)
      }
      if (seenHubIds.has(raw.id)) {
        throw new BackupError(`That backup file is damaged: hub id ${raw.id} appears twice.`)
      }
      seenHubIds.add(raw.id)
      for (const key of ['stunUrl', 'turnUrl', 'turnUsername', 'turnCredential', 'plcUrl'] as const) {
        if (raw[key] !== undefined && typeof raw[key] !== 'string') {
          throw new BackupError(`That backup file is damaged: ${where} is malformed.`)
        }
      }
      if (
        !isSafeEndpointUrl(raw.signalingUrl, 'ws') ||
        !isSafeEndpointUrl(raw.appviewUrl, 'http') ||
        !isSafeEndpointUrl(raw.pdsUrl, 'http') ||
        (typeof raw.plcUrl === 'string' &&
          raw.plcUrl !== '' &&
          !isSafeEndpointUrl(raw.plcUrl, 'http'))
      ) {
        throw new BackupError(
          `That backup file is damaged: ${where} has an unsafe endpoint URL.`,
        )
      }
      return raw as unknown as HubConfig
    })
    const rawActiveId = (plain.hubs as unknown as HubRegistry).activeId
    hubs = {
      hubs: cleanHubs,
      activeId: cleanHubs.some((h) => h.id === rawActiveId)
        ? rawActiveId
        : (cleanHubs[0]?.id ?? ''),
    }
  }
  let appviewUrl: string | null | undefined
  if (plain.appviewUrl !== undefined) {
    if (
      plain.appviewUrl !== null &&
      (typeof plain.appviewUrl !== 'string' ||
        !isSafeEndpointUrl(plain.appviewUrl, 'http'))
    ) {
      throw new BackupError('That backup file is damaged: its AppView URL is malformed.')
    }
    appviewUrl = plain.appviewUrl
  }
  // Manifest (absent in v0.3.0-format backups): when present, the
  // count must equal the recipes list and the checksum must match the
  // ids actually in the backup — a backup that silently dropped
  // recipes is refused here, before the wipe could delete them.
  let manifest: BackupManifest | undefined
  if (plain.manifest !== undefined) {
    if (
      !isRecord(plain.manifest) ||
      typeof plain.manifest.recipeCount !== 'number' ||
      !Number.isInteger(plain.manifest.recipeCount) ||
      typeof plain.manifest.recipeIndexChecksum !== 'string'
    ) {
      throw new BackupError('That backup file is damaged: its manifest is malformed.')
    }
    manifest = plain.manifest as unknown as BackupManifest
    if (manifest.recipeCount !== recipes.length) {
      throw new BackupError(
        `That backup file is damaged: its manifest lists ${manifest.recipeCount} recipes ` +
          `but it holds ${recipes.length}. Nothing was changed.`,
      )
    }
    if (manifest.recipeIndexChecksum !== recipeIndexChecksum(recipes.map((r) => r.id))) {
      throw new BackupError(
        'That backup file is damaged: its recipe checksum does not match its recipes. Nothing was changed.',
      )
    }
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: plain.exportedAt,
    displayName: plain.displayName,
    identity: plain.identity as BackupPlaintextV1['identity'],
    friends,
    vault: plain.vault as KeyVault,
    shares,
    received: plain.received as BackupPlaintextV1['received'],
    recipes,
    shelves,
    ...(publications !== undefined ? { publications } : {}),
    ...(usedInvites !== undefined ? { usedInvites } : {}),
    ...(pendingRevocations !== undefined ? { pendingRevocations } : {}),
    ...(devicePins !== undefined ? { devicePins } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
    ...(manifest !== undefined ? { manifest } : {}),
    ...(hubs !== undefined ? { hubs } : {}),
    ...(appviewUrl !== undefined ? { appviewUrl } : {}),
  }
}

// ---------------------------------------------------------------------------
// Collection (reads only, through existing accessors)
// ---------------------------------------------------------------------------

/** Gather the whole restorable state. Reads only; touches nothing. */
export async function collectBackup(
  repo: YjsStore,
  kv: KeyValueStore,
  identity: Identity,
): Promise<BackupPlaintextV1> {
  const index = await getOrCreateIndex(repo, kv)
  const summaries = await listRecipes(index)
  const recipes: BackupRecipe[] = []
  let skipped = 0
  for (const s of summaries) {
    const recipe = await getRecipe(repo, s.url)
    if (recipe) recipes.push({ id: s.id, ...recipe })
    else skipped++
  }
  // A backup that silently drops recipes is worse than no backup: the
  // restore wipe would DELETE the dropped recipes (see NEW-M11). An
  // index entry whose document cannot be read means the index or the
  // store is damaged — refuse, and say how many recipes are unreadable.
  if (skipped > 0) {
    throw new BackupError(
      `Cannot make a backup right now: ${skipped} ${skipped === 1 ? 'recipe' : 'recipes'} ` +
        `in the cookbook could not be read. A backup made now would lose ` +
        `${skipped === 1 ? 'it' : 'them'} on restore, so nothing was written.`,
    )
  }
  const friends = listFriends(kv)
  const shelves: BackupShelf[] = []
  for (const friend of friends) {
    // Read the shelf doc directly by guid — no channel join, no network.
    const guid = shelfGuidFor(friend)
    const doc = await getOrCreateDoc(repo, guid)
    shelves.push({ friendDid: friend.did, guid, update: u8ToBase64(Y.encodeStateAsUpdate(doc)) })
  }
  const vault = loadVault(kv)
  const shares = listShares(kv)
  const received = loadReceivedMap(kv)
  const publications = loadPublications(kv)
  const usedInvites = loadUsedInvites(kv)
  const pendingRevocations = loadPendingRevocations(kv)
  const devicePins = loadDevicePins(kv)
  const provenance = loadProvenance(kv)
  // Fail closed (H9): a backup snapshots the state a restore will
  // REPLACE the device with. If any source store is damaged, the
  // reads above returned safe empty views — backing those up would
  // mint a backup that deletes the user's friends / keys / shares on
  // restore. Refuse instead, and say which store is damaged; the user
  // restores from an older backup (or re-pairs) first. The loads above
  // are what detect the damage, so the registry is accurate here.
  // M9: hubs ride in the backup now — a corrupt registry must fail
  // closed here too, not back up the seeded default over the user's
  // configured hubs. listHubs is the load that detects the damage.
  const hubList = listHubs(kv)
  const damaged = [
    FRIENDS_KEY,
    VAULT_KEY,
    SHARES_KEY,
    RECEIVED_KEY,
    PUBLICATIONS_KEY,
    HUBS_KEY,
  ].filter(isStoreCorrupt)
  if (damaged.length > 0) {
    throw new BackupError(
      `Cannot make a backup right now: the saved ${damaged.map(corruptStoreLabel).join(', ')} ` +
        `could not be read — ${damaged.length === 1 ? 'it looks' : 'they look'} damaged. ` +
        'A backup made now would be missing that data, so nothing was written. ' +
        'Restore from an older backup first.',
    )
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    displayName: getDisplayName(kv),
    identity: { did: identity.did, secretKey: u8ToBase64(identity.secretKey) },
    friends,
    vault,
    shares,
    received,
    recipes,
    shelves,
    publications,
    usedInvites: usedInvites.map((u) => ({ ...u })),
    pendingRevocations,
    devicePins,
    provenance,
    manifest: {
      recipeCount: recipes.length,
      recipeIndexChecksum: recipeIndexChecksum(recipes.map((r) => r.id)),
    },
    hubs: { hubs: hubList, activeId: getActiveHub(kv).id },
    appviewUrl: kv.getItem(APPVIEW_URL_KEY),
  }
}

/** Suggested filename for a backup download/share. */
export function backupFileName(exportedAt: string = new Date().toISOString()): string {
  return `longtable-backup-${localDateStamp(exportedAt)}.ltbackup`
}

// ---------------------------------------------------------------------------
// Restore (validate everything, then replace local state)
// ---------------------------------------------------------------------------

/** Wipe one Yjs doc's persisted state (mirrors deleteRecipe's pattern). */
async function wipeDoc(repo: YjsStore, guid: string): Promise<void> {
  await getOrCreateDoc(repo, guid)
  const cached = repo.docs.get(guid)
  repo.docs.delete(guid)
  repo.pending.delete(guid)
  // L-N3: an in-memory (degraded) doc has no persistence to clear;
  // dropping it from the cache is the whole wipe.
  if (cached?.persistence) {
    await cached.persistence.clearData()
  }
}

/**
 * Every key-value store restoreBackup writes, named for the snapshot.
 * The publications / used-invites / pending-revocations / device-pins
 * / provenance keys route to localStorage through secretKv (they hold
 * no crown-jewel material — see SECRET_KEYS), so reading them through
 * the passed kv sees the same values the app's own loaders see.
 */
const RESTORE_KV_KEYS = [
  IDENTITY_SECRET_KEY,
  NAME_KEY,
  FRIENDS_KEY,
  VAULT_KEY,
  SHARES_KEY,
  RECEIVED_KEY,
  PUBLICATIONS_KEY,
  USED_INVITES_KEY,
  PENDING_REVOCATIONS_KEY,
  DEVICE_PINS_KEY,
  PROVENANCE_KEY,
  // M9: restore replaces/clears these too, so the snapshot must
  // cover them or rollback would leave the mixed state behind.
  SESSION_KEY,
  HUBS_KEY,
  LOCAL_API_SETTINGS_KEY,
  APPVIEW_URL_KEY,
] as const

/** Pre-restore snapshot: everything the wipe/write phases can destroy. */
interface RestoreSnapshot {
  kv: { key: string; value: string | null }[]
  indexUpdate: Uint8Array
  recipes: { id: string; update: Uint8Array }[]
  shelves: { guid: string; update: Uint8Array }[]
}

/**
 * Snapshot the pre-restore state. Runs BEFORE any teardown or wipe, so
 * a throw here leaves local state untouched and needs no rollback.
 * The Yjs updates are full state vectors: re-applying one to a wiped
 * (fresh) doc restores that doc exactly — re-applying to a live doc
 * would NOT undo later deletes, which is why rollback wipes each doc
 * first (see rollbackRestore).
 */
async function snapshotPreRestore(
  repo: YjsStore,
  kv: KeyValueStore,
  currentRecipeIds: string[],
  shelfGuids: Set<string>,
): Promise<RestoreSnapshot> {
  const kvSnap = RESTORE_KV_KEYS.map((key) => ({ key, value: kv.getItem(key) }))
  const indexDoc = await getOrCreateDoc(repo, INDEX_GUID)
  const indexUpdate = Y.encodeStateAsUpdate(indexDoc)
  const recipes: RestoreSnapshot['recipes'] = []
  for (const id of currentRecipeIds) {
    const doc = await getOrCreateDoc(repo, id)
    recipes.push({ id, update: Y.encodeStateAsUpdate(doc) })
  }
  const shelves: RestoreSnapshot['shelves'] = []
  for (const guid of shelfGuids) {
    const doc = await getOrCreateDoc(repo, guid)
    shelves.push({ guid, update: Y.encodeStateAsUpdate(doc) })
  }
  return { kv: kvSnap, indexUpdate, recipes, shelves }
}

/**
 * Best-effort rollback: put the pre-restore snapshot back after a
 * wipe/write failure. Never throws — every step is guarded and every
 * problem is collected and returned, so the caller can report exactly
 * how complete the rollback was. The key-value stores go first (they
 * hold the crown jewels); then the Yjs docs, each wiped to a fresh doc
 * before its snapshot update is applied (an update applied over a
 * live doc cannot undo the deletes the failed restore already made).
 * Keys that were absent before the restore are removed again when the
 * store supports it; a store without removeItem keeps the restored
 * value, and that is reported as an incomplete rollback.
 */
async function rollbackRestore(
  repo: YjsStore,
  kv: KeyValueStore,
  snap: RestoreSnapshot,
  backupShelfGuids: Set<string>,
): Promise<string[]> {
  const problems: string[] = []
  for (const { key, value } of snap.kv) {
    try {
      if (value !== null) {
        kv.setItem(key, value)
      } else {
        const removable = kv as KeyValueStore & { removeItem?: (k: string) => void }
        if (typeof removable.removeItem === 'function') {
          removable.removeItem(key)
        } else {
          problems.push(`the saved value for ${key} could not be removed again`)
        }
      }
    } catch (e) {
      problems.push(
        `the saved value for ${key} could not be put back (${e instanceof Error ? e.message : String(e)})`,
      )
    }
  }
  // Whatever the failed restore wrote must go before the snapshot can
  // land: wipe every recipe in the CURRENT (partial) index, the index
  // itself, and every shelf doc either side touched.
  try {
    const index = await getOrCreateIndex(repo, kv)
    const current = await listRecipes(index)
    for (const s of current) {
      try {
        await wipeDoc(repo, s.id)
      } catch (e) {
        problems.push(
          `the partially restored recipe ${s.id} could not be removed (${e instanceof Error ? e.message : String(e)})`,
        )
      }
    }
  } catch (e) {
    problems.push(
      `the partially restored index could not be read for cleanup (${e instanceof Error ? e.message : String(e)})`,
    )
  }
  const allShelfGuids = new Set<string>([
    ...snap.shelves.map((s) => s.guid),
    ...backupShelfGuids,
  ])
  for (const guid of allShelfGuids) {
    try {
      await wipeDoc(repo, guid)
    } catch (e) {
      problems.push(
        `the shelf document ${guid} could not be wiped (${e instanceof Error ? e.message : String(e)})`,
      )
    }
  }
  try {
    await wipeDoc(repo, INDEX_GUID)
  } catch (e) {
    problems.push(
      `the recipe index could not be wiped (${e instanceof Error ? e.message : String(e)})`,
    )
  }
  // Re-apply the snapshot updates to the fresh docs.
  try {
    const indexDoc = await getOrCreateDoc(repo, INDEX_GUID)
    Y.applyUpdate(indexDoc, snap.indexUpdate)
  } catch (e) {
    problems.push(
      `the recipe index could not be put back (${e instanceof Error ? e.message : String(e)})`,
    )
  }
  for (const r of snap.recipes) {
    try {
      const doc = await getOrCreateDoc(repo, r.id)
      Y.applyUpdate(doc, r.update)
    } catch (e) {
      problems.push(
        `the recipe ${r.id} could not be put back (${e instanceof Error ? e.message : String(e)})`,
      )
    }
  }
  for (const s of snap.shelves) {
    try {
      const doc = await getOrCreateDoc(repo, s.guid)
      Y.applyUpdate(doc, s.update)
    } catch (e) {
      problems.push(
        `the shelf document ${s.guid} could not be put back (${e instanceof Error ? e.message : String(e)})`,
      )
    }
  }
  try {
    await repo.flush()
  } catch (e) {
    problems.push(
      `the restored data could not be flushed to disk (${e instanceof Error ? e.message : String(e)})`,
    )
  }
  // M9: the kv rewrites above go through the secret store's async
  // Keystore queue — flush it before reporting, or a kill right
  // after a "clean rollback" could leave the half-restored
  // identity durable while the report said nothing was lost.
  try {
    await flushSecrets()
  } catch (e) {
    problems.push(
      `the restored secrets could not be flushed to the keystore (${e instanceof Error ? e.message : String(e)})`,
    )
  }
  return problems
}

/**
 * Restore a backup file, replacing ALL local state. The caller (UI) owns
 * the confirmation — this function replaces unconditionally once called.
 * Throws BackupError on any failure. Validation failures happen before
 * the wipe (nothing changed); a failure in the wipe/write phases
 * triggers a rollback to the pre-restore snapshot, and the throw says
 * whether that rollback succeeded.
 */
export async function restoreBackup(
  repo: YjsStore,
  kv: KeyValueStore,
  fileText: string,
  passphrase: string,
): Promise<RestoreReport> {
  const plain = await validateBackupPlaintext(await decryptBackupFile(fileText, passphrase))

  // Snapshot what must be wiped: current recipes + shelf docs for the
  // union of current and backed-up friends.
  const index = await getOrCreateIndex(repo, kv)
  const currentRecipes = await listRecipes(index)
  const currentFriends = listFriends(kv)
  const shelfGuids = new Set<string>()
  for (const f of [...currentFriends, ...plain.friends]) shelfGuids.add(shelfGuidFor(f))
  const backupShelfGuids = new Set<string>()
  for (const f of plain.friends) backupShelfGuids.add(shelfGuidFor(f))

  // Snapshot BEFORE any teardown or wipe: a throw here leaves local
  // state untouched, so no rollback is needed yet.
  const snap = await snapshotPreRestore(
    repo,
    kv,
    currentRecipes.map((s) => s.id),
    shelfGuids,
  )

  // Tear down live sync providers first: they hold the very docs about
  // to be wiped, and the app reloads after restore anyway. (In-memory
  // only — the durable snapshot above is what rollback restores.)
  disconnectAllFriendChannels()
  destroyAllShareProviders()

  try {
    // --- wipe phase ---
    for (const s of currentRecipes) {
      await deleteRecipe(repo, index, s.id)
    }
    for (const guid of shelfGuids) {
      await wipeDoc(repo, guid)
    }

    // --- write phase (validation already passed; these cannot fail on content) ---
    // H9: restore is the deliberate replacement path — the one writer
    // allowed to overwrite a corrupt store. Clear the corruption
    // records for the stores about to be replaced FIRST, so the save
    // functions below do not refuse; the quarantine copies already
    // preserve the damaged bytes. (The registry is in-memory only and
    // re-derived from the stored bytes on the next load, so a rollback
    // that puts the old bytes back re-detects the damage by itself.)
    clearCorruptStore(FRIENDS_KEY)
    clearCorruptStore(VAULT_KEY)
    clearCorruptStore(SHARES_KEY)
    clearCorruptStore(RECEIVED_KEY)
    clearCorruptStore(PUBLICATIONS_KEY)
    // Rel NEW-M4: the stores routed through assertStoreWritable
    // refuse to overwrite corrupt bytes — restore clears their
    // records first, like the stores above, so a restore over damaged
    // used-invites / pending-revocations / provenance / device-pin
    // bytes replaces them instead of failing mid-write.
    clearCorruptStore(USED_INVITES_KEY)
    clearCorruptStore(PENDING_REVOCATIONS_KEY)
    clearCorruptStore(PROVENANCE_KEY)
    clearCorruptStore(DEVICE_PINS_KEY)
    // M9: the session / hub registry / local-API stores are also
    // replaced or cleared below — same deliberate-replacement rule.
    clearCorruptStore(SESSION_KEY)
    clearCorruptStore(HUBS_KEY)
    clearCorruptStore(LOCAL_API_SETTINGS_KEY)
    // The DID-mismatch check happens BEFORE the write: passing the
    // expected DID makes restoreIdentitySecret throw before storing
    // anything, so a mismatch can no longer strand a half-written
    // identity (validation already proves the match, so this is
    // defense in depth, not the only check).
    await restoreIdentitySecret(plain.identity.secretKey, kv, plain.identity.did)
    setDisplayName(plain.displayName, kv)
    for (const f of currentFriends) removeFriend(f.did, kv)
    // Replace the friend list in one write (not one saveFriend per
    // friend): saveFriend re-loads first, and a still-damaged stored
    // list would re-register the corruption and refuse — the whole-list
    // write is the restore primitive for exactly that case.
    saveFriendsList(plain.friends, kv)
    saveVault(plain.vault, kv)

    const recipeIds = new Set(plain.recipes.map((r) => r.id))
    const keptShares = plain.shares.filter((s) => recipeIds.has(s.recipeId))
    saveShares(kv, keptShares)
    const keptReceived: BackupPlaintextV1['received'] = {}
    let droppedReceived = 0
    for (const [key, m] of Object.entries(plain.received)) {
      if (recipeIds.has(m.localId)) keptReceived[key] = m
      else droppedReceived++
    }
    saveReceivedMap(kv, keptReceived)

    // The new optional fields replace their stores wholesale when
    // present; when absent (a v0.3.0-format backup) the local store is
    // left untouched — the old device's entries for recipes restored
    // under the same ids stay valid.
    let droppedPublications = 0
    let publicationsCount = 0
    if (plain.publications !== undefined) {
      const keptPublications: Record<string, Publication> = {}
      for (const [key, pub] of Object.entries(plain.publications)) {
        if (recipeIds.has(pub.rkey)) keptPublications[key] = pub
        else droppedPublications++
      }
      savePublications(kv, keptPublications)
      publicationsCount = Object.keys(keptPublications).length
    } else {
      publicationsCount = Object.keys(loadPublications(kv)).length
    }
    let usedInvitesCount = 0
    if (plain.usedInvites !== undefined) {
      saveUsedInvites(plain.usedInvites, kv)
      usedInvitesCount = plain.usedInvites.length
    } else {
      usedInvitesCount = loadUsedInvites(kv).length
    }
    let pendingRevocationsCount = 0
    if (plain.pendingRevocations !== undefined) {
      savePendingRevocations(kv, plain.pendingRevocations)
      pendingRevocationsCount = plain.pendingRevocations.length
    } else {
      pendingRevocationsCount = loadPendingRevocations(kv).length
    }
    let devicePinsCount = 0
    if (plain.devicePins !== undefined) {
      saveDevicePins(kv, plain.devicePins)
      devicePinsCount = Object.keys(plain.devicePins).length
    } else {
      devicePinsCount = Object.keys(loadDevicePins(kv)).length
    }
    let provenanceCount = 0
    if (plain.provenance !== undefined) {
      saveProvenance(kv, plain.provenance)
      provenanceCount = Object.keys(plain.provenance).length
    } else {
      provenanceCount = Object.keys(loadProvenance(kv)).length
    }

    // M9 full replace: the previous identity's publishing session
    // and local-API token never survive a restore (neither is in
    // the backup — see the module header), and the hub registry +
    // AppView override are replaced from the backup, or cleared to
    // defaults when an old backup carries neither. Clearing writes
    // '' when the store has no removeItem: every loader here reads
    // '' as absent.
    const clearKey = (key: string) => {
      const removable = kv as KeyValueStore & {
        removeItem?: (k: string) => void
      }
      if (typeof removable.removeItem === 'function') removable.removeItem(key)
      else kv.setItem(key, '')
    }
    clearSession(kv)
    clearKey(LOCAL_API_SETTINGS_KEY)
    let hubsCount = 0
    if (plain.hubs !== undefined && plain.hubs.hubs.length > 0) {
      kv.setItem(HUBS_KEY, JSON.stringify(plain.hubs))
      hubsCount = plain.hubs.hubs.length
    } else {
      clearKey(HUBS_KEY)
    }
    if (plain.appviewUrl) {
      kv.setItem(APPVIEW_URL_KEY, plain.appviewUrl)
    } else {
      clearKey(APPVIEW_URL_KEY)
    }

    const freshIndex = await getOrCreateIndex(repo, kv)
    for (const r of plain.recipes) {
      await restoreRecipe(repo, freshIndex, r.id, r)
    }
    for (const shelf of plain.shelves) {
      const doc = await getOrCreateDoc(repo, shelf.guid)
      Y.applyUpdate(doc, base64ToU8(shelf.update))
    }
    await repo.flush()
    // M9: drain the Keystore queue before reporting success — the
    // identity/session/hub writes above are async-queued on native.
    await flushSecrets()

    return {
      did: plain.identity.did,
      exportedAt: plain.exportedAt,
      recipes: plain.recipes.length,
      friends: plain.friends.length,
      shares: keptShares.length,
      vaultEntries: Object.keys(loadVault(kv)).length,
      shelves: plain.shelves.length,
      publications: publicationsCount,
      usedInvites: usedInvitesCount,
      pendingRevocations: pendingRevocationsCount,
      devicePins: devicePinsCount,
      provenance: provenanceCount,
      droppedShares: plain.shares.length - keptShares.length,
      droppedReceived,
      droppedPublications,
      hubs: hubsCount,
    }
  } catch (e) {
    // A wipe/write failure after the snapshot: put the pre-restore
    // state back, then report both the failure and how complete the
    // rollback was. The original error is never swallowed: a clean
    // rollback rethrows it with the reassurance attached, and a
    // partial rollback says so plainly instead of claiming success.
    const problems = await rollbackRestore(repo, kv, snap, backupShelfGuids)
    const reason = e instanceof Error ? e.message : String(e)
    if (problems.length === 0) {
      throw new BackupError(
        `Restore failed (${reason.replace(/\.$/, '')}). Your previous data was put back — nothing was lost.`,
      )
    }
    throw new BackupError(
      `Restore failed (${reason.replace(/\.$/, '')}), and putting your previous data back ` +
        `was incomplete: ${problems.join('; ')}. Your data may be mixed — restore from an older backup if anything looks wrong.`,
    )
  }
}
