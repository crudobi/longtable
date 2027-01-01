import { defineConfig, type Plugin } from 'vite'
import { configDefaults } from 'vitest/config'
import react from '@vitejs/plugin-react'
import wasm from 'vite-plugin-wasm'
import { VitePWA } from 'vite-plugin-pwa'
import { CSP } from './src/csp'

/**
 * Content-Security-Policy (M-D), injected into the built index.html.
 * The policy itself lives in src/csp.ts (with its rationale) so unit
 * tests can pin it against endpoint validation (F2).
 *
 * Why build-only: the Vite dev server injects an inline HMR preamble
 * that script-src 'self' would block, breaking the dev loop outright.
 * The shipped artifact — what WebViews and browsers actually run — is
 * the build, so the policy lives there.
 */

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
