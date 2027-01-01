import { defineConfig, type Plugin } from 'vite'
import { configDefaults } from 'vitest/config'
import react from '@vitejs/plugin-react'
import wasm from 'vite-plugin-wasm'
import { VitePWA } from 'vite-plugin-pwa'

/**
 * Content-Security-Policy (M-D), injected into the built index.html.
 *
 * Why build-only: the Vite dev server injects an inline HMR preamble
 * that script-src 'self' would block, breaking the dev loop outright.
 * The shipped artifact — what WebViews and browsers actually run — is
 * the build, so the policy lives there. Directive rationale:
 *  - script-src 'self' + 'wasm-unsafe-eval': no inline or third-party
 *    script execution, and no JS eval — but WebAssembly compilation
 *    is allowed, because libsodium (identity/friends crypto) and the
 *    Automerge migration chunk are WASM. Without the wasm allowance
 *    identity creation fails and half the app silently never starts
 *    (caught by the e2e gate on the first CSP run — exactly what the
 *    gate is for). With the (currently sink-free) escaping rendering
 *    this is the defense-in-depth layer: a future stored-XSS bug
 *    still can't run script.
 *  - connect-src: hubs, PDS and AppView endpoints are user-configured
 *    arbitrary origins, so TLS schemes are open (https:/wss:); plain
 *    http/ws is allowed ONLY for loopback, which is where the dev
 *    rig's endpoints live (http://localhost:3210 etc.).
 *  - img-src: recipe photos are data URLs, blob URLs, or remote https.
 *  - style-src 'unsafe-inline': React style props emit style
 *    ATTRIBUTES (e.g. DiscoverPanel), which CSP governs; stylesheets
 *    themselves are same-origin files.
 *  - object-src 'none', base-uri/form-action 'self': no plugins, no
 *    base hijack, no form exfiltration.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "connect-src 'self' https: wss: http://localhost:* ws://localhost:*",
  "img-src 'self' data: blob: https:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

function cspMeta(): Plugin {
  return {
    name: 'longtable-csp',
    apply: 'build',
    transformIndexHtml: {
      order: 'pre',
      // String replacement, not a tag descriptor: Vite HTML-escapes
      // descriptor attribute values (every ' became &#39;), which a
      // browser would decode — but a policy nobody can grep verbatim
      // is a policy nobody audits. This writes the exact bytes.
      handler: (html) =>
        html.replace(
          '<head>',
          `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`,
        ),
    },
  }
}

export default defineConfig({
  plugins: [
    cspMeta(),
    wasm(),
    react(),
    VitePWA({
      // We register the service worker manually in main.tsx so we can pass
      // updateViaCache: 'all' (lets repeat visits serve everything, including
      // the SW script itself, with zero network requests).
      injectRegister: false,
      registerType: 'autoUpdate',
      manifest: {
        name: 'Longtable',
        short_name: 'Longtable',
        description: 'Local-first recipe box. Your recipes, on your device.',
        theme_color: '#2f5233',
        background_color: '#f7f4ec',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        scope: '/',
        icons: [
          { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          {
            src: '/maskable-icon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        // Precache the entire app shell. The per-file limit is
        // load-bearing (Rel L7): the Phase 0 recovery migration chunk
        // (the Automerge WASM, pulled in dynamically by
        // src/store/migrateFromAutomerge.ts) still ships and exceeds
        // Workbox's 2 MiB default — a file over the limit is silently
        // left OUT of the precache, and the migration would then fail
        // offline. Measured 2026-11-21 (production build, pinned
        // @automerge/automerge 3.5.0): the largest precached file is
        // automerge_wasm_bg at 3,644,225 bytes; next are index
        // (~961 KB) and libsodium-wrappers (~535 KB). The limit is
        // 4 MiB — the largest file plus ~15% headroom — tightened
        // from the old 6 MiB, which was set when the chunk was
        // unmeasured. Revisit the limit if the Automerge version (and
        // its WASM size) ever changes; the limit can only come down to
        // the 2 MiB default when the migration retires (see
        // migrateFromAutomerge.ts: why Automerge still ships).
        globPatterns: ['**/*.{js,css,html,svg,png,ico,wasm,woff2}'],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        navigateFallback: 'index.html',
        cleanupOutdatedCaches: true,
        skipWaiting: true,
        clientsClaim: true,
      },
    }),
  ],
  test: {
    environment: 'node',
    // signaling/server.test.mjs, hub/*.test.mjs and
    // services/atproto-testnet/plc-check.test.mjs are node:test
    // suites (run with `node --test ...`); vitest's default collection
    // picks up *.test.mjs and reports them as failed suites ("No test
    // suite found"), so exclude them here. The files and their
    // node --test invocation stay intact.
    exclude: [
      ...configDefaults.exclude,
      'signaling/server.test.mjs',
      'hub/web-server.test.mjs',
      'hub/turn-config.test.mjs',
      'hub/check-staged-deps.test.mjs',
      'services/atproto-testnet/plc-check.test.mjs',
    ],
  },
})
