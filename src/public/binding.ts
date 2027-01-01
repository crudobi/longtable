/**
 * Author binding fetch + verification (review S3 / H-N4).
 *
 * The problem: `verifyPublicRecipe` (discover.ts) proves the served
 * deviceDid / deviceKey / signature are self-consistent, but the binding
 * of that device to the account was only as trustworthy as the AppView
 * that served it. A malicious or compromised AppView could take a
 * genuine record, alter its content, re-sign it with its own device
 * key, and serve a fully self-consistent forgery the client verified
 * and displayed as the author's. The client had no independent trust
 * anchor for the author's deviceDid.
 *
 * The fix — fetch the binding through a verifiable channel and verify
 * it client-side:
 *
 *   1. The client resolves the AUTHOR's PDS FIRST from the author's
 *      DID document via the PLC directory (or `did:web`), which names
 *      the AtprotoPersonalDataServer endpoint, and fetches the binding
 *      record for the recipe's deviceDid DIRECTLY from that PDS with
 *      `com.atproto.repo.getRecord`, at the device's per-device rkey
 *      (H-N1). The AppView is not in this path at all: it cannot
 *      substitute a key, because the client never asks it for one.
 *      The caller's `authorPdsUrl` hint (the viewer's own PDS URL)
 *      is consulted ONLY when PLC yields no PDS, or — equivalently —
 *      when it names the same PDS PLC resolved: a hint PDS that
 *      disagrees with PLC is never trusted. (Wave 2, H2: the old
 *      hint-first order let a malicious hub running a fake PDS forge
 *      a binding for any author when signed out, because the hint
 *      was then the hub's own PDS URL.)
 *   2. The client verifies the binding signature itself
 *      (`verifyPubkeyBindingRecord` — the client port of the AppView's
 *      `verifyPubkeyBinding`): the device key must match its did:key,
 *      and the binding signature must verify over
 *      `longtable-pubkey:v1\n<accountDid>\n<deviceDid>\n<devicePublicKey>`.
 *   3. The recipe is then verified against the PDS-bound key, not the
 *      hub-served key (discover.ts requires the served deviceKey to
 *      equal the bound key).
 *
 * Why this catches a hub substitution: a hub that mints its own keypair
 * and re-signs a record must serve the recipe under its own deviceDid
 * (the signature only verifies under the key that made it). That
 * deviceDid has no binding record in the author's repo, so the PDS
 * fetch 404s and the client rejects the recipe (`binding-not-found`).
 * If the hub instead serves the genuine deviceDid with its own key,
 * the served key differs from the PDS-bound key and the client rejects
 * it (`deviceKey-mismatch`). A tampered binding served by the PDS
 * fails its own signature check (`binding-signature-invalid`).
 *
 * What this does NOT do (residual trust, stated plainly):
 *
 * - The author's PDS is still trusted to serve the binding record
 *   that is actually in the author's repo. The PDS holds the repo
 *   key, so a compromised PDS could insert a forged binding for a
 *   hub-minted key and sign the commit for it — exactly the way it
 *   could already forge any record. What the PDS fetch removes is
 *   the APPVIEW as a forgery point: the forgery now requires the
 *   author's own host, not any aggregator the viewer happens to use.
 *   A full repo-signature check client-side (fetching the CAR and
 *   running verifyRepoCar) would not close this residual either — the
 *   repo signature is made with the same PDS-held key — so it is
 *   deliberately not done here: it would add the @atproto/repo
 *   bundle weight to the app for no additional security in this
 *   channel. The offline verifier (scripts/verify-public) still does
 *   the full CAR check for auditors.
 * - The PLC / did:web DID-document resolution itself is trusted
 *   without signature verification (sec N-C): `resolveAuthorPdsUrl`
 *   fetches the DID document and trusts `d.id === accountDid` plus
 *   the named PDS endpoint. A compromised PLC directory could
 *   redirect an author's DID to an attacker PDS serving a forged
 *   binding + recipes — the same class as the PDS residual above,
 *   one step further up the chain. This is an inherent ATProto
 *   trust root (the PLC directory is the DID method's authority),
 *   not a check this client can strengthen: there is no signature
 *   on a PLC DID document to verify against. Recorded here so the
 *   residual is named next to the PDS one, not hidden.
 * - First sight is trust-on-first-use. A deviceDid the viewer has
 *   never seen before cannot be distinguished from a forgery on
 *   first sight by any check in this file — the binding signature
 *   proves the device endorsed the account, not that the viewer has
 *   met the device. So the client pins devices per author
 *   (TOFU pin store, localStorage): the detail view shows the
 *   deviceDid and whether it is a known device or newly seen, so a
 *   substitution AFTER first sight is visible to the user. Pins are
 *   advisory, not a hard gate: a hard gate would reject every
 *   legitimate new device (the H-N1 multi-device case) until the
 *   user approved it, with no approval UI in scope — and TOFU cannot
 *   tell a new legitimate device from a first-sight forgery anyway.
 *   The hard gate is the PDS binding fetch; the pin is the
 *   detectability layer the review asked for.
 *
 * All failures are fail-closed: any fetch problem, missing binding,
 * or signature failure throws BindingVerificationError, and the
 * caller (discover.ts) turns it into a RecipeVerificationError — the
 * recipe is never displayed.
 */
