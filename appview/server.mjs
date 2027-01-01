/**
 * server.mjs — AppView HTTP API (plain node:http, JSON) + app factory.
 *
 * createAppView() wires the index, the verified-repo provider and the
 * ingestor together and registers the ingestor as ingest.mjs's default so
 * tests can call the module-level ingestClaim() hook against the live app.
 */
import http from 'node:http'
import path from 'node:path'
import { RecipeIndex } from './db.mjs'
import { createVerifiedRepoProvider } from './verify.mjs'
import { createIngestor, setDefaultIngestor } from './ingest.mjs'
import { createMediaCache, safeMediaContentType } from './media.mjs'

/**
 * M12 — per-IP fixed-window rate limiter for the public AppView API.
 * The AppView was an unauthenticated, un-rate-limited open endpoint;
 * one client could flood /search, /author/ and /media/ without bound.
 * Default: 300 requests per 60 s per source IP (far above any
 * legitimate client — the app issues a handful of reads per view —
 * and low enough to blunt a flood). Over-limit requests get 429 with
 * Retry-After; the limiter is in-memory per process, which is the
 * right scope for a single-hub daemon.
 */
export const DEFAULT_RATE_LIMIT = { windowMs: 60_000, maxRequests: 300 }
export const MAX_SEARCH_Q_CHARS = 500
export const MAX_SEARCH_INGREDIENTS = 20
// Int L2: /search pages through matches instead of a silent top-100.
// limit defaults to 100 (the old cap) and is clamped to 1..100;
// offset defaults to 0. Both must be plain integers — anything else
// is a 400, not a silent reinterpretation.
export const MAX_SEARCH_LIMIT = 100
export const DEFAULT_SEARCH_LIMIT = 100
// L9: offset was unbounded — a huge offset is a deep-scan paging
// request (SQLite walks and discards every skipped row). Cap it far
// above any real index size a hub serves; past it is a 400.
export const MAX_SEARCH_OFFSET = 100_000

function parseSearchPage(url) {
  const limitRaw = url.searchParams.get('limit')
  const offsetRaw = url.searchParams.get('offset')
  const limit = limitRaw === null ? DEFAULT_SEARCH_LIMIT : Number(limitRaw)
  const offset = offsetRaw === null ? 0 : Number(offsetRaw)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    return { error: `limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}` }
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_SEARCH_OFFSET) {
    return { error: `offset must be an integer between 0 and ${MAX_SEARCH_OFFSET}` }
  }
  return { limit, offset }
}

// N-L2: the rate-limiter `windows` Map used to grow without bound —
// one entry per source IP, never deleted (unbounded under IP rotation,
// e.g. IPv6 cycling). Prune expired windows once the map gets large;
// the prune itself is throttled so a flood of distinct IPs cannot turn
// every check into a full-map scan. Entries inside their window are
// never pruned, so live counting is unaffected.
//
// M5 (2026-12-31 review): that bounded steady state, not the flood
// case — within one window every new source IP still added an entry
// with no cap, so a spoofed/distributed flood grew memory without
// bound for the window's duration. The map now has a HARD cap
// (MAX_RATE_LIMIT_WINDOWS). A new IP arriving at the cap first
// triggers a prune of expired windows; if nothing was prunable it is
// NOT inserted — it shares one overflow bucket instead, so aggregate
// flood traffic past maxRequests in the window is rejected (429)
// while already-tracked IPs keep their own exact counts. Memory is
// bounded by the cap regardless of source-IP churn.
export const MAX_RATE_LIMIT_WINDOWS = 10_000
const RATE_LIMIT_PRUNE_THRESHOLD = 1000
export function createRateLimiter(
  { windowMs, maxRequests } = DEFAULT_RATE_LIMIT,
  { maxWindows = MAX_RATE_LIMIT_WINDOWS } = {},
) {
  const windows = new Map() // ip -> { start, count }
  let overflow = null // shared bucket for new IPs past the hard cap
  let lastPruneAt = 0
  function prune(now = Date.now()) {
    for (const [ip, w] of windows) {
      if (now - w.start >= windowMs) windows.delete(ip)
    }
    if (overflow && now - overflow.start >= windowMs) overflow = null
    lastPruneAt = now
    return windows.size
  }
  return {
    check(ip) {
      const now = Date.now()
      if (windows.size >= RATE_LIMIT_PRUNE_THRESHOLD && now - lastPruneAt >= windowMs) {
        prune(now)
      }
      const w = windows.get(ip)
      if (w && now - w.start < windowMs) {
        if (w.count >= maxRequests) {
          return { allowed: false, retryAfterMs: windowMs - (now - w.start) }
        }
        w.count++
        return { allowed: true, retryAfterMs: 0 }
      }
      // New or expired IP. An expired entry reuses its slot; a new IP
      // needs a free slot under the hard cap.
      if (!w && windows.size >= maxWindows) {
        // At the cap: prune expired windows (throttled to once a
        // second so the flood cannot force a full scan per request),
        // then re-check before falling back to the overflow bucket.
        if (now - lastPruneAt >= 1000) prune(now)
        if (windows.size >= maxWindows) {
          if (!overflow || now - overflow.start >= windowMs) {
            overflow = { start: now, count: 1 }
            return { allowed: true, retryAfterMs: 0 }
          }
          if (overflow.count >= maxRequests) {
            return { allowed: false, retryAfterMs: windowMs - (now - overflow.start) }
          }
          overflow.count++
          return { allowed: true, retryAfterMs: 0 }
        }
      }
      windows.set(ip, { start: now, count: 1 })
      return { allowed: true, retryAfterMs: 0 }
    },
    prune,
    get size() {
      return windows.size
    },
  }
}

