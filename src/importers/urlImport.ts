import type { RecipeInput } from '../types'
import { blobToDataUrl, MAX_PHOTO_BYTES } from './photoImport'
import { normalizeRecipeYield, normalizeTags } from './contract'
import { stepsFromInstructions } from './howtoSteps'
import { isoDurationToMinutes } from './isoDuration'

/**
 * URL recipe importer.
 *
 * SECURITY/AUDIT NOTE: URL import is strictly user-initiated (paste a
 * link, tap "Fetch") and clearly labeled in the UI. It is NOT the only
 * fetch() in the app — Discover/binding (src/public/), hub endpoints,
 * and publishing also fetch — but it is the only path that fetches a
 * page (and page-chosen photo URLs) from an arbitrary site the user
 * pasted, so its bounds are strict (M7, 2026-12-31 review): the page
 * fetch times out and its body is read as a stream under a hard byte
 * cap; each photo likewise streams under MAX_PHOTO_BYTES and is
 * aborted the moment it crosses the cap, never fully buffered first;
 * and a photo URL naming a private/loopback host is refused unless
 * the user-entered page itself is on that same host (a public page
 * must not be able to make the app GET LAN addresses). Redirects are
 * checked the same way via the response's final URL. Residual: a
 * public hostname that resolves to a private address (DNS rebinding)
 * cannot be detected from a browser/WebView fetch — the caps and
 * timeout still bound what such a fetch can do.
 *
 * PHOTOS (H10): a page's photo URLs are NOT stored as remote URLs. A
 * stored `https://…` photo can never be published (publishRecipe only
 * uploads data URLs), breaks offline viewing, and points at a server
 * the author does not control. So the importer fetches each photo,
 * checks it is really an image under the byte cap, and stores the
 * downscaled data URL via the photoImport path — the same path local
 * attaches use. A photo that cannot be fetched, is not an image, or is
 * over the cap is DROPPED and named in `photoWarnings`; the recipe
 * still imports (a photo is never worth losing the recipe over).
 */

/** Longest a photo fetch may hang before the photo is dropped. */
export const PHOTO_FETCH_TIMEOUT_MS = 15_000
/** Longest the page fetch itself may hang before the import fails. */
export const PAGE_FETCH_TIMEOUT_MS = 20_000
/**
 * Hard cap on the page body (M7): recipe HTML with inline JSON-LD is
 * rarely over 1–2 MiB; 5 MiB is generous headroom while bounding what
 * a hostile or broken page can make the app buffer and parse.
 */
export const MAX_PAGE_BYTES = 5 * 1024 * 1024
/** Most photos kept from one page (matches the store's per-recipe cap). */
export const MAX_URL_PHOTOS = 20

/** What a URL import returns: the prefill plus any photos left out. */
export interface UrlImportResult {
  recipe: Partial<RecipeInput>
  /** One plain sentence per photo dropped, naming the URL + the reason. */
  photoWarnings: string[]
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

export interface UrlImportOptions {
  /** Fetch implementation (default: global fetch). Injectable for tests. */
  fetchFn?: FetchFn
  /**
   * Downscale fetched bytes to a data URL (default: photoImport's
   * blobToDataUrl). Injectable for tests — node/jsdom have no canvas.
   */
  toDataUrl?: (blob: Blob) => Promise<string>
  /**
   * The user-entered page URL the photo URLs came from (M7). A photo
   * on a private/loopback host is fetched only when it is the SAME
   * host as this page — the user chose to import from that host, so
   * its own photos are in scope; a public page pointing at LAN
   * addresses is not. Absent (direct fetchRemotePhotos callers):
   * private/loopback photo hosts are always refused.
   */
  pageUrl?: string
}

export class UrlImportError extends Error {
  readonly code: 'network' | 'http' | 'parse'
  constructor(code: 'network' | 'http' | 'parse', message: string) {
    super(message)
    this.name = 'UrlImportError'
    this.code = code
  }
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new UrlImportError('parse', 'Paste a recipe page URL first.')
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    return new URL(withScheme).toString()
  } catch {
    throw new UrlImportError('parse', 'That does not look like a valid URL.')
  }
}

/**
 * Whether a hostname names a private, loopback, or link-local
 * address (M7) — the hosts a page-chosen photo URL must not reach
 * unless the user-entered page is on the same host. Covers the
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

/**
 * Why a page-chosen photo URL must not be fetched, or null when it
 * may (M7): non-http(s) schemes, embedded credentials, and
 * private/loopback hosts other than the user-entered page's own host
 * are refused before any request is made.
 */
