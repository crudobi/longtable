/**
 * Wave 5 provenance cluster (2026-11-28 review round).
 *
 * Covers, per finding:
 * - H5 (P2P provenance) — the join/share/publish refusal is in
 *   share.test.ts (the y-webrtc mock lives there); this file covers
 *   the friends-channel side below.
 * - rel NEW-M1: friends-only concurrent edits — the import compares
 *   against the LOCAL doc's updatedAt (a newer local edit survives
 *   an older owner import), and the descriptive fields
 *   (description/recipeYield/tags/author/sourceUrl) sync instead of
 *   staying local-only.
 * - sec N-M2: a failed per-recipe de-authorization persists a pending
 *   de-authorization (reusing the pending-revocation record), the
 *   startup sweep resumes it, and while it is pending the sweep and
 *   the republish path treat the friend as unauthorized — no
 *   re-share of the old-key payload to them.
 * - rel NEW-M2: the startup reconcile backfills the index title +
 *   updatedAt from the document.
 * - rel NEW-L22: the tombstone notice names QR guests keeping copies.
 * - sec L-NEW-10: the detail view shows a persistent
 *   friends-shares-live line when the vault's authorized-friend set
 *   for the recipe is non-empty — rendered in
 *   wave5-provenance-ui.test.ts (jsdom), since libsodium's typed-array
 *   checks reject jsdom-realm Uint8Arrays (see below).
 *
 * y-webrtc is mocked with a recording fake (no network), as in
 * share.test.ts. This file runs under node (no jsdom pragma):
 * libsodium's crypto_secretbox_easy rejects Uint8Arrays created in
 * jsdom's realm, so the shelf-crypto tests cannot run under jsdom.
 */
import 'fake-indexeddb/auto'
import * as Y from 'yjs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('y-webrtc', () => ({
  WebrtcProvider: class {
    awareness = { getStates: () => new Map() }
    constructor() {}
    destroy() {}
  },
}))

import { identityFromSeed } from '../identity/identity'
import {
  disconnectAllFriendChannels,
  getChannelDoc,
  getFriend,
  hasFriendChannelProvider,
  listFriends,
  removeFriend,
  saveFriend,
  type FriendRecord,
} from '../friends/friends'
import {
  ensureRecipeKey,
  getRecipeKey,
  publishShare,
  readPayload,
} from '../friends/shelf'
import {
  importChannelDoc,
  loadPendingRevocations,
  shareRecipeWithFriends,
  sweepFriendsOnlyShares,
  type ReceivedMapping,
} from '../friends/service'
import { getRecipeProvenance } from '../friends/provenance'
import { destroyAllShareProviders } from '../p2p/share'
import { createRepo, getOrCreateDoc } from '../store/repo'
import {
  RECIPE_MAP,
  createRecipe,
  getOrCreateIndex,
  getRecipe,
  listRecipes,
  memoryStore,
  reconcileIndexOrphans,
  updateRecipe,
} from '../store/recipes'
import { TOMBSTONE_NOTICE } from '../recipeFlows'
import type { Recipe } from '../types'

const seed = (n: number) => new Uint8Array(32).fill(n)

function mkLocalStorage(): Storage {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => (m.has(k) ? (m.get(k) as string) : null),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    length: 0,
  } as Storage
}

beforeEach(() => {
  ;(globalThis as { localStorage?: Storage }).localStorage = mkLocalStorage()
})

let dbCounter = 0
const makeRepo = () => createRepo(`longtable-wave5-${++dbCounter}`)
let pairCounter = 0
const freshPairId = () => (++pairCounter).toString(16).padStart(2, '0') + 'ab'.repeat(31)
/** Valid 32-byte base64 pair secret (32 zero bytes). */
const SECRET_32 = 'A'.repeat(43) + '='

