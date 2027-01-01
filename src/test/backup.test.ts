/**
 * Backup + export proof tests — Wave 3 C3.
 *
 * Everything runs against the REAL code paths (no mocks of the
 * export/import/backup logic): the longtable-json export round-trips
 * through the shipped jsonImporter; the encrypted backup is created
 * with the real Argon2id + secretbox code, restored into a wiped
 * store, and compared field by field. All fixtures are synthetic
 * (deterministic seeds, fixed byte patterns); no real secret ever
 * appears here, and no secret value is ever printed — assertions
 * compare lengths/booleans/equality only.
 *
 * Slow part: each backup create/restore derives an Argon2id MODERATE
 * key (~0.5 s on the build machine). The suite does ~9 derivations.
 */
import 'fake-indexeddb/auto'
import * as Y from 'yjs'
import { describe, expect, it } from 'vitest'
import { didFromPublicKey, getOrCreateIdentity, identityFromSeed, restoreIdentitySecret } from '../identity/identity'
import { base64ToU8, u8ToBase64 } from '../identity/codec'
import {
  channelTagFor,
  listFriends,
  loadUsedInvites,
  markInviteUsed,
  pairIdFor,
  saveFriend,
  shelfGuidFor,
  type FriendRecord,
} from '../friends/friends'
import {
  ensureRecipeKey,
  loadVault,
  processChannel,
  publishShare,
  readEnvelope,
  readManifest,
  readPayload,
  setKeyFriends,
} from '../friends/shelf'
import {
  getDisplayName,
  loadPendingRevocations,
  loadReceivedMap,
  savePendingRevocations,
  saveReceivedMap,
  setDisplayName,
} from '../friends/service'
import { loadDevicePins, recordDevicePin } from '../public/binding'
import { loadProvenance, recordReceivedProvenance } from '../friends/provenance'
import { loadPublications, PUBLICATIONS_KEY } from '../public/publish'
import { loadSession } from '../public/atproto'
import { performDeleteFlow, PublicCopyLiveError } from '../recipeFlows'
import {
  resetSecretStoreForTests,
  type LocalStore,
  type SecretBackend,
} from '../secrets/secretStore'
import { createRepo, getOrCreateDoc } from '../store/repo'
import {
  createRecipe,
  getOrCreateIndex,
  getRecipe,
  listRecipes,
  memoryStore,
  RECIPE_MAP,
  type KeyValueStore,
} from '../store/recipes'
import { jsonImporter } from '../importers/jsonImporter'
import { validateImportedRecipe } from '../importers/contract'
import { collectExport, parseExport, serializeExport } from '../backup/export'
import {
  BackupError,
  collectBackup,
  createEncryptedBackup,
  decryptBackupFile,
  recipeIndexChecksum,
  restoreBackup,
  validateBackupPlaintext,
  type BackupPlaintextV1,
} from '../backup/backup'
import { listShares, roomForRecipe, saveShares } from '../p2p/share'
import type { Recipe, RecipeInput } from '../types'

let dbCounter = 0
const makeRepo = () => createRepo(`longtable-backup-test-${++dbCounter}`)
const seed = (n: number) => new Uint8Array(32).fill(n)
/** Synthetic test passphrase (a fixture, never a real secret). */
const PASS = 'correct horse battery staple backup'
const WRONG_PASS = 'wrong horse battery staple backup'
const FIXED_TS = '2026-11-21T10:00:00.000Z'
const PHOTO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
/** Clearly synthetic ATProto account DID for the staged publication. */
const ACCT_DID = 'did:plc:backuptestacct'

/** Minimal fake Keystore backend (mirrors wave6b-h5.test.ts). */
class FakeBackend implements SecretBackend {
  map = new Map<string, string>()
  available = true
  async isAvailable(): Promise<boolean> {
    return this.available
  }
  async get(key: string): Promise<string | null> {
    return this.map.has(key) ? this.map.get(key)! : null
  }
  async set(key: string, value: string): Promise<void> {
    this.map.set(key, value)
  }
  async remove(key: string): Promise<void> {
    this.map.delete(key)
  }
  async keys(): Promise<string[]> {
    return [...this.map.keys()]
  }
}

function stubLocal(): LocalStore {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  }
}

