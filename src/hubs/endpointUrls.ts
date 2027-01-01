/**
 * Endpoint-URL scheme validation (Sec L14).
 *
 * User-configured PDS, AppView, and signaling URLs used to accept any
 * scheme, so a JWT (or a pairing handshake) could be sent over plain
 * http:// or ws:// to a non-local host, where anyone on the path reads
 * it. The rule now:
 *
 *   - https:// / wss://: always accepted.
 *   - http:// / ws://: accepted ONLY for loopback hosts — localhost,
 *     127.0.0.1, ::1, and 10.0.2.2 (the Android emulator's alias for the
 *     host loopback, where the dev PDS/AppView/signaling run). The
 *     built-in default hub uses exactly these.
 *   - anything else (other schemes, unparseable URLs, credentials
 *     embedded in the URL): refused.
 *
 * Enforcement is at the points where a URL enters the app or is first
 * used: addHub/updateHub (hub registry writes), the AtprotoClient
 * constructor (every XRPC call carries a JWT), saveAppViewUrl, and the
 * discover/binding fetch paths. A hub registry saved before this rule
 * keeps loading as-is (loadRegistry does not re-validate — dropping a
 * saved hub would strand the user), but its URLs fail closed the first
 * time they are used, with a plain-language error, so no token ever
 * goes out over plaintext to a remote host.
 *
 * TURN/STUN URLs (turn:/turns:/stun:/stuns:) are NOT validated here:
 * they are a different scheme family with no JWTs, and turn: is
 * plaintext by design (turns: is the encrypted form). Pairing-invite
 * signaling URLs are peer-supplied, not user-configured, and are
 * covered by the pairing trust model instead.
 */
/**
 * The loopback hosts plaintext is allowed for. F2 (2026-12-31
 * review): this list and the CSP connect-src (src/csp.ts) must name
 * exactly the same forms — validation once accepted 127.0.0.1/::1/
 * 10.0.2.2 while the CSP allowed only localhost, so those hubs
 * saved and then silently never connected. A unit test pins the
 * two together. 10.0.2.2 caveat: it is the Android emulator's
 * host-loopback alias; on a physical LAN it could name a real host,
 * so plaintext to it is only as safe as the user's choice to
 * configure that endpoint (the dev rig is the intended use).
 */
export const LOOPBACK_PLAINTEXT_HOSTS = [
  'localhost',
  '127.0.0.1',
  '::1',
  '10.0.2.2',
] as const

const LOOPBACK_HOSTS = new Set<string>(LOOPBACK_PLAINTEXT_HOSTS)

/** Hosts whose plaintext http/ws endpoints are loopback-only. */
export function isLoopbackHost(hostname: string): boolean {
  // WHATWG URL keeps the IPv6 brackets in .hostname ('[::1]').
  const bare = hostname.replace(/^\[|\]$/g, '')
  return LOOPBACK_HOSTS.has(bare.toLowerCase())
}

/**
 * Whether `url` is safe to send credentials over: an encrypted scheme,
 * or a plaintext scheme to a loopback host. False for anything
 * unparseable, credential-bearing, or plaintext to a remote host.
 * Never throws; the assert* variants below throw with UI copy.
 */
export function isSafeEndpointUrl(url: string, scheme: 'http' | 'ws'): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.username !== '' || parsed.password !== '') return false
  const encrypted = scheme === 'http' ? 'https:' : 'wss:'
  const plain = scheme === 'http' ? 'http:' : 'ws:'
  if (parsed.protocol === encrypted) return true
  if (parsed.protocol === plain) return isLoopbackHost(parsed.hostname)
  return false
}

/** Plain-language refusal for an unsafe endpoint URL (no URL credentials in it). */
export function unsafeEndpointMessage(url: string, label: string, scheme: 'http' | 'ws'): string {
  let detail = 'it could not be read as a URL'
  try {
    const parsed = new URL(url)
    if (parsed.username !== '' || parsed.password !== '') {
      detail = 'it has a username or password in it — put credentials in the sign-in fields, not the URL'
    } else if (parsed.protocol === (scheme === 'http' ? 'http:' : 'ws:')) {
      detail = `it uses plain ${parsed.protocol.slice(0, -1)} to ${parsed.hostname}, so your sign-in token would travel unencrypted`
    } else {
      detail = `it uses the ${parsed.protocol} scheme`
    }
  } catch {
    /* unparseable — keep the generic detail */
  }
  const secure = scheme === 'http' ? 'https://' : 'wss://'
  return (
    `${label} must use ${secure} — ${detail}. ` +
    `Plain ${scheme === 'http' ? 'http://' : 'ws://'} is only allowed for this device itself (localhost).`
  )
}

/** Throw (plain-language Error) unless `url` is a safe http(s) endpoint URL. */
export function assertSafeHttpUrl(url: string, label: string): void {
  if (!isSafeEndpointUrl(url, 'http')) {
    throw new Error(unsafeEndpointMessage(url, label, 'http'))
  }
}

/** Throw (plain-language Error) unless `url` is a safe ws(s) endpoint URL. */
export function assertSafeWsUrl(url: string, label: string): void {
  if (!isSafeEndpointUrl(url, 'ws')) {
    throw new Error(unsafeEndpointMessage(url, label, 'ws'))
  }
}

/**
 * Whether a hostname names a private, loopback, or link-local
 * address (M7) — the hosts a page-chosen photo URL must not reach
 * unless the user chose that host. Covers the
 * RFC1918 ranges, loopback (127/8, ::1, localhost), link-local
 * (169.254/16, fe80::/10), CGNAT (100.64/10), ULA (fc00::/7),
 * 0/8, and mDNS-style `.local` names. A public name that RESOLVES
 * to a private address is not detectable here (see header).
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true
  }
  if (host.includes(':')) {
    // IPv6 literal (URL.hostname keeps it bracketed; stripped above).
    if (host === '::1' || host === '::') return true
    const first = host.split(':')[0]
    const head = parseInt(first || '0', 16)
    if ((head & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((head & 0xfe00) === 0xfc00) return true // fc00::/7 unique-local
    // IPv4-mapped ::ffff:a.b.c.d — judge the embedded IPv4.
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPrivateOrLoopbackHost(mapped[1])
    return false
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!v4) return false
  const [a, b] = [Number(v4[1]), Number(v4[2])]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}