import sodium from 'libsodium-wrappers'
import { PUBKEY_COLLECTION, type FetchFn } from './atproto'
import { cryptoReady, publicKeyFromDid, type KeyValueStore } from '../identity/identity'
import { utf8ToU8 } from '../identity/codec'
import { pubkeyBindingMessage, pubkeyRkeyForDeviceDid, type PubkeyRecord } from './publish'
import {
  isPrivateOrLoopbackHost,
  isSafeEndpointUrl,
} from '../hubs/endpointUrls'
import { readStoredJson } from '../store/corrupt'

/** The public PLC directory (overridable per call for testnets). */
export const DEFAULT_PLC_URL = 'https://plc.directory'

/** Per-fetch timeout for the PLC + PDS binding fetches: a hung upstream
 * must fail this recipe's verification, never hang the open path. */
export const BINDING_FETCH_TIMEOUT_MS = 15_000

/** localStorage key for the trust-on-first-use device pins. */
export const DEVICE_PINS_KEY = 'longtable:pinned-devices:v1'

/** Machine-readable reason a binding fetch/verification failed. */
export type BindingReason =
  | 'missing-binding'
  | 'invalid-binding-key'
  | 'invalid-binding-deviceDid'
  | 'binding-key-mismatch'
  | 'invalid-binding-signature'
  | 'binding-signature-invalid'
  | 'binding-deviceDid-mismatch'
  | 'binding-not-found'
  | 'binding-not-registered'
  | 'binding-unavailable'
  | 'binding-unknown'
  | 'binding-uri-mismatch'