const sample = (title: string, extra: Partial<RecipeInput> = {}): RecipeInput => ({
  title,
  ingredients: ['2 cups flour', '1 tsp salt'],
  steps: ['Mix everything.', 'Bake 20 min.'],
  prepMinutes: 10,
  cookMinutes: 20,
  photos: [],
  ...extra,
})

interface Populated {
  kv: KeyValueStore
  repo: ReturnType<typeof makeRepo>
  meDid: string
  friendDid: string
  friend: FriendRecord
  pairSecretB64: string
  recipeIds: string[]
  recipes: Record<string, Recipe>
  shelfUpdate: Uint8Array
}

/** Build a fully populated device: identity, friend, vault, share, shelf, received. */
async function populate(): Promise<Populated> {
  const kv = memoryStore()
  const repo = makeRepo()
  const me = await identityFromSeed(seed(1))
  await restoreIdentitySecret(u8ToBase64(me.secretKey), kv)
  const meDid = (await getOrCreateIdentity(kv)).did
  expect(meDid).toBe(me.did)
  setDisplayName('Test Cook', kv)

  const friendIdentity = await identityFromSeed(seed(2))
  // Fixed byte pattern as the pair secret — a synthetic fixture.
  const pairSecretB64 = u8ToBase64(new Uint8Array(32).fill(7))
  const pairId = await pairIdFor(pairSecretB64)
  const friend: FriendRecord = {
    did: friendIdentity.did,
    name: 'Test Friend',
    pairSecret: pairSecretB64,
    pairId,
    channelTag: channelTagFor(pairId, me.did, friendIdentity.did),
    signaling: 'wss://example.invalid/signaling',
    addedAt: FIXED_TS,
  }
  saveFriend(friend, kv)

  const index = await getOrCreateIndex(repo, kv)
  const r1 = await createRecipe(
    repo,
    index,
    sample('Shared Soup', { visibility: 'friends-only', photos: [PHOTO] }),
    { createdAt: FIXED_TS, updatedAt: FIXED_TS },
  )
  const r2 = await createRecipe(
    repo,
    index,
    sample('Private Pie', { prepMinutes: undefined, cookMinutes: undefined }),
    { createdAt: FIXED_TS, updatedAt: FIXED_TS },
  )
  const r3 = await createRecipe(repo, index, sample('Public Salad', { visibility: 'public' }), {
    createdAt: FIXED_TS,
    updatedAt: FIXED_TS,
  })
  // A local copy of a recipe the friend shared with me.
  const r4 = await createRecipe(repo, index, sample('Shared Soup (from friend)'), {
    createdAt: FIXED_TS,
    updatedAt: FIXED_TS,
  })
  const recipes: Record<string, Recipe> = {}
  for (const s of [r1, r2, r3, r4]) {
    const full = await getRecipe(repo, s.url)
    expect(full).not.toBeNull()
    recipes[s.id] = full!
  }

  // Vault: friends-only key for the shared recipe, authorized to the friend.
  const keyRec = await ensureRecipeKey(r1.id, kv)
  setKeyFriends(r1.id, [friend.did], kv)

  // P2P share record (host side) for the same recipe.
  saveShares(kv, [
    {
      recipeId: r1.id,
      room: roomForRecipe(r1.id),
      signaling: 'wss://example.invalid/signaling',
      role: 'host',
      secret: u8ToBase64(new Uint8Array(32).fill(9)),
    },
  ])

  // Received-shares mapping: the friend's recipe -> my local copy r4.
  saveReceivedMap(kv, {
    [`${friend.did}:00000000-0000-0000-0000-000000000001`]: {
      localId: r4.id,
      updatedAt: FIXED_TS,
    },
  })

  // Shelf doc: publish the shared recipe into the friend's channel.
  const shelfDoc = await getOrCreateDoc(repo, shelfGuidFor(friend))
  await publishShare(shelfDoc, me, 'Test Cook', recipes[r1.id], r1.id, keyRec, friend.did)
  const shelfUpdate = Y.encodeStateAsUpdate(shelfDoc)

  // Publications registry: the public recipe is live on the PDS.
  kv.setItem(
    PUBLICATIONS_KEY,
    JSON.stringify({
      [r3.id]: {
        did: ACCT_DID,
        uri: `at://${ACCT_DID}/kitchen.longtable.recipe/${r3.id}`,
        rkey: r3.id,
        cid: 'bafytestcid0000000000000000000000000000000000000000000000',
        pdsUrl: 'http://localhost:2583',
        updatedAt: FIXED_TS,
      },
    }),
  )
  // Secondary security state: a consumed invite, an interrupted
  // unfriend revocation, a TOFU device pin, and the received copy's
  // provenance (r4 came from the friend).
  markInviteUsed(friend.pairId, 'test-room-1', friend.did, kv)
  savePendingRevocations(kv, [
    {
      friendDid: friend.did,
      friend,
      recipeIds: [r1.id],
      completedRecipeIds: [],
      createdAt: FIXED_TS,
      lastAttemptAt: FIXED_TS,
      failures: {},
    },
  ])
  recordDevicePin(kv, ACCT_DID, friend.did)
  recordReceivedProvenance(
    r4.id,
    {
      ownerDid: friend.did,
      ownerName: 'Test Friend',
      recipeId: '00000000-0000-0000-0000-000000000001',
      receivedAt: FIXED_TS,
    },
    kv,
  )

  return {
    kv,
    repo,
    meDid: me.did,
    friendDid: friend.did,
    friend,
    pairSecretB64,
    recipeIds: [r1.id, r2.id, r3.id, r4.id],
    recipes,
    shelfUpdate,
  }
}