// The AppView is a PUBLIC read API: the Longtable app (origin
// https://localhost in Capacitor, or any other hub client) fetches it
// cross-origin, so every response carries CORS headers. Without them the
// WebView blocks the app from reading search results at all.
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
  'access-control-max-age': '86400',
}

// L9: malformed percent-encoding in a path segment is a client
// error (400), not a 500. decodeURIComponent throws URIError on
// sequences like %E0%A4%A; every route that decodes a segment goes
// through here and answers 400 instead of the catch-all 500.
function decodeSegment(res, segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    sendJson(res, 400, { error: 'malformed percent-encoding in path' })
    return null
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    // N-L10: JSON endpoints carry nosniff, like the media + web-server
    // responses already do.
    'x-content-type-options': 'nosniff',
    ...CORS_HEADERS,
  })
  res.end(body)
}

/**
 * Serving rule (S2): a row is served only if it carries all three
 * device-signature fields. Rows indexed before C2 carry NULLs until a
 * verified reconcile re-upserts them; they stay in the store (so the
 * startup/periodic sweep can find their DID and re-verify them) but
 * are never served on /search, /recipe/ or /author/ in the meantime.
 * An unverified /recipe/ is a 404, indistinguishable from absent.
 */
function isVerifiedRow(row) {
  return Boolean(row?.deviceDid && row?.deviceSignature && row?.deviceKey)
}