function friendRecord(did: string, pairId: string): FriendRecord {
  return {
    did,
    name: `Friend ${did.slice(-4)}`,
    pairSecret: SECRET_32,
    pairId,
    signaling: 'wss://test:4444',
    addedAt: '2026-10-12T00:00:00.000Z',
  }
}

const OWNER_RECIPE: Recipe = {
  title: 'Secret Soup',
  ingredients: ['1 onion', '2 cloves garlic'],
  steps: ['Chop.', 'Simmer 20 minutes.'],
  prepMinutes: 5,
  cookMinutes: 20,
  photos: [],
  description: 'A family soup.',
  recipeYield: '4 servings',
  tags: ['soup', 'quick'],
  author: 'Olga',
  sourceUrl: 'https://example.com/secret-soup',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  visibility: 'friends-only',
}

afterEach(() => {
  destroyAllShareProviders()
  disconnectAllFriendChannels()
  delete (globalThis as { localStorage?: Storage }).localStorage
})

describe('rel NEW-M1 friends-only concurrent edits', () => {
  async function importSetup() {
    const owner = await identityFromSeed(seed(11))
    const friend = await identityFromSeed(seed(22))
    const kv = memoryStore()
    const repo = makeRepo()
    const index = await getOrCreateIndex(repo, kv)
    const channelDoc = new Y.Doc()
    const keyRec = await ensureRecipeKey('recipe-m1', kv)
    const mapping: Record<string, ReceivedMapping> = {}
    const importFrom = async (recipe: Recipe) => {
      await publishShare(channelDoc, owner, 'Olga', recipe, 'recipe-m1', keyRec, friend.did)
      const { imported } = await importChannelDoc(
        channelDoc,
        friend,
        index,
        mapping,
        repo,
        undefined,
        kv,
        owner.did,
      )
      return imported
    }
    return { owner, friend, kv, repo, index, mapping, importFrom }
  }

  it('descriptive fields sync friend→friend on import and on owner re-edit', async () => {
    const { owner, kv, repo, index, mapping, importFrom } = await importSetup()
    await importFrom(OWNER_RECIPE)
    const localId = mapping[`${owner.did}:recipe-m1`]?.localId
    expect(localId).toBeTruthy()
    const local = await getRecipe(repo, (await index.doc())!.recipes[localId!].url)
    expect(local!.description).toBe('A family soup.')
    expect(local!.recipeYield).toBe('4 servings')
    expect(local!.tags).toEqual(['soup', 'quick'])
    expect(local!.author).toBe('Olga')
    expect(local!.sourceUrl).toBe('https://example.com/secret-soup')

    // The owner edits ONLY the description; the re-import carries it.
    await importFrom({
      ...OWNER_RECIPE,
      description: 'A family soup, with dill.',
      updatedAt: '2026-01-02T00:00:00.000Z',
    })
    const again = await getRecipe(repo, (await index.doc())!.recipes[localId!].url)
    expect(again!.description).toBe('A family soup, with dill.')
    expect(again!.title).toBe('Secret Soup')
    expect(getRecipeProvenance(localId!, kv)?.ownerDid).toBeTruthy()
  })

  it('a newer local edit survives an older owner import; a later owner edit lands', async () => {
    const { owner, repo, index, mapping, importFrom } = await importSetup()
    await importFrom(OWNER_RECIPE)
    const key = `${owner.did}:recipe-m1`
    const localId = mapping[key]!.localId
    const mappingTsBefore = mapping[key]!.updatedAt

    // I edit locally (updatedAt jumps to now, 2026-11-28).
    await updateRecipe(repo, index, localId, { title: 'My Local Title' })
    const localAfterEdit = await getRecipe(repo, (await index.doc())!.recipes[localId].url)
    expect(localAfterEdit!.title).toBe('My Local Title')

    // The owner edits with a timestamp newer than the last import but
    // older than my local edit: the old gate (mapping only) would
    // apply it and overwrite my title. The new gate skips it.
    await importFrom({
      ...OWNER_RECIPE,
      title: 'Owner Edit T2',
      updatedAt: '2026-01-01T00:00:01.000Z',
    })
    const kept = await getRecipe(repo, (await index.doc())!.recipes[localId].url)
    expect(kept!.title).toBe('My Local Title')
    expect(mapping[key]!.updatedAt).toBe(mappingTsBefore)

    // A later owner edit (newer than my local edit) still lands — the
    // skip does not wedge the channel.
    await importFrom({
      ...OWNER_RECIPE,
      title: 'Owner Edit T3',
      updatedAt: '2030-01-01T00:00:00.000Z',
    })
    const landed = await getRecipe(repo, (await index.doc())!.recipes[localId].url)
    expect(landed!.title).toBe('Owner Edit T3')
  })
})