/** Assert a target store holds nothing restorable (fail-closed check). */
async function expectWiped(
  kv: KeyValueStore,
  repo: ReturnType<typeof makeRepo>,
): Promise<void> {
  expect(kv.getItem('longtable:identity-secret')).toBeNull()
  expect(listFriends(kv)).toEqual([])
  expect(loadVault(kv)).toEqual({})
  expect(listShares(kv)).toEqual([])
  expect(loadReceivedMap(kv)).toEqual({})
  const index = await getOrCreateIndex(repo, kv)
  expect(await listRecipes(index)).toEqual([])
}

describe('longtable-json export', () => {
  it('round-trips through the existing importer with byte-identical recipe content', async () => {
    const p = await populate()
    const exp = await collectExport(p.repo, p.kv)
    const text = serializeExport(exp)

    // The export parses as its own format, friends by name+DID only.
    const parsed = parseExport(text)
    expect(parsed.format).toBe('longtable-json')
    expect(parsed.version).toBe(1)
    expect(parsed.recipes).toHaveLength(4)
    expect(parsed.friends).toEqual([{ name: 'Test Friend', did: p.friendDid }])

    // Plaintext export must contain NO secret material (checked by
    // absence of the synthetic values, never printed).
    const vaultKey = loadVault(p.kv)[p.recipeIds[0]].key
    expect(text.includes(p.pairSecretB64)).toBe(false)
    expect(text.includes(vaultKey)).toBe(false)
    expect(text.includes(u8ToBase64((await identityFromSeed(seed(1))).secretKey))).toBe(false)

    // The export carries provenance: the received copy names its
    // owner, an own recipe is marked 'own'.
    const byId = new Map(parsed.recipes.map((r) => [r.id, r]))
    expect(byId.get(p.recipeIds[3])?.provenance).toBe('received')
    expect(byId.get(p.recipeIds[3])?.ownerDid).toBe(p.friendDid)
    expect(byId.get(p.recipeIds[0])?.provenance).toBe('own')

    // The REAL importer reads it back; validation normalizes it.
    const imported = await jsonImporter.import({ kind: 'text', text })
    expect(imported).toHaveLength(4)
    const importedByTitle = new Map(imported.map((r) => [r.title, r]))
    // The received copy carries its provenance and its export id
    // through the import.
    expect(importedByTitle.get('Shared Soup (from friend)')?.provenance?.ownerDid).toBe(
      p.friendDid,
    )
    expect(importedByTitle.get('Shared Soup (from friend)')?.sourceId).toBe(p.recipeIds[3])
    // The friends-only recipe comes back private, with a visible
    // warning — a JSON export carries no share keys.
    expect(importedByTitle.get('Shared Soup')?.visibility).toBeUndefined()
    expect(importedByTitle.get('Shared Soup')?.warnings?.length).toBeGreaterThan(0)
    const validated = imported.map((r, i) => validateImportedRecipe(r, 'longtable-json', i))
    const byTitle = new Map(validated.map((r) => [r.title, r]))
    for (const id of p.recipeIds) {
      const orig = p.recipes[id]
      const back = byTitle.get(orig.title)
      expect(back).toBeDefined()
      expect(back!.title).toBe(orig.title)
      expect(back!.ingredients).toEqual(orig.ingredients)
      expect(back!.steps).toEqual(orig.steps)
      expect(back!.photos).toEqual(orig.photos)
      expect(back!.prepMinutes).toBe(orig.prepMinutes)
      expect(back!.cookMinutes).toBe(orig.cookMinutes)
      // Friends-only downgrades to private on import (no vault key in
      // a JSON export); every other tier round-trips.
      expect(back!.visibility).toBe(
        orig.visibility === 'friends-only' ? undefined : orig.visibility,
      )
    }
  })

  it('rejects a file claiming another format version', () => {
    // L6: a newer version says so, instead of the generic rejection.
    expect(() =>
      parseExport(JSON.stringify({ format: 'longtable-json', version: 99, exportedAt: FIXED_TS, recipes: [], friends: [] })),
    ).toThrow(/newer version/)
    // A wrong format (not a newer version) still gets the generic rejection.
    expect(() =>
      parseExport(JSON.stringify({ format: 'longtable-json', version: 0, exportedAt: FIXED_TS, recipes: [], friends: [] })),
    ).toThrow(/not a longtable-json v1 export/)
  })
})