export function createAppView({
  dbPath = './appview.db',
  pdsUrl = 'http://localhost:2583',
  plcUrl = 'http://localhost:2582',
  mediaDir,
  repoStateProvider,
  fetchImpl,
  log = console,
  rateLimit = DEFAULT_RATE_LIMIT,
  firehoseCursorPath,
} = {}) {
  const limiter = createRateLimiter(rateLimit)
  const index = new RecipeIndex(dbPath)
  // Public media cache: one directory next to the index DB by default.
  // With an in-memory index and no explicit dir, the cache is disabled
  // (unit tests pass a tmp dir when they exercise it).
  const media =
    mediaDir || dbPath !== ':memory:'
      ? createMediaCache({
          dir: mediaDir ?? path.join(path.dirname(path.resolve(dbPath)), 'media'),
          pdsUrl,
          fetchImpl: fetchImpl ?? fetch,
          log,
        })
      : null
  const provider =
    repoStateProvider ?? createVerifiedRepoProvider({ pdsUrl, plcUrl, fetchImpl })
  // H1/H3: the ingestor purges media for swept recipes (via the cache)
  // and persists the firehose cursor next to the DB (default path when
  // the caller does not pass one and the DB is on disk).
  const ingestor = createIngestor({
    index,
    repoStateProvider: provider,
    pdsUrl,
    log,
    fetchImpl,
    media,
    firehoseCursorPath:
      firehoseCursorPath ??
      (dbPath !== ':memory:' ? path.join(path.dirname(path.resolve(dbPath)), 'firehose-cursor.json') : undefined),
  })
  setDefaultIngestor(ingestor)

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS)
        return res.end()
      }
      // M12: per-IP rate limit on every non-preflight request.
      const ip = req.socket?.remoteAddress ?? 'unknown'
      const limit = limiter.check(ip)
      if (!limit.allowed) {
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': String(Math.ceil(limit.retryAfterMs / 1000)),
          // N-L10 (same class as sendJson): the 429 body is JSON too.
          'x-content-type-options': 'nosniff',
          ...CORS_HEADERS,
        })
        return res.end(JSON.stringify({ error: 'rate limited' }))
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname

      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true })
      }
      if (req.method === 'GET' && path === '/stats') {
        return sendJson(res, 200, {
          ...ingestor.stats,
          total: index.count(),
          unverified: index.countUnverified(),
          fts5: index.ftsEnabled,
          media: media ? media.stats : null,
        })
      }
      if (req.method === 'GET' && path.startsWith('/media/')) {
        const parts = path.split('/').filter(Boolean) // ['media', did, cid]
        if (parts.length === 3 && media) {
          const did = decodeSegment(res, parts[1])
          if (did === null) return
          const cid = decodeSegment(res, parts[2])
          if (cid === null) return
          // M12 (media gating): only serve a blob an indexed recipe of
          // this DID actually references. Without this the cache was an
          // open blob-fetch oracle for any (did, cid) the caller named.
          // The 404 is indistinguishable from a cache miss, on purpose.
          if (index.hasImage(did, cid)) {
            const blob = await media.get(did, cid)
            if (blob) {
              // H2: serve through the Content-Type allowlist, not the
              // PDS-supplied type — a non-image blob is served as
              // application/octet-stream + attachment, and every media
              // response carries nosniff + a sandboxing CSP so that even
              // a sniffed type cannot execute in the AppView origin.
              const contentType = safeMediaContentType(blob.contentType)
              res.writeHead(200, {
                'content-type': contentType,
                'content-length': blob.bytes.length,
                'cache-control': 'public, max-age=31536000, immutable',
                'x-content-type-options': 'nosniff',
                'content-security-policy': "default-src 'none'; sandbox",
                ...(contentType === 'application/octet-stream'
                  ? { 'content-disposition': 'attachment' }
                  : {}),
                'x-longtable-media-cache': blob.fromCache ? 'hit' : 'miss',
                ...CORS_HEADERS,
              })
              return res.end(blob.bytes)
            }
          }
        }
        return sendJson(res, 404, { error: 'media not found' })
      }
      if (req.method === 'GET' && path === '/search') {
        const q = url.searchParams.get('q') ?? undefined
        const ingParam = url.searchParams.get('ingredients')
        const ingredients = ingParam
          ? ingParam.split(',').map((s) => s.trim()).filter(Boolean)
          : []
        // M4(int): bound the query — an unbounded q + ingredient list
        // was one unbounded FTS/LIKE parse per request.
        if (q !== undefined && q.length > MAX_SEARCH_Q_CHARS) {
          return sendJson(res, 400, { error: `q exceeds ${MAX_SEARCH_Q_CHARS} characters` })
        }
        if (ingredients.length > MAX_SEARCH_INGREDIENTS) {
          return sendJson(res, 400, { error: `at most ${MAX_SEARCH_INGREDIENTS} ingredients` })
        }
        // Int L2: paged results + total. The verified-only filter
        // runs in SQL (not as a post-filter) so LIMIT/OFFSET apply
        // after it — a page never comes back short because an
        // unverified row sat in it.
        const page = parseSearchPage(url)
        if (page.error) return sendJson(res, 400, { error: page.error })
        const results = index.search({ q, ingredients, limit: page.limit, offset: page.offset, verifiedOnly: true })
        const total = index.searchCount({ q, ingredients, verifiedOnly: true })
        return sendJson(res, 200, { results, total, limit: page.limit, offset: page.offset })
      }
      if (req.method === 'GET' && path.startsWith('/recipe/')) {
        const parts = path.split('/').filter(Boolean) // ['recipe', did, rkey]
        if (parts.length === 3) {
          const did = decodeSegment(res, parts[1])
          if (did === null) return
          const rkey = decodeSegment(res, parts[2])
          if (rkey === null) return
          const recipe = index.getRecipe(did, rkey)
          if (recipe && isVerifiedRow(recipe)) return sendJson(res, 200, recipe)
        }
        return sendJson(res, 404, { error: 'recipe not found' })
      }
      if (req.method === 'GET' && path.startsWith('/author/')) {
        const did = decodeSegment(res, path.slice('/author/'.length))
        if (did === null) return
        if (!did) return sendJson(res, 404, { error: 'author not found' })
        // N-L3: the verified-only filter runs in SQL (not as a
        // post-filter after LIMIT 100) so a page never comes back short
        // because an unverified row sat in it; limit/offset page like
        // /search (same validation, same defaults).
        const page = parseSearchPage(url)
        if (page.error) return sendJson(res, 400, { error: page.error })
        const results = index.byAuthor(did, { limit: page.limit, offset: page.offset, verifiedOnly: true })
        const total = index.byAuthorCount(did, { verifiedOnly: true })
        return sendJson(res, 200, { did, results, total, limit: page.limit, offset: page.offset })
      }
      return sendJson(res, 404, { error: 'not found' })
    } catch (err) {
      log.error?.(`[appview] request error: ${err?.stack ?? err}`)
      return sendJson(res, 500, { error: 'internal error' })
    }
  })

  // L9: explicit server timeouts. Node's defaults leave headers/body
  // trickle and idle keep-alive sockets effectively unbounded for a
  // public read API: a slow-loris client could pin connections
  // forever. These are far above any legitimate AppView read.
  server.headersTimeout = 10_000
  server.requestTimeout = 30_000
  server.keepAliveTimeout = 5_000
  server.timeout = 30_000

  return {
    index,
    ingestor,
    media,
    server,
    stats: ingestor.stats,
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.removeListener('error', reject)
          resolve(server.address())
        })
      })
    },
    async close() {
      ingestor.close()
      // L9: server.close() waits for keep-alive sockets to drain on
      // their own — an idle client could hang shutdown indefinitely.
      // Close idle connections explicitly (Node >= 18.2); in-flight
      // requests still finish.
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeIdleConnections?.()
      })
      index.close()
    },
  }
}