function photoUrlRefusal(href: string, pageUrl?: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(href)
  } catch {
    return 'it is not a valid URL'
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `it uses the ${parsed.protocol} scheme, not http or https`
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'it has a username or password embedded in it'
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    let pageHost = ''
    try {
      pageHost = pageUrl ? new URL(pageUrl).hostname : ''
    } catch {
      pageHost = ''
    }
    const bare = (h: string) => h.replace(/^\[|\]$/g, '').toLowerCase()
    if (!pageHost || bare(pageHost) !== bare(parsed.hostname)) {
      return 'it points at a private or local-network address, which a web page may not make this app fetch'
    }
  }
  return null
}

/** Thrown by readBodyCapped when a streamed body crosses its cap. */
class BodyTooLargeError extends Error {
  constructor() {
    super('body too large')
    this.name = 'BodyTooLargeError'
  }
}

/**
 * Read a response body as a stream under a hard byte cap (M7, the
 * appview/media.mjs pattern): chunks are counted as they arrive and
 * the read is cancelled the moment the cap is crossed, so a chunked
 * or content-length-lying server can never make the app buffer more
 * than the cap plus one chunk. Falls back to arrayBuffer()/text()
 * with a post-read cap check only when the response exposes no
 * readable stream (test doubles; real fetch always has one).
 */
async function readBodyCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const body = (res as { body?: ReadableStream<Uint8Array> | null }).body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new BodyTooLargeError()
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const out = new Uint8Array(total)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.byteLength
    }
    return out
  }
  if (typeof res.arrayBuffer === 'function') {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) throw new BodyTooLargeError()
    return buf
  }
  const text = await res.text()
  const buf = new TextEncoder().encode(text)
  if (buf.byteLength > maxBytes) throw new BodyTooLargeError()
  return buf
}

/** Fetch a page and prefill recipe fields from its metadata. */
export async function importRecipeFromUrl(
  rawUrl: string,
  options: UrlImportOptions = {},
): Promise<UrlImportResult> {
  const fetchFn: FetchFn =
    options.fetchFn ?? ((url, init) => fetch(url, init))
  const url = normalizeUrl(rawUrl)
  let res: Response
  try {
    // M7: the page fetch times out like the photo fetches do — a
    // slow or hung page must fail the import, never pin it.
    res = await fetchFn(url, {
      headers: { accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS),
    })
  } catch (e) {
    if (e instanceof Error && e.name === 'TimeoutError') {
      throw new UrlImportError(
        'network',
        'That page took too long to answer. Check the link and try again, ' +
          'or copy the ingredients and steps by hand.',
      )
    }
    // A failed fetch in the browser is almost always CORS (or the host being
    // unreachable); either way the page cannot be read cross-origin.
    throw new UrlImportError(
      'network',
      'Could not read that page — the site blocked cross-origin reading. ' +
        'Copy the ingredients and steps by hand instead.',
    )
  }
  if (!res.ok) {
    throw new UrlImportError('http', `The page returned HTTP ${res.status}.`)
  }
  // M7: a redirect is page-chosen too — if the final URL landed on a
  // private/loopback host the user did not enter, refuse the body
  // (the request already happened; nothing is read or parsed).
  if (res.url) {
    const refusal = photoUrlRefusal(res.url, url)
    if (refusal) {
      throw new UrlImportError(
        'network',
        'That link redirected somewhere this app will not read: ' + refusal + '.',
      )
    }
  }
  let html: string
  try {
    // M7: streamed under a hard cap — res.text() buffered unbounded.
    html = new TextDecoder().decode(await readBodyCapped(res, MAX_PAGE_BYTES))
  } catch (e) {
    if (e instanceof BodyTooLargeError) {
      throw new UrlImportError(
        'parse',
        `That page is larger than the ${MAX_PAGE_BYTES / (1024 * 1024)} MB ` +
          'import limit. Copy the ingredients and steps by hand instead.',
      )
    }
    throw new UrlImportError(
      'network',
      'Could not read that page — the site blocked cross-origin reading. ' +
        'Copy the ingredients and steps by hand instead.',
    )
  }
  const recipe = parseRecipeHtml(html, url)
  // H10: re-host the page's photos as data URLs (see the header). The
  // recipe text imports even when every photo is dropped.
  const { photos, warnings } = await fetchRemotePhotos(
    recipe.photos ?? [],
    { ...options, pageUrl: url },
  )
  return { recipe: { ...recipe, photos }, photoWarnings: warnings }
}

/**
 * Fetch remote photo URLs and re-host them as data URLs. Each failure
 * drops just that photo and records a warning — a photo host being down
 * must never lose the recipe. `fetchFn`/`toDataUrl` come from
 * UrlImportOptions (see importRecipeFromUrl).
 */
