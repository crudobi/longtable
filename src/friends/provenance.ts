/**
 * Re-share provenance (H4).
 *
 * A recipe this device received from a friend is NOT this device's to
 * publish: re-publishing it public would put someone else's
 * friends-only recipe on the world-readable PDS under this device's
 * account, and QR-sharing it would hand out the plaintext to anyone
 * with the code. Provenance is recorded when a received share is first
 * upserted (service.ts) and backfilled from the received-shares
 * mapping for copies imported before this record existed, so a
 * received copy can never lose its provenance by predating it.
 *
 * The same record covers P2P (QR) guests (H5): a v2 share payload
 * names the recipe's owner DID (SharePayload.ownerDid), and joinShare
 * records it here — so a guest's copy is gated exactly like a
 * friend's. L8 (2026-12-31 review): that DID is unauthenticated
 * payload data, so it is recorded as a CLAIM (ownerClaim 'claimed'),
 * never as a verified owner; and a v1 payload, which names nobody,
 * now records ownerClaim 'unknown' provenance instead of joining
 * ungated — the copy is gated onward exactly like a v2 guest's,
 * with the Join UI warning before the join. Refusing v1 outright
 * would strand every share minted before v2; gating + warning
 * closes the laundering path without stranding them.
 *
 * The gate lives at every wide-exposure exit, not in the UI alone:
 * publishRecipe (public), applyVisibilityFlow (public tier), and
 * shareRecipe (QR plaintext) all refuse a received recipe. There is
 * deliberately no "adopt" or unblock path: the owner can publish their
 * own recipe; a recipient who wants it public asks the owner.
 */
import { secretKv } from '../secrets/secretStore'
import {
  assertStoreWritable,
  noteCorruptStore,
  readStoredJson,
} from '../store/corrupt'
import type { KeyValueStore } from '../identity/identity'

export const PROVENANCE_KEY = 'longtable:received-provenance:v1'

export interface ReceivedProvenance {
  /**
   * DID of the friend who shared the recipe. Empty only when
   * ownerClaim is 'unknown' (a v1 share payload named nobody).
   */
  ownerDid: string
  /**
   * How much the ownerDid is worth (L8): 'verified' = the DID was
   * authenticated (friend-channel pairing hello); 'claimed' = the
   * payload asserted it, unauthenticated (v2 QR share); 'unknown'
   * = no owner was named (v1 QR share). Absent = recorded before
   * L8; treat as claimed, not verified.
   */
  ownerClaim?: 'verified' | 'claimed' | 'unknown'
  /** Display name the owner announced, if known. */
  ownerName: string
  /** The owner's recipe id (their shareId). */
  recipeId: string
  /** ISO timestamp the copy was first received. */
  receivedAt: string
}

/**
 * Load the received-provenance map (rel NEW-M4 / H9). Absent reads as
 * empty; corrupt JSON — or a top-level value that is not an object —
 * is quarantined (bytes preserved, see src/store/corrupt.ts) and reads
 * as empty. Corrupt provenance bytes silently dropping H4 — and then
 * being overwritten by the next save — is exactly what this closes.
 */
export function loadProvenance(
  kv: KeyValueStore = secretKv,
): Record<string, ReceivedProvenance> {
  const read = readStoredJson(kv, PROVENANCE_KEY)
  if (read.status === 'absent') return {}
  if (read.status === 'corrupt') return {}
  if (typeof read.value !== 'object' || read.value === null || Array.isArray(read.value)) {
    noteCorruptStore(kv, PROVENANCE_KEY, read.raw, 'not a JSON object')
    return {}
  }
  return read.value as Record<string, ReceivedProvenance>
}

export function saveProvenance(
  kv: KeyValueStore,
  provenance: Record<string, ReceivedProvenance>,
): void {
  assertStoreWritable(PROVENANCE_KEY)
  kv.setItem(PROVENANCE_KEY, JSON.stringify(provenance))
}

/**
 * Record provenance for a local copy (no-op when already recorded,
 * except L8 upgrade: an 'unknown' record is replaced when a later
 * join names an owner — re-joining from a v2 code heals the v1
 * unknown, never the reverse).
 */
export function recordReceivedProvenance(
  localId: string,
  prov: ReceivedProvenance,
  kv: KeyValueStore = secretKv,
): void {
  const all = loadProvenance(kv)
  const existing = all[localId]
  if (existing && !(existing.ownerClaim === 'unknown' && prov.ownerDid)) return
  all[localId] = prov
  saveProvenance(kv, all)
}

export function getRecipeProvenance(
  localId: string,
  kv: KeyValueStore = secretKv,
): ReceivedProvenance | null {
  return loadProvenance(kv)[localId] ?? null
}

/** True when this local recipe id is a copy received from a friend. */
export function isReceivedRecipe(
  localId: string,
  kv: KeyValueStore = secretKv,
): boolean {
  return getRecipeProvenance(localId, kv) !== null
}

/** Drop provenance for a local id (delete path: the copy is gone). */
export function clearRecipeProvenance(
  localId: string,
  kv: KeyValueStore = secretKv,
): void {
  const all = loadProvenance(kv)
  if (!(localId in all)) return
  delete all[localId]
  saveProvenance(kv, all)
}

/** Plain-language refusal used at every wide-exposure exit (H4). */
export function receivedRecipeRefusal(prov: ReceivedProvenance): string {
  if (prov.ownerClaim === 'unknown') {
    return (
      'This recipe was shared with you by a code that did not name its ' +
      'owner, so it is not yours to publish or share onward — only its ' +
      'owner can make it public.'
    )
  }
  const who = prov.ownerName || 'a friend'
  return (
    `This recipe was shared with you by ${who}, so it is not yours to ` +
    `publish or share onward — only its owner can make it public.`
  )
}
