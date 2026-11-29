/**
 * M6: the production image-CID resolver. `runImporter` calls this for
 * each image CID an importer returns (a saved public record's
 * `images[].ref.$link`); the photo bytes come from the author's PDS
 * through fetchAuthorPhotoBytes, which hash-checks them against the
 * CID and caps them at MAX_PHOTO_BYTES — a PDS serving wrong bytes
 * fails closed, exactly like the author-photo fetch it reuses.
 *
 * The author's DID comes from the recipe's provenance when the import
 * knows it (a received copy); `ownDid` is the device's own DID, the
 * fallback for the device's own public records re-imported without
 * provenance. Either may be absent — then the CID resolves to null
 * and the registry warns (today's behavior for a bare JSON file). A
 * fetch failure is null too: one unresolvable photo must not fail
 * the whole import.
 */
import { fetchAuthorPhotoBytes } from '../public/discover'
import { bytesToDataUrl } from '../public/publish'

/** Sniff a photo mime type from magic bytes; image/jpeg when unknown. */
export function sniffPhotoMime(bytes: Uint8Array): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png'
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return 'image/jpeg'
}

export function makePdsImageResolver(
  ownDid?: string | null,
): (cid: string, ownerDid?: string) => Promise<string | null> {
  return async (cid, ownerDid) => {
    const did = ownerDid ?? ownDid ?? null
    if (!did) return null
    try {
      const bytes = await fetchAuthorPhotoBytes(did, cid)
      return bytesToDataUrl(bytes, sniffPhotoMime(bytes))
    } catch {
      return null
    }
  }
}