export async function fetchRemotePhotos(
  urls: string[],
  options: UrlImportOptions = {},
): Promise<{ photos: string[]; warnings: string[] }> {
  const fetchFn: FetchFn =
    options.fetchFn ?? ((url, init) => fetch(url, init))
  const toDataUrl = options.toDataUrl ?? blobToDataUrl
  const photos: string[] = []
  const warnings: string[] = []
  const seen = new Set<string>()
  for (const raw of urls) {
    const href = raw.trim()
    if (!href || seen.has(href)) continue
    seen.add(href)
    if (photos.length >= MAX_URL_PHOTOS) {
      warnings.push(
        `Photo ${href} was left out: only the first ${MAX_URL_PHOTOS} photos from a page are kept.`,
      )
      continue
    }
    // M7: page-chosen photo URLs are refused BEFORE any request when
    // they name a private/loopback host (other than the entered
    // page's own), a non-http(s) scheme, or embedded credentials.
    const refusal = photoUrlRefusal(href, options.pageUrl)
    if (refusal) {
      warnings.push(`Photo ${href} was left out: ${refusal}.`)
      continue
    }
    try {
      const res = await fetchFn(href, {
        signal: AbortSignal.timeout(PHOTO_FETCH_TIMEOUT_MS),
      })
      // M7: a redirect to a private/loopback host is page-chosen
      // too — drop the photo without reading the body.
      if (res.url) {
        const redirectRefusal = photoUrlRefusal(res.url, options.pageUrl)
        if (redirectRefusal) {
          warnings.push(
            `Photo ${href} was left out: it redirected somewhere this app will not fetch (${redirectRefusal}).`,
          )
          continue
        }
      }
      if (!res.ok) {
        warnings.push(`Photo ${href} was left out: the photo server returned HTTP ${res.status}.`)
        continue
      }
      const contentType = res.headers?.get?.('content-type') ?? ''
      if (contentType && !contentType.toLowerCase().startsWith('image/')) {
        warnings.push(
          `Photo ${href} was left out: the server returned ${contentType.split(';')[0] || 'a non-image response'}, not an image.`,
        )
        continue
      }
      const declared = Number(res.headers?.get?.('content-length') ?? '')
      if (Number.isFinite(declared) && declared > MAX_PHOTO_BYTES) {
        warnings.push(
          `Photo ${href} was left out: it is larger than the ${MAX_PHOTO_BYTES / (1024 * 1024)} MB photo limit.`,
        )
        continue
      }
      // M7: streamed under the cap and aborted the moment it is
      // crossed — arrayBuffer() buffered the whole body first, so a
      // chunked/lying server streamed unbounded bytes into memory.
      let buf: Uint8Array
      try {
        buf = await readBodyCapped(res, MAX_PHOTO_BYTES)
      } catch (e) {
        if (e instanceof BodyTooLargeError) {
          warnings.push(
            `Photo ${href} was left out: it is larger than the ${MAX_PHOTO_BYTES / (1024 * 1024)} MB photo limit.`,
          )
          continue
        }
        throw e
      }
      if (buf.byteLength === 0) {
        warnings.push(`Photo ${href} was left out: the server returned an empty file.`)
        continue
      }
      const blob = new Blob([buf.buffer as ArrayBuffer], {
        type: contentType.split(';')[0].trim() || 'image/jpeg',
      })
      photos.push(await toDataUrl(blob))
    } catch (e) {
      // Timeout, CORS, DNS, a downscale failure — the photo is dropped
      // and the reason is named; the import goes on without it.
      const why =
        e instanceof Error && e.name === 'TimeoutError'
          ? 'the photo server took too long to answer'
          : 'the photo could not be read (the photo server may block cross-origin reads)'
      warnings.push(`Photo ${href} was left out: ${why}.`)
    }
  }
  return { photos, warnings }
}

function metaContent(doc: Document, property: string): string | undefined {
  const el = doc.querySelector(`meta[property="${property}"], meta[name="${property}"]`)
  return el?.getAttribute('content')?.trim() || undefined
}

interface JsonLdRecipeNode {
  '@type'?: string | string[]
  name?: string
  recipeIngredient?: string[]
  recipeInstructions?: unknown
  image?: string | string[] | { url?: string } | Array<{ url?: string }>
  description?: string
  recipeYield?: string | number | string[]
  author?: string | { name?: string } | Array<string | { name?: string }>
  keywords?: string | string[]
  prepTime?: string
  cookTime?: string
  totalTime?: string
}

function isRecipeNode(node: unknown): node is JsonLdRecipeNode {
  if (typeof node !== 'object' || node === null) return false
  const t = (node as JsonLdRecipeNode)['@type']
  const types = Array.isArray(t) ? t : [t]
  return types.some((x) => typeof x === 'string' && x.toLowerCase() === 'recipe')
}

