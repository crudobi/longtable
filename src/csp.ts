/**
 * Content-Security-Policy for the built app (M-D), injected into
 * dist/index.html by vite.config.ts. Kept in src/ so unit tests can
 * pin it against endpoint validation (F2, 2026-12-31 review):
 * validation (src/hubs/endpointUrls.ts) accepts plaintext http/ws
 * ONLY for loopback hosts — localhost, 127.0.0.1, ::1, and 10.0.2.2
 * (the Android emulator's host-loopback alias) — so connect-src must
 * allow exactly those plaintext forms, or a hub entered with
 * 127.0.0.1 endpoints passes validation, saves, and then silently
 * never connects (the CSP blocked what validation promised).
 * Widening to the loopback forms is safe in the same way localhost
 * already was: plaintext is still refused to every non-loopback
 * host by validation, and the CSP only ever permits connections the
 * app itself initiates to endpoints the user configured. (10.0.2.2
 * caveat, recorded in endpointUrls.ts: on a physical LAN that
 * address could be a real host — but reaching it still requires the
 * user to configure an endpoint naming it, exactly as with any
 * hub URL.)
 *
 * Directive rationale:
 *  - script-src 'self' + 'wasm-unsafe-eval': no inline or third-party
 *    script execution, and no JS eval — but WebAssembly compilation
 *    is allowed, because libsodium (identity/friends crypto) and the
 *    Automerge migration chunk are WASM.
 *  - connect-src: hubs, PDS and AppView endpoints are user-configured
 *    arbitrary origins, so TLS schemes are open (https:/wss:); plain
 *    http/ws is allowed ONLY for the loopback forms above.
 *  - img-src: recipe photos are data URLs, blob URLs, or remote https.
 *  - style-src 'unsafe-inline': React style props emit style
 *    ATTRIBUTES, which CSP governs; stylesheets are same-origin.
 *  - object-src 'none', base-uri/form-action 'self': no plugins, no
 *    base hijack, no form exfiltration.
 */
export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "connect-src 'self' https: wss: http://localhost:* ws://localhost:* " +
    'http://127.0.0.1:* ws://127.0.0.1:* http://[::1]:* ws://[::1]:* ' +
    'http://10.0.2.2:* ws://10.0.2.2:*',
  "img-src 'self' data: blob: https:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')
