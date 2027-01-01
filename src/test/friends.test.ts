/**
 * Friends-only sharing unit tests.
 *
 * Two (then three) identities exchange shelf-doc state the way y-webrtc
 * would (encodeStateAsUpdate/applyUpdate between plain Y.Docs — no
 * network). Covers: key wrap/unwrap, manifest signing + tamper failure,
 * publish → friend decrypts, stranger decrypts NOTHING (explicit failure),
 * re-key after revocation (stale key and missing envelope both fail),
 * and the visibility field round-trip in the recipe store.
 */
import 'fake-indexeddb/auto'
import * as Y from 'yjs'
import { describe, expect, it } from 'vitest'
import {
  identityFromSeed,
  signDetached,
  verifyDetached,
  type Identity,
} from '../identity/identity'
import { u8ToBase64, utf8ToU8 } from '../identity/codec'
import {
  decryptRecipePayload,
  dropRecipeKey,
  ensureRecipeKey,
  getRecipeKey,
  processChannel,
  publishShare,
  readEnvelope,
  readManifest,
  readPayload,
  rotateRecipeKey,
  unwrapKey,
  verifyManifest,
} from '../friends/shelf'
import {
  createFriendInvite,
  getFriend,
  helloMessage,
  INVITE_TTL_MS,
  isInviteUsed,
  listFriends,
  loadUsedInvites,
  markInviteUsed,
  pairIdFor,
  parseFriendInvite,
  removeFriend,
  saveFriend,
  USED_INVITES_KEY,
  type FriendRecord,
} from '../friends/friends'
import { createRepo } from '../store/repo'
import {
  createRecipe,
  getOrCreateIndex,
  getRecipe,
  memoryStore,
  updateRecipe,
} from '../store/recipes'
import type { Recipe } from '../types'

const seed = (n: number) => new Uint8Array(32).fill(n)

function syncDocs(a: Y.Doc, b: Y.Doc): void {
  const ua = Y.encodeStateAsUpdate(a)
  const ub = Y.encodeStateAsUpdate(b)
  Y.applyUpdate(b, ua)
  Y.applyUpdate(a, ub)
}

const RECIPE: Recipe = {
  title: 'Secret Soup',
  ingredients: ['1 onion', '2 cloves garlic'],
  steps: ['Chop.', 'Simmer 20 minutes.'],
  prepMinutes: 5,
  cookMinutes: 20,
  photos: [],
  createdAt: '2026-10-12T00:00:00.000Z',
  updatedAt: '2026-10-12T00:00:00.000Z',
  visibility: 'friends-only',
}
const RECIPE_ID = 'recipe-0001'

describe('friend records + invites', () => {
  it('saves, lists, and removes friends', () => {
    const kv = memoryStore()
    const rec: FriendRecord = {
      did: 'did:key:z6MkFriend',
      name: 'Fay',
      pairSecret: 'AAAA',
      pairId: 'ab'.repeat(32),
      signaling: 'wss://example:4444',
      addedAt: '2026-10-12T00:00:00.000Z',
    }
    saveFriend(rec, kv)
    expect(listFriends(kv)).toHaveLength(1)
    expect(getFriend(rec.did, kv)?.name).toBe('Fay')
    removeFriend(rec.did, kv)
    expect(listFriends(kv)).toHaveLength(0)
  })

  it('pairId derivation is deterministic and invite round-trips', async () => {
    // Regression: pairIdFor must only use libsodium functions present in
    // the standard wrappers build (crypto_hash_sha256 is sumo-only and
    // crashed pairing on device while unit tests stayed green).
    const secret = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    const a = await pairIdFor(secret)
    const b = await pairIdFor(secret)
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)

    const me = await identityFromSeed(seed(7))
    const invite = await createFriendInvite(me, 'Olga')
    const parsed = parseFriendInvite(JSON.stringify(invite))
    expect(parsed.did).toBe(me.did)
    expect(parsed.room).toMatch(/^longtable-pair-[0-9a-f]{32}$/) // L7: 128-bit room
    // Both sides derive the same pairId from the invite's secret.
    expect(await pairIdFor(parsed.pairSecret)).toBe(await pairIdFor(invite.pairSecret))
  })

  it('rejects malformed invites', () => {
    expect(() => parseFriendInvite('not json')).toThrow()
    expect(() => parseFriendInvite('{"v":1}')).toThrow()
    expect(() =>
      parseFriendInvite(
        JSON.stringify({ v: 2, kind: 'friend', did: 'did:plc:nope' }),
      ),
    ).toThrow()
  })
})