describe('encrypted backup', () => {
  it('records Argon2id MODERATE parameters in the file', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)
    const file = JSON.parse(fileText) as Record<string, unknown>
    expect(file.format).toBe('longtable-backup')
    expect(file.version).toBe(1)
    expect(file.kdf).toBe('argon2id')
    expect(file.opsLimit).toBe(3)
    expect(file.memLimit).toBe(256 * 1024 * 1024)
    // Salt / nonce lengths only (never their values).
    expect(base64ToU8(file.salt as string).length).toBe(16)
    expect(base64ToU8(file.nonce as string).length).toBe(24)
    expect(file.ciphertext).toBeTruthy()
  })

  it('a backup made by a newer version says so instead of "not a backup" (L6)', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)
    const file = JSON.parse(fileText) as Record<string, unknown>
    file.version = 2
    await expect(decryptBackupFile(JSON.stringify(file), PASS)).rejects.toThrow(/newer version/)
  })

  it('restores identical state after a full wipe (DID, recipes, friends, vault, shares, shelves)', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)

    // Wipe: a brand-new device (fresh kv + fresh repo namespace).
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    const report = await restoreBackup(repo2, kv2, fileText, PASS)
    expect(report.did).toBe(p.meDid)
    expect(report.recipes).toBe(4)
    expect(report.friends).toBe(1)
    expect(report.shares).toBe(1)
    expect(report.vaultEntries).toBe(1)
    expect(report.shelves).toBe(1)
    expect(report.publications).toBe(1)
    expect(report.usedInvites).toBe(1)
    expect(report.pendingRevocations).toBe(1)
    expect(report.devicePins).toBe(1)
    expect(report.provenance).toBe(1)
    expect(report.droppedShares).toBe(0)
    expect(report.droppedReceived).toBe(0)
    expect(report.droppedPublications).toBe(0)

    // Identity: the DID survives (the whole point of the backup).
    expect((await getOrCreateIdentity(kv2)).did).toBe(p.meDid)
    expect(getDisplayName(kv2)).toBe('Test Cook')

    // Recipes: same ids, same full content (incl. timestamps + photos).
    const index2 = await getOrCreateIndex(repo2, kv2)
    const listed = await listRecipes(index2)
    expect(listed.map((s) => s.id).sort()).toEqual([...p.recipeIds].sort())
    for (const id of p.recipeIds) {
      const back = await getRecipe(repo2, listed.find((s) => s.id === id)!.url)
      expect(back).toEqual(p.recipes[id])
    }

    // Friends, vault, shares, received mapping: identical.
    expect(listFriends(kv2)).toEqual(listFriends(p.kv))
    expect(loadVault(kv2)).toEqual(loadVault(p.kv))
    expect(listShares(kv2)).toEqual(listShares(p.kv))
    expect(loadReceivedMap(kv2)).toEqual(loadReceivedMap(p.kv))

    // Publications registry + secondary security state: identical.
    expect(loadPublications(kv2)).toEqual(loadPublications(p.kv))
    expect(loadUsedInvites(kv2)).toEqual(loadUsedInvites(p.kv))
    expect(loadPendingRevocations(kv2)).toEqual(loadPendingRevocations(p.kv))
    expect(loadDevicePins(kv2)).toEqual(loadDevicePins(p.kv))
    expect(loadProvenance(kv2)).toEqual(loadProvenance(p.kv))

    // Shelf doc: identical state — the manifest, payload, and envelope
    // are all present and byte-identical to the backed-up doc.
    const shelf2 = await getOrCreateDoc(repo2, shelfGuidFor(p.friend))
    expect(Y.encodeStateAsUpdate(shelf2)).toEqual(p.shelfUpdate)
    const manifest = readManifest(shelf2, p.meDid)
    expect(manifest).not.toBeNull()
    expect(manifest!.shares).toHaveLength(1)
    const payload = readPayload(shelf2, p.recipeIds[0])
    expect(payload).not.toBeNull()
    expect(readEnvelope(shelf2, p.recipeIds[0], p.friendDid)).not.toBeNull()
  })

  it('lets the friend still decrypt the restored friends-only share', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    await restoreBackup(repo2, kv2, fileText, PASS)

    // The friend's side, after restore: their identity opens the
    // restored envelope and decrypts the restored payload.
    const friendIdentity = await identityFromSeed(seed(2))
    const shelf2 = await getOrCreateDoc(repo2, shelfGuidFor(p.friend))
    const { received, failures } = await processChannel(shelf2, friendIdentity)
    expect(failures).toEqual([])
    expect(received).toHaveLength(1)
    expect(received[0].recipe.title).toBe('Shared Soup')
    expect(received[0].recipe.photos).toEqual([PHOTO])
  })

  it('wrong passphrase fails closed with a clear error and no partial import', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)

    const kv2 = memoryStore()
    const repo2 = makeRepo()
    await expect(restoreBackup(repo2, kv2, fileText, WRONG_PASS)).rejects.toThrow(
      /passphrase was wrong/,
    )
    await expectWiped(kv2, repo2)
  })

  it('corrupt and truncated backups fail closed with no partial import', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)
    const file = JSON.parse(fileText) as { ciphertext: string }

    // Truncated ciphertext.
    const truncated = JSON.stringify({ ...JSON.parse(fileText), ciphertext: file.ciphertext.slice(0, 24) })
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    await expect(restoreBackup(repo2, kv2, truncated, PASS)).rejects.toThrow(BackupError)
    await expectWiped(kv2, repo2)

    // One flipped character mid-ciphertext (MAC failure).
    const chars = file.ciphertext.split('')
    chars[10] = chars[10] === 'A' ? 'B' : 'A'
    const flipped = JSON.stringify({ ...JSON.parse(fileText), ciphertext: chars.join('') })
    const kv3 = memoryStore()
    const repo3 = makeRepo()
    await expect(restoreBackup(repo3, kv3, flipped, PASS)).rejects.toThrow(/passphrase was wrong/)
    await expectWiped(kv3, repo3)

    // Not JSON at all.
    const kv4 = memoryStore()
    const repo4 = makeRepo()
    await expect(restoreBackup(repo4, kv4, 'this is not json', PASS)).rejects.toThrow(BackupError)
    await expectWiped(kv4, repo4)
  })

  it('tampered inner payload (valid encryption, DID mismatch) fails closed', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)

    // Re-encrypt a payload whose DID no longer matches its key: the MAC
    // passes, so only the validator can catch this — before any write.
    const decrypted = await decryptBackupFile(fileText, PASS)
    const other = await identityFromSeed(seed(3))
    const tampered = { ...decrypted, identity: { ...decrypted.identity, did: other.did } }
    await expect(validateBackupPlaintext(tampered)).rejects.toThrow(/does not match its DID/)
    const tamperedFile = await createEncryptedBackup(tampered, PASS)

    const kv2 = memoryStore()
    const repo2 = makeRepo()
    await expect(restoreBackup(repo2, kv2, tamperedFile, PASS)).rejects.toThrow(
      /does not match its DID/,
    )
    await expectWiped(kv2, repo2)
  })

  it('restore replaces existing state instead of merging', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)

    // A different device state: another identity, another recipe, another friend.
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    const other = await identityFromSeed(seed(9))
    await restoreIdentitySecret(u8ToBase64(other.secretKey), kv2)
    const index2 = await getOrCreateIndex(repo2, kv2)
    await createRecipe(repo2, index2, sample('Old Recipe'))
    saveFriend(
      {
        did: (await identityFromSeed(seed(8))).did,
        name: 'Old Friend',
        pairSecret: u8ToBase64(new Uint8Array(32).fill(3)),
        pairId: await pairIdFor(u8ToBase64(new Uint8Array(32).fill(3))),
        signaling: 'wss://example.invalid/signaling',
        addedAt: FIXED_TS,
      },
      kv2,
    )

    await restoreBackup(repo2, kv2, fileText, PASS)
    expect((await getOrCreateIdentity(kv2)).did).toBe(p.meDid)
    const listed = await listRecipes(await getOrCreateIndex(repo2, kv2))
    expect(listed.map((s) => s.id).sort()).toEqual([...p.recipeIds].sort())
    expect(listed.some((s) => s.title === 'Old Recipe')).toBe(false)
    expect(listFriends(kv2).map((f) => f.name)).toEqual(['Test Friend'])
  })

  it('refuses a short passphrase at create time', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    await expect(createEncryptedBackup(plain, 'short')).rejects.toThrow(/at least 12 characters/)
    await expect(createEncryptedBackup(plain, 'short-pass')).rejects.toThrow(
      /at least 12 characters/,
    )
  })

  it('refuses a common passphrase at create time', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    await expect(createEncryptedBackup(plain, 'password1234')).rejects.toThrow(/commonly used/)
  })

  it('rejects KDF settings outside the sane bounds', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)
    const parsed = JSON.parse(fileText) as Record<string, unknown>
    // A crafted file demanding a 4 GiB derivation must fail before deriving.
    const hostile = JSON.stringify({ ...parsed, memLimit: 4 * 1024 * 1024 * 1024 })
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    await expect(restoreBackup(repo2, kv2, hostile, PASS)).rejects.toThrow(/out of range/)
    await expectWiped(kv2, repo2)
    // opsLimit 5 and memLimit 1 GiB are above the new caps too (the app
    // only ever writes MODERATE: ops 3, 256 MiB).
    const hostileOps = JSON.stringify({ ...parsed, opsLimit: 5 })
    const kv3 = memoryStore()
    const repo3 = makeRepo()
    await expect(restoreBackup(repo3, kv3, hostileOps, PASS)).rejects.toThrow(/out of range/)
    await expectWiped(kv3, repo3)
    const hostileMem = JSON.stringify({ ...parsed, memLimit: 1024 * 1024 * 1024 })
    const kv4 = memoryStore()
    const repo4 = makeRepo()
    await expect(restoreBackup(repo4, kv4, hostileMem, PASS)).rejects.toThrow(/out of range/)
    await expectWiped(kv4, repo4)
  })

  it('restores the publications registry, so a signed-out delete of a public recipe is still refused', async () => {
    // No publishing session on the fresh device: the secret store is a
    // blank fake backend, so loadSession() is null.
    resetSecretStoreForTests(new FakeBackend(), stubLocal())
    expect(loadSession()).toBeNull()
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    await restoreBackup(repo2, kv2, fileText, PASS)

    // The registry survived the restore with the same record.
    const pubs = loadPublications(kv2)
    expect(Object.keys(pubs)).toEqual([p.recipeIds[2]])
    expect(pubs[p.recipeIds[2]].pdsUrl).toBe('http://localhost:2583')

    // Signed out, the delete of the restored public recipe is refused
    // before anything moves — and the recipe is still there.
    await expect(
      performDeleteFlow(p.recipeIds[2], { identity: null, publicationsKv: kv2 }),
    ).rejects.toBeInstanceOf(PublicCopyLiveError)
    const listed = await listRecipes(await getOrCreateIndex(repo2, kv2))
    expect(listed.some((s) => s.id === p.recipeIds[2])).toBe(true)
  })

  it('a v0.3.0-format backup (no new fields) still restores', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    // Strip every field the 2026-11-28 wave added: a v0.3.0-format
    // backup, as the old app wrote it.
    const oldPlain: BackupPlaintextV1 = {
      format: plain.format,
      version: plain.version,
      exportedAt: plain.exportedAt,
      displayName: plain.displayName,
      identity: plain.identity,
      friends: plain.friends,
      vault: plain.vault,
      shares: plain.shares,
      received: plain.received,
      recipes: plain.recipes,
      shelves: plain.shelves,
    }
    const fileText = await createEncryptedBackup(oldPlain, PASS)
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    const report = await restoreBackup(repo2, kv2, fileText, PASS)
    expect(report.did).toBe(p.meDid)
    expect(report.recipes).toBe(4)
    expect(report.friends).toBe(1)
    // The new stores were absent from the backup and absent on the
    // fresh device: restore leaves them untouched (empty), it does
    // not fail on the missing fields.
    expect(loadPublications(kv2)).toEqual({})
    expect(loadUsedInvites(kv2)).toEqual([])
    expect(loadPendingRevocations(kv2)).toEqual([])
    expect(loadDevicePins(kv2)).toEqual({})
    // Provenance is rebuilt from the received-shares mapping itself:
    // saveReceivedMap backfills any entry without provenance, so the
    // old-format restore still marks the received copy as not-ours.
    const prov2 = loadProvenance(kv2)
    expect(Object.keys(prov2)).toEqual([p.recipeIds[3]])
    expect(prov2[p.recipeIds[3]].ownerDid).toBe(p.friendDid)
    expect(prov2[p.recipeIds[3]].recipeId).toBe('00000000-0000-0000-0000-000000000001')
    expect(prov2[p.recipeIds[3]].ownerName).toBe('Test Friend')
    // Core state identical.
    expect(listFriends(kv2)).toEqual(listFriends(p.kv))
    expect(loadVault(kv2)).toEqual(loadVault(p.kv))
    const listed = await listRecipes(await getOrCreateIndex(repo2, kv2))
    expect(listed.map((s) => s.id).sort()).toEqual([...p.recipeIds].sort())
  })

  // F5 (2026-12-31 review): this test runs ~6 Argon2id MODERATE
  // derivations (create + decrypt + 2x create/restore), measured at
  // 68-96% of the default 5s budget unloaded — it flakes under load
  // without asserting anything weaker. The production KDF params
  // are part of what it exercises, so the margin fix is the
  // timeout, not cheaper test params.
  it('a manifest that disagrees with the recipes is refused before the wipe', { timeout: 30_000 }, async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)
    const decrypted = await decryptBackupFile(fileText, PASS)
    expect(decrypted.manifest?.recipeCount).toBe(4)
    expect(decrypted.manifest?.recipeIndexChecksum).toBe(
      recipeIndexChecksum(p.recipeIds),
    )

    // Count lie: the manifest says 3, the backup holds 4.
    const wrongCount = {
      ...decrypted,
      manifest: { ...decrypted.manifest!, recipeCount: 3 },
    }
    const wrongCountFile = await createEncryptedBackup(wrongCount, PASS)
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    await expect(restoreBackup(repo2, kv2, wrongCountFile, PASS)).rejects.toThrow(
      /manifest lists 3 recipes/,
    )
    await expectWiped(kv2, repo2)

    // Checksum lie: the count is right, the ids are not.
    const wrongSum = {
      ...decrypted,
      manifest: { ...decrypted.manifest!, recipeIndexChecksum: '0000000000000000' },
    }
    const wrongSumFile = await createEncryptedBackup(wrongSum, PASS)
    const kv3 = memoryStore()
    const repo3 = makeRepo()
    await expect(restoreBackup(repo3, kv3, wrongSumFile, PASS)).rejects.toThrow(
      /checksum does not match/,
    )
    await expectWiped(kv3, repo3)
  })

  it('unreadable recipes refuse a backup and an export', async () => {
    const p = await populate()
    // Break one recipe's document without touching the index: the index
    // still lists it, but its document holds no recipe.
    const index = await getOrCreateIndex(p.repo, p.kv)
    const target = p.recipeIds[1]
    const targetUrl = (await listRecipes(index)).find((s) => s.id === target)!.url
    const doc = await getOrCreateDoc(p.repo, target)
    doc.transact(() => {
      doc.getMap(RECIPE_MAP).delete('title')
    })
    expect(await getRecipe(p.repo, targetUrl)).toBeNull()
    await expect(
      collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv)),
    ).rejects.toThrow(/could not be read/)
    await expect(collectExport(p.repo, p.kv)).rejects.toThrow(/could not be read/)
  })

  it('a write-phase failure rolls back to the pre-restore state', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)

    // A different device state: another identity, another recipe, another friend.
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    const other = await identityFromSeed(seed(9))
    await restoreIdentitySecret(u8ToBase64(other.secretKey), kv2)
    const index2 = await getOrCreateIndex(repo2, kv2)
    await createRecipe(repo2, index2, sample('Old Recipe'))
    saveFriend(
      {
        did: (await identityFromSeed(seed(8))).did,
        name: 'Old Friend',
        pairSecret: u8ToBase64(new Uint8Array(32).fill(3)),
        pairId: await pairIdFor(u8ToBase64(new Uint8Array(32).fill(3))),
        signaling: 'wss://example.invalid/signaling',
        addedAt: FIXED_TS,
      },
      kv2,
    )

    // The identity write is the first write of the write phase: make
    // that single setItem throw, so the wipe has already happened when
    // the failure lands — exactly the case that used to destroy data.
    // The wrapper throws exactly once; the rollback's own writes go
    // through the same wrapper and succeed.
    let identityWrites = 0
    const failingKv: ReturnType<typeof memoryStore> = {
      getItem: (k) => kv2.getItem(k),
      setItem: (k, v) => {
        if (k === 'longtable:identity-secret' && ++identityWrites === 1) {
          throw new Error('simulated Keystore failure')
        }
        kv2.setItem(k, v)
      },
      removeItem: (k) => kv2.removeItem(k),
    }
    await expect(restoreBackup(repo2, failingKv, fileText, PASS)).rejects.toThrow(
      /previous data was put back/,
    )
    // Pre-restore state, intact: the old identity, recipe, and friend.
    expect((await getOrCreateIdentity(kv2)).did).toBe(other.did)
    const listed = await listRecipes(await getOrCreateIndex(repo2, kv2))
    expect(listed.map((s) => s.title)).toEqual(['Old Recipe'])
    expect(listFriends(kv2).map((f) => f.name)).toEqual(['Old Friend'])
    // And none of the backup's recipes leaked through.
    expect(listed.some((s) => p.recipeIds.includes(s.id))).toBe(false)
  })

  it('a seed that derives a different pubkey than the stored half is refused', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)
    const decrypted = await decryptBackupFile(fileText, PASS)
    // Craft seed || attackerPubkey: the DID matches the attacker half,
    // but the seed derives the original pubkey.
    const attacker = await identityFromSeed(seed(2))
    const craftedSecret = new Uint8Array(64)
    craftedSecret.set((await identityFromSeed(seed(1))).secretKey.slice(0, 32), 0)
    craftedSecret.set(attacker.publicKey, 32)
    const crafted = {
      ...decrypted,
      identity: {
        did: didFromPublicKey(attacker.publicKey),
        secretKey: u8ToBase64(craftedSecret),
      },
    }
    await expect(validateBackupPlaintext(crafted)).rejects.toThrow(/does not match its DID/)
    const craftedFile = await createEncryptedBackup(crafted, PASS)
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    await expect(restoreBackup(repo2, kv2, craftedFile, PASS)).rejects.toThrow(
      /does not match its DID/,
    )
    await expectWiped(kv2, repo2)
  })

  it('oversized backup files and entry counts are refused', async () => {
    const p = await populate()
    const plain = await collectBackup(p.repo, p.kv, await getOrCreateIdentity(p.kv))
    const fileText = await createEncryptedBackup(plain, PASS)
    // 51 MB of trailing whitespace: JSON.parse would accept it, so only
    // the size cap can refuse it — before any derive.
    const padded = fileText + ' '.repeat(51 * 1024 * 1024)
    const kv2 = memoryStore()
    const repo2 = makeRepo()
    await expect(restoreBackup(repo2, kv2, padded, PASS)).rejects.toThrow(/too large/)
    await expectWiped(kv2, repo2)
    // 10,001 recipes: the count cap fires before any per-recipe work.
    const decrypted = await decryptBackupFile(fileText, PASS)
    const bloated = {
      ...decrypted,
      recipes: Array.from({ length: 10_001 }, () => ({})),
    }
    const bloatedFile = await createEncryptedBackup(
      bloated as unknown as BackupPlaintextV1,
      PASS,
    )
    const kv3 = memoryStore()
    const repo3 = makeRepo()
    await expect(restoreBackup(repo3, kv3, bloatedFile, PASS)).rejects.toThrow(
      /too many recipes/,
    )
    await expectWiped(kv3, repo3)
  })
})
