/**
 * L4 + N-A: the AppView's and the offline verifier's cidObjectToString
 * must agree on every vector — a live CID object, a v0 CID object, a
 * bare string, and three duck-type forgeries. The verifier's copy is
 * imported (its CLI entry is main-guarded, so importing it does not
 * run the audit). L9: canonicalCid agrees too — a v0 spelling and its
 * v1 spelling canonicalize to the same string on both sides.
 */
import { describe, it, expect } from 'vitest'
import { CID } from 'multiformats/cid'
import { cidObjectToString, canonicalCid } from '../device-signature.mjs'
import {
  cidObjectToString as cidObjectToStringVerify,
  canonicalCid as canonicalCidVerify,
} from '../../scripts/verify-public/verify-public.mjs'

const V1_STR = 'bafybeie5nqv6kd3qnfjupgvz34woh3oksc3iau6abmyajn7qvtf6d2ho34'
const V0_STR = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'

const VECTORS = [
  ['live v1 CID object', CID.parse(V1_STR), V1_STR],
  ['live v0 CID object', CID.parse(V0_STR), V0_STR],
  ['bare string', V1_STR, null],
  ['null', null, null],
  [
    'forged: garbage code/version/multihash',
    {
      code: 999,
      version: 99,
      multihash: 'garbage',
      toString: () => V1_STR,
    },
    null,
  ],
  [
    'forged: multihash as short bytes',
    {
      code: 0x70,
      version: 1,
      multihash: new Uint8Array([0x12, 0x20, 0x01, 0x02]),
      toString: () => V1_STR,
    },
    null,
  ],
  [
    'forged: Digest-like zero-digest object',
    {
      code: 0x70,
      version: 1,
      multihash: {
        code: 0x12,
        size: 32,
        digest: new Uint8Array(32),
        bytes: new Uint8Array(34),
      },
      toString: () => V1_STR,
    },
    null,
  ],
  ['missing multihash', { code: 0x70, version: 1, toString: () => V1_STR }, null],
]

describe('cidObjectToString agreement (L4, N-A)', () => {
  for (const [label, ref, expected] of VECTORS) {
    it(`${label}: both implementations return ${JSON.stringify(expected)}`, () => {
      expect(cidObjectToString(ref)).toBe(expected)
      expect(cidObjectToStringVerify(ref)).toBe(expected)
    })
  }
})

describe('canonicalCid agreement (L9)', () => {
  it('a v0 spelling and its v1 spelling canonicalize identically on both sides', () => {
    const expected = CID.parse(V0_STR).toV1().toString()
    expect(expected).toBe(V1_STR)
    expect(canonicalCid(V0_STR)).toBe(expected)
    expect(canonicalCid(V1_STR)).toBe(expected)
    expect(canonicalCidVerify(V0_STR)).toBe(expected)
    expect(canonicalCidVerify(V1_STR)).toBe(expected)
    // Best-effort: an unparseable $link hashes as its raw string on
    // both sides (L9 fix — CID.parse throwing broke every fixture
    // $link in the client binding tests).
    expect(canonicalCid('not-a-cid')).toBe('not-a-cid')
    expect(canonicalCidVerify('not-a-cid')).toBe('not-a-cid')
  })
})