describe('pairing hello (v2)', () => {
  const ROOM = 'longtable-pair-0123456789abcdef'
  const SECRET_A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const SECRET_B = u8ToBase64(new Uint8Array(32).fill(3))

  it('hello message is the exact v2 string binding room, did, and pair-secret hash', async () => {
    const me = await identityFromSeed(seed(9))
    const pairId = await pairIdFor(SECRET_A)
    const msg = helloMessage(ROOM, me.did, pairId)
    expect(new TextDecoder().decode(msg)).toBe(
      `longtable-pair:v2:${ROOM}:${me.did}:${pairId}`,
    )
  })

  it('a hello verifies only under the same pair secret — never under v1 or another secret', async () => {
    const me = await identityFromSeed(seed(10))
    const pairIdA = await pairIdFor(SECRET_A)
    const sig = await signDetached(me, helloMessage(ROOM, me.did, pairIdA))
    // The genuine pairing partner (same invite, same secret) accepts.
    expect(
      await verifyDetached(me.did, helloMessage(ROOM, me.did, pairIdA), sig),
    ).toBe(true)
    // A racer who saw the room name but never held the invite: their pairId
    // differs, so the real hello does not verify for them — and any hello
    // THEY sign cannot verify against the inviter's pairId either.
    const pairIdB = await pairIdFor(SECRET_B)
    expect(pairIdB).not.toBe(pairIdA)
    expect(
      await verifyDetached(me.did, helloMessage(ROOM, me.did, pairIdB), sig),
    ).toBe(false)
    // The pre-v2 message shape no longer verifies.
    expect(
      await verifyDetached(
        me.did,
        utf8ToU8(`longtable-pair:${ROOM}:${me.did}`),
        sig,
      ),
    ).toBe(false)
  })
})

describe('shelf sharing', () => {
  it('friend decrypts; stranger with the same bytes decrypts nothing', async () => {
    const owner = await identityFromSeed(seed(11))
    const friend = await identityFromSeed(seed(22))
    const stranger = await identityFromSeed(seed(33))
    const kv = memoryStore()

    const ownerDoc = new Y.Doc()
    const keyRec = await ensureRecipeKey(RECIPE_ID, kv)
    await publishShare(ownerDoc, owner, 'Olga', RECIPE, RECIPE_ID, keyRec, friend.did)

    // Friend's replica of the shelf, synced from the owner's bytes.
    const friendDoc = new Y.Doc()
    syncDocs(ownerDoc, friendDoc)
    const asFriend = await processChannel(friendDoc, friend)
    expect(asFriend.failures).toEqual([])
    expect(asFriend.received).toHaveLength(1)
    expect(asFriend.received[0].recipe.title).toBe('Secret Soup')
    expect(asFriend.received[0].recipe.ingredients).toEqual(RECIPE.ingredients)

    // Stranger gets the very same doc bytes ("captured traffic").
    const strangerDoc = new Y.Doc()
    syncDocs(ownerDoc, strangerDoc)
    const asStranger = await processChannel(strangerDoc, stranger)
    expect(asStranger.received).toEqual([])
    expect(asStranger.failures.length).toBeGreaterThan(0)
    expect(asStranger.failures[0].reason).toMatch(/no key envelope/)

    // And the raw envelope itself refuses the stranger's key directly.
    const envelope = readEnvelope(strangerDoc, RECIPE_ID, friend.did)
    expect(envelope).not.toBeNull()
    await expect(unwrapKey(stranger, envelope!.sealedKey)).rejects.toThrow()
    // But opens cleanly for the friend it was sealed to.
    await expect(unwrapKey(friend, envelope!.sealedKey)).resolves.toBe(keyRec.key)
  })

  it('manifest tampering fails signature verification', async () => {
    const owner = await identityFromSeed(seed(11))
    const friend = await identityFromSeed(seed(22))
    const kv = memoryStore()
    const doc = new Y.Doc()
    const keyRec = await ensureRecipeKey(RECIPE_ID, kv)
    await publishShare(doc, owner, 'Olga', RECIPE, RECIPE_ID, keyRec, friend.did)

    const manifest = readManifest(doc, owner.did)
    expect(manifest).not.toBeNull()
    expect(await verifyManifest(manifest!)).toBe(true)

    // Attacker rewrites the manifest (name + a share they invented).
    const forged = { ...manifest!, name: 'Mallory' }
    doc.transact(() => {
      doc.getMap('shelf').set(`manifest:${owner.did}`, JSON.stringify(forged))
    })
    expect(await verifyManifest(readManifest(doc, owner.did)!)).toBe(false)
    const res = await processChannel(doc, friend)
    expect(res.received).toEqual([])
    expect(res.failures[0].reason).toMatch(/signature/)
  })

  it('re-key: revoked friend cannot read new versions; remaining friend can', async () => {
    const owner = await identityFromSeed(seed(11))
    const fay = await identityFromSeed(seed(22)) // will be revoked
    const gus = await identityFromSeed(seed(44)) // stays authorized
    const kv = memoryStore()

    // v1 shared to Fay via her channel.
    const fayDoc = new Y.Doc()
    const keyV1 = await ensureRecipeKey(RECIPE_ID, kv)
    await publishShare(fayDoc, owner, 'Olga', RECIPE, RECIPE_ID, keyV1, fay.did)
    const fayReplica = new Y.Doc()
    syncDocs(fayDoc, fayReplica)
    expect((await processChannel(fayReplica, fay)).received).toHaveLength(1)

    // Owner edits the recipe and re-keys with only Gus authorized.
    const v2: Recipe = { ...RECIPE, title: 'Secret Soup v2', updatedAt: '2026-10-12T01:00:00.000Z' }
    const keyV2 = await rotateRecipeKey(RECIPE_ID, [gus.did], kv)
    expect(keyV2.version).toBe(2)
    expect(keyV2.key).not.toBe(keyV1.key)

    // New "traffic": v2 payload published for Gus (in Gus's channel).
    const gusDoc = new Y.Doc()
    await publishShare(gusDoc, owner, 'Olga', v2, RECIPE_ID, keyV2, gus.did)

    // Fay captures Gus's channel bytes — she cannot read v2.
    const fayCapture = new Y.Doc()
    syncDocs(gusDoc, fayCapture)
    const fayAttempt = await processChannel(fayCapture, fay)
    expect(fayAttempt.received).toEqual([])
    expect(fayAttempt.failures[0].reason).toMatch(/no key envelope/)

    // Fay's stale v1 key cannot decrypt the v2 ciphertext directly either.
    const payloadV2 = readPayload(gusDoc, RECIPE_ID)
    expect(payloadV2).not.toBeNull()
    await expect(
      decryptRecipePayload(keyV1.key, payloadV2!.ciphertext),
    ).rejects.toThrow()

    // Gus reads v2 fine.
    const gusReplica = new Y.Doc()
    syncDocs(gusDoc, gusReplica)
    const gusResult = await processChannel(gusReplica, gus)
    expect(gusResult.failures).toEqual([])
    expect(gusResult.received).toHaveLength(1)
    expect(gusResult.received[0].recipe.title).toBe('Secret Soup v2')
  })

  it('vault: ensure/rotate/drop lifecycle persists', async () => {
    const kv = memoryStore()
    const v1 = await ensureRecipeKey('r-x', kv)
    expect(v1.version).toBe(1)
    expect((await ensureRecipeKey('r-x', kv)).keyId).toBe(v1.keyId)
    const v2 = await rotateRecipeKey('r-x', ['did:key:z6MkA'], kv)
    expect(v2.version).toBe(2)
    expect(getRecipeKey('r-x', kv)?.friends).toEqual(['did:key:z6MkA'])
    dropRecipeKey('r-x', kv)
    expect(getRecipeKey('r-x', kv)).toBeUndefined()
  })
})