describe('sec N-M2 pending de-authorization', () => {
  async function sharedSetup() {
    const owner = await identityFromSeed(seed(11))
    const a = await identityFromSeed(seed(22))
    const b = await identityFromSeed(seed(33))
    const kv = memoryStore()
    const repo = makeRepo()
    const recA = friendRecord(a.did, freshPairId())
    const recB = friendRecord(b.did, freshPairId())
    saveFriend(recA, kv)
    saveFriend(recB, kv)
    const index = await getOrCreateIndex(repo, kv)
    const summary = await createRecipe(repo, index, {
      title: 'Secret Soup',
      ingredients: ['1 onion'],
      steps: ['Chop.'],
      photos: [],
      visibility: 'friends-only',
    })
    await shareRecipeWithFriends(summary.id, [a.did, b.did], owner, kv, repo)
    return { owner, a, b, kv, repo, recA, recB, id: summary.id }
  }

  it('a failed rotate persists a pending de-authorization and says the friend still has access', async () => {
    const { owner, a, b, kv, repo, recB, id } = await sharedSetup()
    const oldKeyId = getRecipeKey(id, kv)!.keyId

    // Sabotage the rotate: A's friend record is gone, so the republish
    // to the remaining friend cannot happen.
    removeFriend(a.did, kv)
    await expect(
      shareRecipeWithFriends(id, [a.did], owner, kv, repo),
    ).rejects.toThrow(/still has access for now/)

    // The vault still lists B (the rotate never committed) and the
    // pending de-authorization is persisted for the next launch.
    expect(getRecipeKey(id, kv)!.friends).toEqual([a.did, b.did])
    expect(getRecipeKey(id, kv)!.keyId).toBe(oldKeyId)
    const pending = loadPendingRevocations(kv)
    expect(pending).toHaveLength(1)
    expect(pending[0].kind).toBe('deauthorize')
    expect(pending[0].friendDid).toBe(b.did)
    expect(pending[0].recipeIds).toEqual([id])
    // B's channel copy was still stripped before the failure.
    const docB = await getChannelDoc(recB, repo)
    expect(readPayload(docB, id)).toBeNull()
  })

  it('the sweep resumes it: the vault narrows, the friend stays a friend, the channel stays live', async () => {
    const { owner, a, b, kv, repo, recA, recB, id } = await sharedSetup()
    const oldKeyId = getRecipeKey(id, kv)!.keyId
    removeFriend(a.did, kv)
    await expect(
      shareRecipeWithFriends(id, [a.did], owner, kv, repo),
    ).rejects.toThrow(/still has access for now/)
    expect(loadPendingRevocations(kv)).toHaveLength(1)

    // Restore the remaining friend and run the startup sweep: the
    // resume rotates the key and narrows the vault.
    saveFriend(recA, kv)
    const sweep = await sweepFriendsOnlyShares(owner, kv, repo)
    expect(sweep.revocationsFinished).toBe(1)
    expect(sweep.failures).toEqual([])
    expect(loadPendingRevocations(kv)).toEqual([])
    expect(getRecipeKey(id, kv)!.friends).toEqual([a.did])
    expect(getRecipeKey(id, kv)!.keyId).not.toBe(oldKeyId)
    // B is still a friend (not unfriended) with a live channel — only
    // this recipe was taken from them.
    expect(listFriends(kv).map((f) => f.did).sort()).toEqual([a.did, b.did].sort())
    expect(getFriend(b.did, kv)).toBeTruthy()
    expect(hasFriendChannelProvider(b.did)).toBe(true)
    const docB = await getChannelDoc(recB, repo)
    expect(readPayload(docB, id)).toBeNull()
    const docA = await getChannelDoc(recA, repo)
    expect(readPayload(docA, id)!.keyId).toBe(getRecipeKey(id, kv)!.keyId)
  })

  it('while the pending cannot resolve, the sweep strips instead of republishing to the removed friend', async () => {
    const { owner, a, b, kv, repo, recB, id } = await sharedSetup()
    removeFriend(a.did, kv)
    await expect(
      shareRecipeWithFriends(id, [a.did], owner, kv, repo),
    ).rejects.toThrow(/still has access for now/)

    // A stays unreachable, so the resume fails again — but the sweep
    // must NOT republish the old-key payload to B in the meantime.
    const sweep = await sweepFriendsOnlyShares(owner, kv, repo)
    expect(sweep.revocationsFinished).toBe(0)
    expect(loadPendingRevocations(kv)).toHaveLength(1)
    expect(loadPendingRevocations(kv)[0].kind).toBe('deauthorize')
    const docB = await getChannelDoc(recB, repo)
    expect(readPayload(docB, id)).toBeNull()
    // The vault still lists B (the rotate never landed) — the pending
    // record, not the vault, is what stops the re-share.
    expect(getRecipeKey(id, kv)!.friends).toContain(b.did)
  })
})

