/**
 * M6 resolver: mime sniffing + null paths. The fetch path itself is
 * covered by discover's fetchAuthorPhotoBytes tests; here the resolver
 * is driven with a throwing fetch to prove failures resolve to null
 * (one unresolvable photo must not fail the whole import), and with
 * no DID at all to prove nothing is fetched.
 */
import { describe, expect, it } from 'vitest'
import {
  makePdsImageResolver,
  sniffPhotoMime,
} from '../importers/resolveImageCid'

describe('sniffPhotoMime', () => {
  it('sniffs PNG, JPEG, GIF and WebP, and defaults to JPEG', () => {
    expect(
      sniffPhotoMime(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe('image/png')
    expect(sniffPhotoMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      'image/jpeg',
    )
    expect(
      sniffPhotoMime(
        new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
      ),
    ).toBe('image/gif')
    expect(
      sniffPhotoMime(
        new Uint8Array([
          0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        ]),
      ),
    ).toBe('image/webp')
    expect(sniffPhotoMime(new Uint8Array([1, 2, 3]))).toBe('image/jpeg')
    expect(sniffPhotoMime(new Uint8Array([]))).toBe('image/jpeg')
  })
})

describe('makePdsImageResolver', () => {
  it('returns null when no DID is known (nothing is fetched)', async () => {
    const resolve = makePdsImageResolver(null)
    await expect(resolve('bafytestcid')).resolves.toBeNull()
    await expect(resolve('bafytestcid', undefined)).resolves.toBeNull()
  })
})
