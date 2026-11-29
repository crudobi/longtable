/**
 * L4 + N-A: the AppView's and the offline verifier's cidObjectToString
 * and canonicalCid must agree. Agreement is asserted by SOURCE SYNC:
 * the two function bodies are extracted from their files and compared
 * byte for byte. The verifier's copy is deliberately duplicated (it
 * uses no AppView code by design), so a test that IMPORTED it would
 * defeat the boundary — and it cannot import it anyway: appview vitest
 * cannot load verify-public.mjs in a clean worktree (its
 * @atproto/lexicon import resolves to the appview copy, whose CJS
 * `require('./types')` fails under vite-node; CI 1e40d67 failed
 * appview-tests 27s in on exactly this, while the same test passed
 * locally where scripts/verify-public/node_modules exists). The
 * AppView copy is exercised at runtime below (live CID objects,
 * forgeries, v0/v1 canonicalization, best-effort passthrough);
 * identical source plus a runtime-tested copy is the agreement proof.
 * The verifier copy's runtime is proven by proof-public, which
 * executes it as a plain-node CLI from the checkout.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { CID } from 'multiformats/cid'
import { cidObjectToString, canonicalCid } from '../device-signature.mjs'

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

describe('cidObjectToString (N-A)', () => {
  for (const [label, ref, expected] of VECTORS) {
    it(`${label}: returns ${JSON.stringify(expected)}`, () => {
      expect(cidObjectToString(ref)).toBe(expected)
    })
  }
})

describe('canonicalCid (L9)', () => {
  it('a v0 spelling and its v1 spelling canonicalize identically', () => {
    const expected = CID.parse(V0_STR).toV1().toString()
    expect(expected).toBe(V1_STR)
    expect(canonicalCid(V0_STR)).toBe(expected)
    expect(canonicalCid(V1_STR)).toBe(expected)
    // Best-effort: an unparseable $link hashes as its raw string
    // (L9 fix — CID.parse throwing broke every fixture $link in the
    // client binding tests).
    expect(canonicalCid('not-a-cid')).toBe('not-a-cid')
  })
})

// Extract a top-level `export function NAME(...) { ... }` by brace
// matching from its opening brace. The bodies contain no braces in
// strings or comments, so a plain brace count is exact.
function extractFunction(source, name) {
  const start = source.indexOf(`export function ${name}`)
  if (start < 0) throw new Error(`no export function ${name}`)
  const open = source.indexOf('{', start)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced braces in ${name}`)
}

describe('source sync (L4)', () => {
  it('cidObjectToString and canonicalCid are byte-identical in both copies', () => {
    const appview = fs.readFileSync(
      new URL('../device-signature.mjs', import.meta.url),
      'utf8',
    )
    const verifier = fs.readFileSync(
      new URL('../../scripts/verify-public/verify-public.mjs', import.meta.url),
      'utf8',
    )
    for (const name of ['cidObjectToString', 'canonicalCid']) {
      expect(extractFunction(verifier, name)).toBe(extractFunction(appview, name))
    }
  })
})