describe('rel NEW-M2 guest index title backfill', () => {
  it('reconcileIndexOrphans backfills the title and updatedAt from the doc', async () => {
    const repo = makeRepo()
    const kv = memoryStore()
    const index = await getOrCreateIndex(repo, kv)
    const summary = await createRecipe(repo, index, {
      title: 'Original',
      ingredients: [],
      steps: [],
      photos: [],
    })
    // Simulate the host renaming/editing after the guest joined: the
    // doc moves, the index entry does not.
    const doc = await getOrCreateDoc(repo, summary.id)
    doc.transact(() => {
      const map = doc.getMap(RECIPE_MAP)
      map.set('title', 'Renamed by Host')
      map.set('updatedAt', '2027-01-01T00:00:00.000Z')
    })
    expect((await listRecipes(index))[0].title).toBe('Original')

    await reconcileIndexOrphans(repo)
    const after = await listRecipes(index)
    expect(after).toHaveLength(1)
    expect(after[0].title).toBe('Renamed by Host')
    expect(after[0].updatedAt).toBe('2027-01-01T00:00:00.000Z')
  })

  it('a doc with no updatedAt leaves the index stamp alone', async () => {
    const repo = makeRepo()
    const kv = memoryStore()
    const index = await getOrCreateIndex(repo, kv)
    const summary = await createRecipe(repo, index, {
      title: 'Second',
      ingredients: [],
      steps: [],
      photos: [],
    })
    const doc = await getOrCreateDoc(repo, summary.id)
    doc.transact(() => {
      const map = doc.getMap(RECIPE_MAP)
      map.set('title', 'Second Renamed')
      map.delete('updatedAt')
    })
    await reconcileIndexOrphans(repo)
    const after = await listRecipes(index)
    expect(after[0].title).toBe('Second Renamed')
    expect(after[0].updatedAt).toBe(summary.updatedAt)
  })
})

describe('rel NEW-L22 tombstone notice', () => {
  it('names QR guests keeping their copies', () => {
    expect(TOMBSTONE_NOTICE).toMatch(/QR code/)
    expect(TOMBSTONE_NOTICE).toMatch(/keep their copies/)
  })
})