/** Thrown (fail closed) when the author's binding cannot be verified. */
export class BindingVerificationError extends Error {
  reason: BindingReason
  constructor(reason: BindingReason) {
    super(`Author device binding could not be verified (${reason}).`)
    this.name = 'BindingVerificationError'
    this.reason = reason
  }
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/** kv for best-effort pin persistence (no-op when localStorage is absent). */
export function defaultPinStore(): KeyValueStore {
  try {
    return localStorage
  } catch {
    const map = new Map<string, string>()
    return {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
    }
  }
}

// ---------------------------------------------------------------------------
// Binding-record verification (client port of the AppView's
// verifyPubkeyBinding — same checks, same reasons, same message).
// ---------------------------------------------------------------------------

/**
 * Decode standard (padded) base64, strictly — the value must round-trip
 * through re-encoding and decode to exactly `expectedLength` bytes (the
 * signer always emits canonical padded base64). Returns the bytes, or null.
 */
function decodeBase64Strict(value: unknown, expectedLength: number): Uint8Array | null {
  if (typeof value !== 'string' || value.length === 0) return null
  try {
    const bytes = sodium.from_base64(value, sodium.base64_variants.ORIGINAL)
    if (bytes.length !== expectedLength) return null
    if (sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL) !== value) return null
    return bytes
  } catch {
    return null
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export interface VerifiedBinding {
  deviceDid: string
  devicePublicKey: string
  devicePublicKeyBytes: Uint8Array
  /** The binding record as fetched from the PDS. */
  record: PubkeyRecord
  /**
   * How the PDS that served the binding was chosen (L6):
   * 'authoritative' = named by the author's DID document (PLC /
   * did:web), so the binding establishes attribution to the
   * account; 'hint-unverified' = the caller's fallback PDS, used
   * when no DID document named a PDS (including an authoritative
   * PLC 404 — the DID is not registered). A hint binding's
   * signature is self-issued, so it proves only self-consistency:
   * the recipe must be shown as UNVERIFIED, never as bound to the
   * named author, and no TOFU pin is recorded from it.
   */
  attribution: 'authoritative' | 'hint-unverified'
}

/**
 * Verify a `kitchen.longtable.pubkey` binding record for `accountDid`.
 * Pure (no I/O): checks the key field decodes to 32 bytes, the deviceDid
 * is an Ed25519 did:key for exactly those bytes, and the binding
 * signature (64 bytes) verifies against the device key over the binding
 * message. Returns the verified binding, or { ok: false, reason }.
 */
export async function verifyPubkeyBindingRecord(
  accountDid: string,
  binding: unknown,
): Promise<
  | { ok: true; deviceDid: string; devicePublicKey: string; devicePublicKeyBytes: Uint8Array }
  | { ok: false; reason: BindingReason }
> {
  await cryptoReady()
  if (!binding || typeof binding !== 'object') {
    return { ok: false, reason: 'missing-binding' }
  }
  const b = binding as Partial<PubkeyRecord>
  const keyBytes = decodeBase64Strict(b.devicePublicKey, 32)
  if (!keyBytes) return { ok: false, reason: 'invalid-binding-key' }
  let didKeyBytes: Uint8Array
  try {
    didKeyBytes = publicKeyFromDid(b.deviceDid as string)
  } catch {
    return { ok: false, reason: 'invalid-binding-deviceDid' }
  }
  if (!sameBytes(keyBytes, didKeyBytes)) {
    return { ok: false, reason: 'binding-key-mismatch' }
  }
  const sig = decodeBase64Strict(b.signature, 64)
  if (!sig) return { ok: false, reason: 'invalid-binding-signature' }
  let ok: boolean
  try {
    ok = sodium.crypto_sign_verify_detached(
      sig,
      utf8ToU8(pubkeyBindingMessage(accountDid, b.deviceDid as string, b.devicePublicKey as string)),
      keyBytes,
    )
  } catch {
    ok = false
  }
  if (!ok) return { ok: false, reason: 'binding-signature-invalid' }
  return {
    ok: true,
    deviceDid: b.deviceDid as string,
    devicePublicKey: b.devicePublicKey as string,
    devicePublicKeyBytes: keyBytes,
  }
}

// ---------------------------------------------------------------------------
// Author PDS resolution (DID document → AtprotoPersonalDataServer)
// ---------------------------------------------------------------------------

interface DidDocService {
  id?: string
  type?: string
  serviceEndpoint?: unknown
}

/**
 * How the author's PDS resolution came out (rel L20): 'ok' names the
 * PDS, 'no-pds' means the directory answered but the DID document
 * names no PDS (or the DID has no resolution channel), and
 * 'unavailable' means the lookup itself was inconclusive — the
 * directory could not be reached, answered with a server error, or
 * served a document that cannot be trusted (wrong id, unparsable).
 * 'no-pds' and 'unavailable' are NOT the same fact: the first says
 * there is no authoritative PDS to ask, the second says the binding's
 * existence is unknown.
 */
export type AuthorPdsResolution =
  | { status: 'ok'; url: string }
  | { status: 'no-pds' }
  /**
   * L6: every consulted directory authoritatively answered 404 —
   * the DID is not registered there. Distinct from 'no-pds' (a DID
   * document exists but names no PDS): a hint PDS must not
   * establish attribution for an unregistered DID.
   */
  | { status: 'not-registered' }
  | { status: 'unavailable' }

/**
 * Resolve the author's PDS URL from their DID document. `did:plc` DIDs
 * resolve via the PLC directory; `did:web` DIDs resolve via
 * `https://<host>/.well-known/did.json`. Returns the PDS endpoint, or
 * null when the DID cannot be resolved or names no PDS — null is not an
 * error here, it just means this channel is unavailable and the caller
 * falls through to its other candidates (or fails closed). Use
 * resolveAuthorPdsUrlDetailed when the caller must tell a definitive
 * "no PDS" apart from an inconclusive lookup (fetchAuthorBinding does).
 */
export async function resolveAuthorPdsUrl(
  accountDid: string,
  fetchFn: FetchFn,
  plcUrl: string | string[] = DEFAULT_PLC_URL,
): Promise<string | null> {
  const res = await resolveViaPlcList(accountDid, fetchFn, plcUrlList(plcUrl, undefined))
  return res.status === 'ok' ? res.url : null
}

/**
 * F6 (2026-12-31 review): ordered PLC directories. A hub that runs
 * its own PDS+PLC carries its PLC URL in the hub config; clients
 * pass [hubPlc, publicPlc] so a hub-local author's DID document is
 * resolved locally first and the public plc.directory is only asked
 * about authors the hub PLC does not know — no author-DID lookup
 * leaks to a third party for hub-local authors. Resolution walks
 * the list in order: the first PLC that names a PDS is the
 * authority; 'no-pds' falls through to the next; if none names a
 * PDS but any was inconclusive, the result is 'unavailable'
 * (fail-closed semantics preserved — see fetchAuthorBinding).
 */
async function resolveViaPlcList(
  accountDid: string,
  fetchFn: FetchFn,
  plcUrls: string[],
): Promise<AuthorPdsResolution> {
  let sawUnavailable = false
  let sawNoPds = false
  for (const plcUrl of plcUrls) {
    const res = await resolveAuthorPdsUrlDetailed(accountDid, fetchFn, plcUrl)
    if (res.status === 'ok') return res
    if (res.status === 'unavailable') sawUnavailable = true
    if (res.status === 'no-pds') sawNoPds = true
  }
  // F6 ordering preserved: any inconclusive directory poisons the
  // result to 'unavailable' (fail closed, hint not consulted).
  // 'not-registered' only when EVERY directory authoritatively
  // 404'd; a single DID document without a PDS means the DID IS
  // registered somewhere consulted ('no-pds').
  if (sawUnavailable) return { status: 'unavailable' }
  return sawNoPds ? { status: 'no-pds' } : { status: 'not-registered' }
}

function plcUrlList(
  plcUrl: string | string[] | undefined,
  plcUrls: string[] | undefined,
): string[] {
  const list = plcUrls ?? (plcUrl === undefined ? [DEFAULT_PLC_URL] : [plcUrl].flat())
  return [...new Set(list.map((u) => trimSlash(u)).filter(Boolean))]
}

/**
 * Detailed form of resolveAuthorPdsUrl (see AuthorPdsResolution).
 * A 404 from the directory is 'no-pds' — the DID document is absent,
 * so no PDS is named — while any other non-OK status, a network
 * failure, an unparsable body, or a document whose id is not the
 * requested DID is 'unavailable': the lookup is inconclusive, and a
 * caller that treated it as "no PDS" would mislabel an unknown
 * binding as not-found (rel L20).
 */
export async function resolveAuthorPdsUrlDetailed(
  accountDid: string,
  fetchFn: FetchFn,
  plcUrl: string = DEFAULT_PLC_URL,
): Promise<AuthorPdsResolution> {
  // Sec L14: a plaintext PLC directory to a non-local host is not
  // a usable channel (did:web resolution is always https).
  if (
    accountDid.startsWith('did:plc:') &&
    !isSafeEndpointUrl(plcUrl, 'http')
  ) {
    return { status: 'no-pds' }
  }
  let docUrl: string
  if (accountDid.startsWith('did:plc:')) {
    docUrl = `${trimSlash(plcUrl)}/${accountDid}`
  } else if (accountDid.startsWith('did:web:')) {
    // L6: sanitize every segment. decodeURIComponent alone let
    // %2F/%40/%3A reshape the fetched URL (path traversal into
    // another origin path, userinfo injection, port smuggling).
    // Each segment is decoded, rejected if it contains a URL
    // structural character, and re-encoded canonically. The host
    // may carry one %3A port (the did:web spec's port form) with a
    // numeric port; the host itself must be a plain hostname/IP
    // and must not be private/loopback — the did:web host is
    // author-chosen, not user-configured, so the endpointUrls
    // plaintext-loopback allowance does not extend to it, and an
    // https GET to a LAN host is refused outright.
    const parts = accountDid.slice('did:web:'.length).split(':')
    if (parts.length === 0 || !parts[0]) return { status: 'no-pds' }
    let host: string
    let pathSegments: string[]
    try {
      const rawHost = decodeURIComponent(parts[0])
      const portMatch = rawHost.match(/^([^:]+):(\d{1,5})$/)
      const bareHost = portMatch ? portMatch[1] : rawHost
      if (
        !/^[A-Za-z0-9.-]+$/.test(bareHost) ||
        bareHost.startsWith('.') ||
        bareHost.includes('..') ||
        isPrivateOrLoopbackHost(bareHost)
      ) {
        return { status: 'no-pds' }
      }
      host = portMatch ? `${bareHost}:${portMatch[2]}` : bareHost
      pathSegments = parts.slice(1).map((p) => decodeURIComponent(p))
      if (
        pathSegments.some(
          (seg) =>
            !seg ||
            /[/\\@:?#\s]/.test(seg) ||
            [...seg].some((ch) => ch.charCodeAt(0) < 0x20),
        )
      ) {
        return { status: 'no-pds' }
      }
    } catch {
      return { status: 'no-pds' }
    }
    const path = pathSegments.map(encodeURIComponent).join('/')
    docUrl = path
      ? `https://${host}/${path}/.well-known/did.json`
      : `https://${host}/.well-known/did.json`
  } else {
    return { status: 'no-pds' }
  }
  let res: Response
  try {
    res = await fetchFn(docUrl, { signal: AbortSignal.timeout(BINDING_FETCH_TIMEOUT_MS) })
  } catch {
    return { status: 'unavailable' }
  }
  if (!res.ok) {
    // L6: an authoritative 404 is 'not-registered', not 'no-pds' —
    // the directory answered and the DID is not there.
    return res.status === 404
      ? { status: 'not-registered' }
      : { status: 'unavailable' }
  }
  let doc: unknown
  try {
    doc = await res.json()
  } catch {
    return { status: 'unavailable' }
  }
  if (typeof doc !== 'object' || doc === null) return { status: 'unavailable' }
  const d = doc as { id?: unknown; service?: unknown }
  if (d.id !== accountDid) return { status: 'unavailable' }
  const services = Array.isArray(d.service) ? (d.service as DidDocService[]) : []
  const pds = services.find(
    (s) =>
      (typeof s?.id === 'string' && s.id === '#atproto_pds') ||
      (typeof s?.type === 'string' && s.type === 'AtprotoPersonalDataServer'),
  )
  if (typeof pds?.serviceEndpoint !== 'string' || !pds.serviceEndpoint) {
    return { status: 'no-pds' }
  }
  return { status: 'ok', url: trimSlash(pds.serviceEndpoint) }
}

// ---------------------------------------------------------------------------
// Binding fetch from the author's PDS
// ---------------------------------------------------------------------------

export interface FetchAuthorBindingOptions {
  /** PLC directory base URL (default https://plc.directory). */
  plcUrl?: string
  /**
   * Ordered PLC directories to try (F6): hub-local PLC first, public
   * directory last. Takes precedence over plcUrl when set.
   */
  plcUrls?: string[]
  /**
   * Fallback PDS to try when PLC yields no PDS for the author — the
   * viewer's own PDS URL (testnet / single-PDS deployments). It is
   * NEVER consulted when PLC resolved a PDS: the PLC-resolved PDS is
   * the authority, and a hint that names a different PDS is exactly
   * the untrusted party H2 is about (a malicious hub's fake PDS).
   * When the hint names the same PDS PLC resolved, it is the same
   * fetch, not a second candidate.
   */
  authorPdsUrl?: string
}

type BindingFetchOutcome =
  | { status: 'ok'; binding: VerifiedBinding }
  | { status: 'not-found' }
  | { status: 'unavailable' }

async function fetchBindingFromPds(
  pdsUrl: string,
  accountDid: string,
  deviceDid: string,
  fetchFn: FetchFn,
): Promise<BindingFetchOutcome> {
  // Sec L14: a plaintext PDS URL to a non-local host is not a
  // candidate at all — return unavailable so the caller falls
  // through to the PLC-resolved PDS (or fails closed), instead of
  // fetching from it. The binding fetch is unauthenticated, but the
  // rule is uniform: no plaintext to a remote host.
  if (!isSafeEndpointUrl(pdsUrl, 'http')) return { status: 'unavailable' }
  const rkey = await pubkeyRkeyForDeviceDid(deviceDid)
  const qs = new URLSearchParams({
    repo: accountDid,
    collection: PUBKEY_COLLECTION,
    rkey,
  })
  let res: Response
  try {
    res = await fetchFn(
      `${trimSlash(pdsUrl)}/xrpc/com.atproto.repo.getRecord?${qs}`,
      { signal: AbortSignal.timeout(BINDING_FETCH_TIMEOUT_MS) },
    )
  } catch {
    return { status: 'unavailable' }
  }
  if (!res.ok) {
    let errName = ''
    try {
      const body = (await res.json()) as { error?: unknown }
      if (typeof body?.error === 'string') errName = body.error
    } catch {
      /* non-JSON error body */
    }
    if (res.status === 404 || errName === 'RecordNotFound') {
      return { status: 'not-found' }
    }
    return { status: 'unavailable' }
  }
  let data: unknown
  try {
    data = await res.json()
  } catch {
    return { status: 'unavailable' }
  }
  const value = (data as { value?: unknown })?.value
  // Defense-in-depth (H2): the response must name the record that was
  // asked for. A PDS that answers 200 with another record's uri is
  // misbehaving — fail closed immediately, never verify the wrong
  // record as the binding for this device. (A missing uri is not
  // checked: the lexicon requires it, but an absent uri is not
  // evidence of substitution the way a different uri is.)
  const servedUri = (data as { uri?: unknown })?.uri
  const expectedUri = `at://${accountDid}/${PUBKEY_COLLECTION}/${rkey}`
  if (typeof servedUri === 'string' && servedUri !== expectedUri) {
    throw new BindingVerificationError('binding-uri-mismatch')
  }
  const checked = await verifyPubkeyBindingRecord(accountDid, value)
  if (!checked.ok) {
    // A binding that FAILS its own signature is positive evidence of
    // tampering, not a wrong address — fail closed immediately, never
    // fall through to another PDS that might serve a "better" answer.
    throw new BindingVerificationError(checked.reason)
  }
  if (checked.deviceDid !== deviceDid) {
    // The PDS served a valid binding for a DIFFERENT device at this
    // device's rkey — the record does not bind the device asked for.
    throw new BindingVerificationError('binding-deviceDid-mismatch')
  }
  return {
    status: 'ok',
    binding: {
      deviceDid: checked.deviceDid,
      devicePublicKey: checked.devicePublicKey,
      devicePublicKeyBytes: checked.devicePublicKeyBytes,
      record: value as PubkeyRecord,
      // Placeholder: fetchAuthorBinding stamps the real attribution
      // based on how this PDS was chosen (L6).
      attribution: 'hint-unverified',
    },
  }
}

/**
 * Fetch + verify the binding for (`accountDid`, `deviceDid`) from the
 * author's PDS. PLC FIRST (H2): the author's PDS is resolved from
 * their DID document, and the binding is fetched from that PDS alone
 * — the caller's `authorPdsUrl` hint is consulted only when PLC yields
 * no PDS, or when it names the same PDS PLC resolved. A hint PDS that
 * disagrees with PLC is never fetched from: when signed out the hint
 * is the hub's own PDS URL, the exact party S3 was designed to
 * distrust, and a malicious hub running a fake PDS could otherwise
 * forge a binding for any author.
 *
 * Reason mapping (rel L20): a PLC-resolved PDS that 404s proves the
 * binding is absent ('binding-not-found' — the hub-substitution
 * signal); a PLC-resolved PDS that cannot be reached is a transient
 * failure ('binding-unavailable'); a PLC lookup that itself fails is
 * inconclusive ('binding-unknown' — the binding's existence is
 * unknown, and the hint is not consulted to paper over it). A
 * tampered binding fails closed immediately, never falling through
 * to another PDS that might serve a "better" answer. Throws
 * BindingVerificationError when no candidate yields a verified
 * binding.
 */
export async function fetchAuthorBinding(
  accountDid: string,
  deviceDid: string,
  fetchFn: FetchFn,
  options: FetchAuthorBindingOptions = {},
): Promise<VerifiedBinding> {
  const plc = await resolveViaPlcList(
    accountDid,
    fetchFn,
    plcUrlList(options.plcUrl, options.plcUrls),
  )
  if (plc.status === 'ok') {
    // PLC named the author's PDS: it is the only authority. The hint
    // is irrelevant here — if it names the same PDS it is the same
    // fetch, and if it names another it is untrusted.
    const outcome = await fetchBindingFromPds(plc.url, accountDid, deviceDid, fetchFn)
    if (outcome.status === 'ok') {
      return { ...outcome.binding, attribution: 'authoritative' }
    }
    if (outcome.status === 'not-found') {
      throw new BindingVerificationError('binding-not-found')
    }
    throw new BindingVerificationError('binding-unavailable')
  }
  if (plc.status === 'unavailable') {
    // The PLC lookup itself was inconclusive: the binding's existence
    // is unknown. Fail closed WITHOUT consulting the hint — a hint
    // answer here would let an untrusted PDS stand in for a lookup
    // that never happened.
    throw new BindingVerificationError('binding-unknown')
  }
  // PLC answered but names no PDS for the author — either the DID
  // document names none ('no-pds') or the DID is not registered in
  // any consulted directory ('not-registered', L6). The hint is the
  // only candidate left, and a binding fetched from it establishes
  // NO attribution: it is returned marked 'hint-unverified' so the
  // caller shows the recipe as unverified rather than bound to the
  // named author (display-name spoofing of an unregistered DID was
  // the L6 hole). Hub-local authors whose PLC the client was not
  // configured with still open — honestly labeled.
  if (options.authorPdsUrl) {
    const outcome = await fetchBindingFromPds(
      trimSlash(options.authorPdsUrl),
      accountDid,
      deviceDid,
      fetchFn,
    )
    if (outcome.status === 'ok') {
      return { ...outcome.binding, attribution: 'hint-unverified' }
    }
    if (outcome.status === 'not-found') {
      throw new BindingVerificationError(
        plc.status === 'not-registered'
          ? 'binding-not-registered'
          : 'binding-not-found',
      )
    }
    throw new BindingVerificationError('binding-unavailable')
  }
  throw new BindingVerificationError(
    plc.status === 'not-registered'
      ? 'binding-not-registered'
      : 'binding-not-found',
  )
}

// ---------------------------------------------------------------------------
// Trust-on-first-use device pins (the trust anchor for a deviceDid)
// ---------------------------------------------------------------------------

/** Pins: accountDid → deviceDid → first-seen ISO timestamp. */
export type DevicePins = Record<string, Record<string, string>>

export function loadDevicePins(kv: KeyValueStore): DevicePins {
  // L16: read through the shared corrupt-store path — damaged bytes
  // are quarantined (preserved) and registered, and read as empty.
  // A corrupt pin store is not a verification failure — start fresh.
  const read = readStoredJson(kv, DEVICE_PINS_KEY)
  if (read.status !== 'ok') return {}
  return filterDevicePins(read.value)
}

/** Drop malformed entries from a parsed pins value — one bad record never wipes the rest. */
function filterDevicePins(obj: unknown): DevicePins {
  if (typeof obj !== 'object' || obj === null) return {}
  const pins: DevicePins = {}
  for (const [did, devices] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof devices !== 'object' || devices === null) continue
    const per: Record<string, string> = {}
    for (const [deviceDid, at] of Object.entries(devices as Record<string, unknown>)) {
      if (typeof at === 'string') per[deviceDid] = at
    }
    pins[did] = per
  }
  return pins
}

/** 'known' when this author+device was pinned before, else 'new'. */
export function devicePinState(
  kv: KeyValueStore,
  accountDid: string,
  deviceDid: string,
): 'known' | 'new' {
  const pins = loadDevicePins(kv)
  return typeof pins[accountDid]?.[deviceDid] === 'string' ? 'known' : 'new'
}

/** Record the first sighting of an author+device (no-op when already pinned). */
export function recordDevicePin(
  kv: KeyValueStore,
  accountDid: string,
  deviceDid: string,
): void {
  // L16: never overwrite corrupt pins — the damaged bytes are
  // quarantined for restore, and a fresh pin would destroy the only
  // record of what was there. Restore clears the corruption record
  // first (backup.ts), so a restore over damaged pins still works.
  const read = readStoredJson(kv, DEVICE_PINS_KEY)
  if (read.status === 'corrupt') return
  const pins = read.status === 'ok' ? filterDevicePins(read.value) : {}
  if (typeof pins[accountDid]?.[deviceDid] === 'string') return
  if (!pins[accountDid]) pins[accountDid] = {}
  pins[accountDid][deviceDid] = new Date().toISOString()
  try {
    kv.setItem(DEVICE_PINS_KEY, JSON.stringify(pins))
  } catch {
    /* pin persistence is best-effort — verification already passed */
  }
}

/**
 * Replace the whole device-pins store (backup restore path). Entries
 * are filtered to the loadDevicePins shape — a malformed entry is
 * dropped, never written. The caller is restore, which validates the
 * payload first.
 */
export function saveDevicePins(kv: KeyValueStore, pins: DevicePins): void {
  const clean: DevicePins = {}
  for (const [accountDid, devices] of Object.entries(pins)) {
    if (typeof devices !== 'object' || devices === null) continue
    const per: Record<string, string> = {}
    for (const [deviceDid, at] of Object.entries(devices)) {
      if (typeof at === 'string') per[deviceDid] = at
    }
    clean[accountDid] = per
  }
  kv.setItem(DEVICE_PINS_KEY, JSON.stringify(clean))
}