describe('recipe visibility field', () => {
  it('round-trips through the store and defaults to private', async () => {
    const repo = createRepo('longtable-vis-test')
    const kv = memoryStore()
    const index = await getOrCreateIndex(repo, kv)
    const summary = await createRecipe(repo, index, {
      title: 'Visible',
      ingredients: [],
      steps: [],
      photos: [],
      visibility: 'friends-only',
    })
    const loaded = await getRecipe(repo, summary.url)
    expect(loaded?.visibility).toBe('friends-only')

    await updateRecipe(repo, index, summary.id, { visibility: 'private' })
    const back = await getRecipe(repo, summary.url)
    expect(back?.visibility).toBeUndefined()

    const plain = await createRecipe(repo, index, {
      title: 'Plain',
      ingredients: [],
      steps: [],
      photos: [],
    })
    expect((await getRecipe(repo, plain.url))?.visibility).toBeUndefined()
  })
})

export type { Identity }

describe('used invites (N-L7)', () => {
  it('markInviteUsed prunes entries older than the invite TTL', () => {
    const kv = memoryStore()
    const staleAt = new Date(Date.now() - INVITE_TTL_MS - 60 * 60 * 1000).toISOString()
    kv.setItem(
      USED_INVITES_KEY,
      JSON.stringify([
        { pairId: 'old', room: 'r1', peerDid: 'did:plc:old', usedAt: staleAt },
        { pairId: 'fresh', room: 'r2', peerDid: 'did:plc:fresh', usedAt: new Date().toISOString() },
      ]),
    )
    markInviteUsed('new', 'r3', 'did:plc:new', kv)
    const kept = loadUsedInvites(kv)
    expect(kept.map((u) => u.pairId).sort()).toEqual(['fresh', 'new'])
    // The stale invite is gone from the list, and it cannot be
    // replayed anyway: the invite itself expired with it (24h TTL).
    expect(isInviteUsed('old', 'r1', kv)).toBe(false)
    expect(isInviteUsed('fresh', 'r2', kv)).toBe(true)
  })

  it('marking an already-used invite still prunes stale entries', () => {
    const kv = memoryStore()
    const staleAt = new Date(Date.now() - INVITE_TTL_MS - 60 * 60 * 1000).toISOString()
    kv.setItem(
      USED_INVITES_KEY,
      JSON.stringify([
        { pairId: 'old', room: 'r1', peerDid: 'did:plc:old', usedAt: staleAt },
        { pairId: 'fresh', room: 'r2', peerDid: 'did:plc:fresh', usedAt: new Date().toISOString() },
      ]),
    )
    markInviteUsed('fresh', 'r2', 'did:plc:fresh', kv)
    expect(loadUsedInvites(kv).map((u) => u.pairId)).toEqual(['fresh'])
  })
})