function findRecipeNode(payload: unknown): JsonLdRecipeNode | undefined {
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = findRecipeNode(item)
      if (found) return found
    }
    return undefined
  }
  if (typeof payload !== 'object' || payload === null) return undefined
  if (isRecipeNode(payload)) return payload
  const rec = payload as Record<string, unknown>
  // JSON-LD often nests the recipe under @graph.
  if (Array.isArray(rec['@graph'])) return findRecipeNode(rec['@graph'])
  return undefined
}

function photosFromImage(image: JsonLdRecipeNode['image']): string[] {
  if (!image) return []
  const urls: string[] = []
  const push = (u: unknown) => {
    if (typeof u === 'string' && u.trim()) urls.push(u.trim())
  }
  if (Array.isArray(image)) {
    for (const item of image) {
      if (typeof item === 'string') push(item)
      else if (typeof item === 'object' && item !== null) push((item as { url?: string }).url)
    }
  } else if (typeof image === 'string') {
    push(image)
  } else if (typeof image === 'object') {
    push(image.url)
  }
  // Photo URLs are resolved against the page URL here (relative image
  // URLs are common in JSON-LD); importRecipeFromUrl then fetches each
  // one and stores a data URL — remote URLs are never stored (H10).
  return urls
}

function authorName(author: JsonLdRecipeNode['author']): string | undefined {
  if (!author) return undefined
  const list = Array.isArray(author) ? author : [author]
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) return item.trim()
    if (typeof item === 'object' && item !== null) {
      const name = item.name
      if (typeof name === 'string' && name.trim()) return name.trim()
    }
  }
  return undefined
}

function parseJsonLdRecipe(doc: Document): JsonLdRecipeNode | undefined {
  const scripts = doc.querySelectorAll('script[type="application/ld+json"]')
  for (const script of scripts) {
    const text = script.textContent
    if (!text) continue
    try {
      const found = findRecipeNode(JSON.parse(text))
      if (found) return found
    } catch {
      // Malformed JSON-LD block — try the next one.
    }
  }
  return undefined
}

/**
 * Parse OpenGraph tags + schema.org Recipe JSON-LD out of page HTML.
 * Exported for tests. The fetched page URL is kept as `sourceUrl`, so
 * the imported recipe still says where it came from (M15).
 */
export function parseRecipeHtml(html: string, url: string): Partial<RecipeInput> {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const jsonLd = parseJsonLdRecipe(doc)

  const title =
    jsonLd?.name?.trim() || metaContent(doc, 'og:title') || doc.title?.trim() || ''
  const ingredients = (jsonLd?.recipeIngredient ?? [])
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean)
  const steps = stepsFromInstructions(jsonLd?.recipeInstructions)
  // Resolve photo URLs against the page URL (relative image URLs are
  // common); importRecipeFromUrl fetches them from here.
  const resolvePhoto = (u: string): string => {
    try {
      return new URL(u, url).toString()
    } catch {
      return u
    }
  }
  const photos = photosFromImage(jsonLd?.image).map(resolvePhoto)
  const ogImage = metaContent(doc, 'og:image')
  if (photos.length === 0 && ogImage) photos.push(resolvePhoto(ogImage))

  // Times (M15): ISO-8601 durations from the JSON-LD. A totalTime only
  // fills in the one missing leg — deriving cook from the total alone
  // would overstate it, because the total includes the prep (same rule
  // as the Mealie importer, M21).
  const prep = isoDurationToMinutes(jsonLd?.prepTime)
  let cook = isoDurationToMinutes(jsonLd?.cookTime)
  const total = isoDurationToMinutes(jsonLd?.totalTime)
  if (cook === undefined && prep !== undefined && total !== undefined && total > prep) {
    cook = total - prep
  }
  let prepMinutes = prep
  if (prepMinutes === undefined && cook !== undefined && total !== undefined && total > cook) {
    prepMinutes = total - cook
  }

  const description =
    (typeof jsonLd?.description === 'string' && jsonLd.description.trim()
      ? jsonLd.description.trim()
      : undefined) ?? metaContent(doc, 'og:description')

  const partial: Partial<RecipeInput> = {
    title,
    ingredients,
    steps,
    photos,
    ...(prepMinutes !== undefined ? { prepMinutes } : {}),
    ...(cook !== undefined ? { cookMinutes: cook } : {}),
    ...(description ? { description } : {}),
    ...(normalizeRecipeYield(jsonLd?.recipeYield)
      ? { recipeYield: normalizeRecipeYield(jsonLd?.recipeYield)! }
      : {}),
    ...(normalizeTags(jsonLd?.keywords) ? { tags: normalizeTags(jsonLd?.keywords)! } : {}),
    ...(authorName(jsonLd?.author) ? { author: authorName(jsonLd?.author)! } : {}),
    ...(url ? { sourceUrl: url } : {}),
  }
  return partial
}
