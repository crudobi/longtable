import * as Y from 'yjs'
import { INDEX_GUID, docUrl, getOrCreateDoc, getRepo, guidFromUrl } from './repo'
import type { YjsStore } from './repo'
import type {
  Recipe,
  RecipeIndexDoc,
  RecipeInput,
  RecipePatch,
  RecipeSummary,
  SourceTimestamps,
  VisibilityTier,
} from '../types'
import { MAX_RECIPE_MINUTES } from '../types'

const INDEX_URL_KEY = 'longtable:recipe-index-url'
export const RECIPE_MAP = 'recipe'
const INDEX_MAP = 'recipes'

/** Minimal key/value store (localStorage in the app, in-memory in tests). */
export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export function memoryStore(): KeyValueStore & { removeItem: (key: string) => void } {
  const map = new Map<string, string>()
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v)
    },
    removeItem: (k) => {
      map.delete(k)
    },
  }
}

/**
 * Opaque handle for the recipe index document (replaces Automerge's
 * `DocHandle<RecipeIndexDoc>`). `doc()` returns a plain-object snapshot —
 * Yjs types never leak to callers.
 */
export interface IndexHandle {
  /** Stable URL of the index document (`yjs:longtable-index`). */
  url: string
  doc(): Promise<RecipeIndexDoc | null>
}

interface IndexEntry {
  title: string
  url: string
  updatedAt: string
  /**
   * Sharing tier, when known (Int L10 part (b): the list no longer
   * needs a full doc read per row just to learn it — see
   * host.listRecipes). Absent means private (or a pre-fix entry the
   * startup reconcile has not backfilled yet). Only 'public' /
   * 'friends-only' are ever written; 'private' is the absence.
   */
  visibility?: VisibilityTier
  /**
   * Search text (Wave 7, U-M2): title + ingredients + steps, capped
   * — see buildSearchText. Absent on pre-fix entries until the
   * startup reconcile backfills it.
   */
  searchText?: string
}

/**
 * Search text for the index (Wave 7, U-M2): the title plus every
 * ingredient and step, so the list search matches more than the
 * title. Capped — ingredients/steps are already capped per item by
 * RECIPE_LIMITS, but a 500-item recipe would still bloat the index,
 * so the joined text is cut at SEARCH_TEXT_MAX_CHARS (the title
 * comes first, so it always survives the cut).
 */
export const SEARCH_TEXT_MAX_CHARS = 8192

export function buildSearchText(input: {
  title: string
  ingredients: string[]
  steps: string[]
}): string {
  return [input.title, ...input.ingredients, ...input.steps]
    .join('\n')
    .slice(0, SEARCH_TEXT_MAX_CHARS)
}

function nowIso(): string {
  return new Date().toISOString()
}

/**
 * Bounds for recipe fields persisted by the store (S9). These match the
 * importer contract (src/importers/contract.ts: MAX_TITLE 500, MAX_ITEMS
 * 500, MAX_ITEM 2000, photos capped at 20): anything a friend share or a
 * share code hands us is held to the same limits as an imported file, so
 * a malicious or buggy peer cannot persist unbounded strings or huge
 * arrays into IndexedDB and the render path. Over-long text values are
 * truncated (arrays are cut to the cap, non-string entries dropped);
 * only a non-string title is rejected — a recipe without a usable title
 * cannot be listed or opened. Photos are the exception: they are data
 * URLs, kept whole and capped by COUNT only (see cleanPhotos) — slicing
 * one corrupts the image.
 */
export const RECIPE_LIMITS = {
  titleChars: 500,
  listItems: 500,
  itemChars: 2000,
  photos: 20,
} as const

/**
 * Store schema version (integrity M13). Written into the index doc's
 * `meta` map and into every recipe doc on create/restore/update, so a
 * future shape change can tell v1 data from older unversioned data
 * instead of degrading silently. Bump when the stored shape changes.
 */
export const SCHEMA_VERSION = 1
/** Y.Map name inside the index doc holding schema metadata. */
export const INDEX_META_MAP = 'meta'


/** Whole, non-negative minutes or undefined. Non-numeric, negative,
 * non-finite, or above MAX_RECIPE_MINUTES values are dropped (a missing
 * minute is harmless; a NaN minute is poison; a 1e9 minute is absurd).
 * Fractional values round (H-N3): the AppView serves minutes
 * truncated, so a stored fraction would make a published recipe
 * permanently unverifiable — no fractional minute ever reaches the store.
 */
function cleanMinutesValue(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined
  }
  const rounded = Math.round(value)
  if (rounded > MAX_RECIPE_MINUTES) return undefined
  return rounded
}

function cleanStringList(items: unknown): string[] {
  if (!Array.isArray(items)) return []
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    out.push(item.slice(0, RECIPE_LIMITS.itemChars))
    if (out.length >= RECIPE_LIMITS.listItems) break
  }
  return out
}

/**
 * Photos are data URLs (or web URLs), not short text: a real photo is
 * tens to hundreds of kilobytes of base64, so slicing one to
 * RECIPE_LIMITS.itemChars corrupts it — the <img> then renders with
 * naturalWidth 0 (caught by the migration proof: a 46 KB fixture photo
 * is a ~61 KB data URL, sliced to a 2000-char stub). Keep entries
 * whole, cap the COUNT at RECIPE_LIMITS.photos, and drop non-strings
 * and anything that is not a data:image/ URL or an http(s) URL — the
 * same shape rule as the importer contract (cleanPhotos in
 * src/importers/contract.ts).
 */
function cleanPhotos(items: unknown): string[] {
  if (!Array.isArray(items)) return []
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    if (item.startsWith('data:image/') || /^https?:\/\//i.test(item)) out.push(item)
    if (out.length >= RECIPE_LIMITS.photos) break
  }
  return out
}

function cleanOptionalText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, maxChars)
}

function cleanTagList(items: unknown): string[] | undefined {
  if (!Array.isArray(items)) return undefined
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    if (!out.includes(trimmed)) out.push(trimmed.slice(0, 200))
    if (out.length >= 50) break
  }
  return out.length > 0 ? out : undefined
}

function cleanSourceUrlValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!/^https?:\/\//i.test(trimmed) || trimmed.length > 2000) return undefined
  return trimmed
}

/**
 * Flush pending IndexedDB writes after a mutation (integrity M12).
 * A flush failure is logged, not thrown: the write already landed in
 * the live Y.Doc, and the pagehide hook retries the persist — but it
 * is never silent.
 */
async function flushQuietly(repo: YjsStore): Promise<void> {
  try {
    await repo.flush()
  } catch (e) {
    console.warn(
      '[longtable] IndexedDB flush failed after a mutation; the change is held in memory and will retry on the next flush:',
      e,
    )
  }
}

/**
 * Validate + cap a recipe input before persistence. Throws on a
 * non-string title; truncates everything else to RECIPE_LIMITS; rounds
 * minutes (H-N3). Applied by createRecipe, so the friends-share upsert
 * path (service.ts upsertReceived) is covered without trusting the
 * decrypted payload's shape.
 */
export function sanitizeRecipeInput(input: RecipeInput): RecipeInput {
  if (typeof input.title !== 'string') {
    throw new Error('Recipe title must be text.')
  }
  const description = cleanOptionalText(input.description, 5000)
  const recipeYield = cleanOptionalText(input.recipeYield, 200)
  const tags = cleanTagList(input.tags)
  const author = cleanOptionalText(input.author, 200)
  const sourceUrl = cleanSourceUrlValue(input.sourceUrl)
  const out: RecipeInput = {
    title: input.title.slice(0, RECIPE_LIMITS.titleChars),
    ingredients: cleanStringList(input.ingredients),
    steps: cleanStringList(input.steps),
    photos: cleanPhotos(input.photos),
    ...(description ? { description } : {}),
    ...(recipeYield ? { recipeYield } : {}),
    ...(tags ? { tags } : {}),
    ...(author ? { author } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
  }
  if (input.visibility !== undefined) out.visibility = input.visibility
  const prep = cleanMinutesValue(input.prepMinutes)
  if (prep !== undefined) out.prepMinutes = prep
  const cook = cleanMinutesValue(input.cookMinutes)
  if (cook !== undefined) out.cookMinutes = cook
  return out
}

/**
 * Validate + cap a partial recipe patch before persistence. Same rules
 * as sanitizeRecipeInput, preserving the patch's "key present" signals:
 * an explicitly-undefined minutes field still clears the field, and an
 * invalid minutes value clears it too (dropped, never stored as NaN).
 */
export function sanitizeRecipePatch(patch: RecipePatch): RecipePatch {
  const out: RecipePatch = {}
  if (patch.title !== undefined) {
    if (typeof patch.title !== 'string') {
      throw new Error('Recipe title must be text.')
    }
    out.title = patch.title.slice(0, RECIPE_LIMITS.titleChars)
  }
  if ('visibility' in patch) out.visibility = patch.visibility
  if (patch.ingredients !== undefined) out.ingredients = cleanStringList(patch.ingredients)
  if (patch.steps !== undefined) out.steps = cleanStringList(patch.steps)
  if (patch.photos !== undefined) {
    out.photos = cleanPhotos(patch.photos)
  }
  if ('description' in patch) out.description = cleanOptionalText(patch.description, 5000)
  if ('recipeYield' in patch) out.recipeYield = cleanOptionalText(patch.recipeYield, 200)
  if ('tags' in patch) out.tags = cleanTagList(patch.tags)
  if ('author' in patch) out.author = cleanOptionalText(patch.author, 200)
  if ('sourceUrl' in patch) out.sourceUrl = cleanSourceUrlValue(patch.sourceUrl)
  if ('prepMinutes' in patch) out.prepMinutes = cleanMinutesValue(patch.prepMinutes)
  if ('cookMinutes' in patch) out.cookMinutes = cleanMinutesValue(patch.cookMinutes)
  return out
}

function strArray(items: string[]): Y.Array<string> {
  const arr = new Y.Array<string>()
  arr.push(items)
  return arr
}

/**
 * Build a nested Y.Map for an index entry. (Yjs does NOT auto-convert plain
 * objects set as map values — they land as inert `Object`s — so the Y.Map
 * must be constructed explicitly for the entry to be a real CRDT map.)
 */
function entryMap(entry: IndexEntry): Y.Map<unknown> {
  const m = new Y.Map<unknown>()
  m.set('title', entry.title)
  m.set('url', entry.url)
  m.set('updatedAt', entry.updatedAt)
  if (entry.visibility === 'public' || entry.visibility === 'friends-only') {
    m.set('visibility', entry.visibility)
  }
  if (entry.searchText) {
    m.set('searchText', entry.searchText)
  }
  return m
}

/**
 * Per-field index-entry update (Rel L2): touch ONLY the fields the
 * caller names, on the LIVE entry map — never rebuild the whole entry
 * from a possibly-stale snapshot. The old wholesale
 * `set(id, entryMap({...}))` re-wrote the title from a snapshot taken
 * at the start of updateRecipe, so a concurrent rename by a peer
 * (applied to the live map after the snapshot) was silently lost from
 * the list. `title` changes only when the patch renames; `updatedAt`
 * always moves; `visibility` changes only when the patch carries it
 * (an explicit 'private'/undefined clears the field). A missing or
 * malformed live entry falls back to a fresh whole entry — the only
 * case where a rebuild is unavoidable.
 */
function updateIndexEntry(
  indexDoc: Y.Doc,
  id: string,
  update: {
    title?: string
    visibility?: VisibilityTier | null
    updatedAt: string
    searchText?: string
  },
  fallback: IndexEntry,
): void {
  indexDoc.transact(() => {
    const map = indexDoc.getMap(INDEX_MAP)
    const raw = map.get(id)
    if (raw instanceof Y.Map) {
      if (update.title !== undefined && raw.get('title') !== update.title) {
        raw.set('title', update.title)
      }
      if (update.visibility !== undefined) {
        if (update.visibility === null) {
          raw.delete('visibility')
        } else if (raw.get('visibility') !== update.visibility) {
          raw.set('visibility', update.visibility)
        }
      }
      if (update.searchText !== undefined && raw.get('searchText') !== update.searchText) {
        raw.set('searchText', update.searchText)
      }
      if (raw.get('updatedAt') !== update.updatedAt) {
        raw.set('updatedAt', update.updatedAt)
      }
      return
    }
    map.set(
      id,
      entryMap({
        title: update.title !== undefined ? update.title : fallback.title,
        url: fallback.url,
        updatedAt: update.updatedAt,
        ...(update.visibility !== undefined && update.visibility !== null
          ? { visibility: update.visibility }
          : {}),
        ...(update.searchText !== undefined ? { searchText: update.searchText } : {}),
      }),
    )
  })
}

function toStringArray(value: unknown): string[] {
  if (value instanceof Y.Array) {
    return (value.toArray() as unknown[]).filter(
      (x): x is string => typeof x === 'string',
    )
  }
  return []
}

function replaceArray(map: Y.Map<unknown>, key: string, items: string[]): void {
  const cur = map.get(key)
  if (cur instanceof Y.Array) {
    // If the content is identical, do nothing: delete+push would mint new
    // Yjs item IDs for the same strings, which breaks concurrent merge
    // (a peer holding the old IDs would see duplicates after sync).
    const current = cur.toArray() as string[]
    if (current.length === items.length && current.every((v, i) => v === items[i])) {
      return
    }
    cur.delete(0, cur.length)
    cur.push(items)
  } else {
    map.set(key, strArray(items))
  }
}

function snapshotIndex(doc: Y.Doc): RecipeIndexDoc {
  const recipes: Record<string, IndexEntry> = {}
  const dropped: string[] = []
  doc.getMap(INDEX_MAP).forEach((raw, id) => {
    if (raw instanceof Y.Map) {
      const e = raw.toJSON() as IndexEntry
      if (
        typeof e.title === 'string' &&
        typeof e.url === 'string' &&
        typeof e.updatedAt === 'string'
      ) {
        recipes[id] = {
          title: e.title,
          url: e.url,
          updatedAt: e.updatedAt,
          ...(e.visibility === 'public' || e.visibility === 'friends-only'
            ? { visibility: e.visibility }
            : {}),
          ...(typeof e.searchText === 'string' && e.searchText
            ? { searchText: e.searchText }
            : {}),
        }
        return
      }
    }
    dropped.push(id)
  })
  // Integrity M13: a dropped entry is logged with its id instead of
  // vanishing silently — the startup reconciliation pass removes it.
  if (dropped.length > 0) {
    console.warn(
      `[longtable] recipe index: dropped ${dropped.length} malformed ${dropped.length === 1 ? 'entry' : 'entries'} (${dropped.join(', ')}); the startup cleanup removes them.`,
    )
  }
  return { recipes }
}

/**
 * Load the dedicated index document (recipe list -> doc URLs), creating it on
 * first run. The index URL itself is kept in the provided key/value store.
 */
export async function getOrCreateIndex(
  repo: YjsStore = getRepo(),
  kv: KeyValueStore = localStorage,
): Promise<IndexHandle> {
  const url = docUrl(INDEX_GUID)
  if (!kv.getItem(INDEX_URL_KEY)) {
    kv.setItem(INDEX_URL_KEY, url)
  }
  const doc = await getOrCreateDoc(repo, INDEX_GUID)
  // Integrity M13: stamp the schema version on the index document so a
  // future shape change can tell v1 data from older unversioned data.
  // A version from a newer app is left alone (and warned about, not
  // downgraded); only a missing or older version is stamped.
  const meta = doc.getMap(INDEX_META_MAP)
  const stamped = meta.get('schemaVersion')
  if (typeof stamped !== 'number' || stamped < SCHEMA_VERSION) {
    doc.transact(() => {
      meta.set('schemaVersion', SCHEMA_VERSION)
    })
  } else if (stamped > SCHEMA_VERSION) {
    console.warn(
      `[longtable] recipe index was written by a newer app version (schema ${stamped}); continuing without changing it.`,
    )
  }
  return {
    url,
    doc: async () => snapshotIndex(doc),
  }
}

/** Create one Y.Doc for the recipe and register it in the index. */
export async function createRecipe(
  repo: YjsStore,
  // Named for call-shape compatibility; the index doc is resolved from the
  // store (its guid is deterministic), so the handle itself is not needed here.
  _index: IndexHandle,
  input: RecipeInput,
  // Optional preserved timestamps (used by the Phase 0 recovery migration so
  // an imported recipe keeps its original created/updated times). Defaults
  // to "now" for normal creation.
  timestamps?: { createdAt?: string; updatedAt?: string },
): Promise<RecipeSummary> {
  // Central validation/caps (S9): the friends-share upsert path funnels
  // through here, so unbounded or mistyped fields are rejected/truncated
  // before they reach IndexedDB or the render path.
  input = sanitizeRecipeInput(input)
  const id = crypto.randomUUID()
  const createdAt = timestamps?.createdAt ?? nowIso()
  const updatedAt = timestamps?.updatedAt ?? createdAt
  // Integrity M11: index-first. The index entry is written BEFORE the
  // document, so a crash between the two phases leaves an index entry
  // pointing at an empty document — which the startup reconciliation
  // pass removes — instead of an orphaned document nothing points at.
  // If the document write itself throws, the index entry is rolled
  // back here so no dangling entry survives even without a restart.
  const url = docUrl(id)
  const summary: RecipeSummary = {
    id,
    title: input.title,
    url,
    updatedAt,
    searchText: buildSearchText(input),
  }
  const indexDoc = await getOrCreateDoc(repo, INDEX_GUID)
  indexDoc.transact(() => {
    indexDoc.getMap(INDEX_MAP).set(
      id,
      entryMap({
        title: input.title,
        url,
        updatedAt,
        ...(input.visibility === 'public' || input.visibility === 'friends-only'
          ? { visibility: input.visibility }
          : {}),
        searchText: buildSearchText(input),
      }),
    )
  })
  try {
    // Fresh UUID: the document cannot already exist in IndexedDB.
    const doc = await getOrCreateDoc(repo, id)
    doc.transact(() => {
      const map = doc.getMap(RECIPE_MAP)
      map.set('schemaVersion', SCHEMA_VERSION)
      map.set('title', input.title)
      map.set('ingredients', strArray(input.ingredients))
      map.set('steps', strArray(input.steps))
      map.set('photos', strArray(input.photos))
      map.set('createdAt', createdAt)
      map.set('updatedAt', updatedAt)
      if (input.visibility !== undefined) map.set('visibility', input.visibility)
      // Only set optional fields when present.
      if (input.prepMinutes !== undefined) map.set('prepMinutes', input.prepMinutes)
      if (input.cookMinutes !== undefined) map.set('cookMinutes', input.cookMinutes)
      if (input.description !== undefined) map.set('description', input.description)
      if (input.recipeYield !== undefined) map.set('recipeYield', input.recipeYield)
      if (input.tags !== undefined) map.set('tags', strArray(input.tags))
      if (input.author !== undefined) map.set('author', input.author)
      if (input.sourceUrl !== undefined) map.set('sourceUrl', input.sourceUrl)
    })
  } catch (e) {
    indexDoc.transact(() => {
      indexDoc.getMap(INDEX_MAP).delete(id)
    })
    throw e
  }
  // Integrity M12: wait until the writes have committed before the
  // caller reports success.
  await flushQuietly(repo)
  return summary
}

/**
 * Create several recipes atomically, best-effort (H11): the importer
 * registry validates everything first, so a failure here is a store
 * failure mid-loop — and a plain loop would leave a partial import
 * behind while the caller reported "nothing was changed". On any
 * failure this removes every recipe it already created, then throws an
 * Error that says what failed, where, and whether the rollback held.
 * A rollback that itself fails is reported honestly (with the stranded
 * ids, so the caller can clean up) instead of claiming nothing changed.
 * This is best-effort, not a transaction: a crash between the last
 * create and the rollback can still strand recipes — the error text
 * says so by naming exactly what was and was not removed.
 */
export async function createRecipesAtomic(
  repo: YjsStore,
  index: IndexHandle,
  inputs: RecipeInput[],
  // Optional per-recipe source timestamps (M24), parallel to `inputs`:
  // a recipe restored from a backup keeps its original created/updated
  // times instead of being re-stamped "now". A lone updatedAt stands
  // in for createdAt too, so a source that only kept one time still
  // restores coherently; absent entries create "now", as before.
  timestamps?: (SourceTimestamps | undefined)[],
  // Optional per-recipe source ids (an export's own ids), parallel to
  // `inputs` (2026-11-28 fix wave): a recipe whose id is not already
  // in the cookbook is created under that id (restoreRecipe), so an own
  // export re-imported after the original was deleted keeps its id —
  // and its public record — instead of minting a fresh one that would
  // orphan the original on re-publish. An id that IS already in the
  // cookbook falls back to a fresh id (the UI pre-filters duplicates;
  // this is defense in depth for other callers).
  sourceIds?: (string | undefined)[],
): Promise<string[]> {
  const ids: string[] = []
  try {
    const snap = await index.doc()
    const existing = new Set(Object.keys(snap?.recipes ?? {}))
    for (let i = 0; i < inputs.length; i++) {
      const ts = timestamps?.[i]
      const stamp =
        ts?.createdAt !== undefined || ts?.updatedAt !== undefined
          ? {
              createdAt: ts.createdAt ?? ts.updatedAt,
              updatedAt: ts.updatedAt ?? ts.createdAt,
            }
          : undefined
      const preserved = sourceIds?.[i]
      const summary =
        preserved !== undefined && !existing.has(preserved)
          ? await restoreRecipe(repo, index, preserved, {
              ...inputs[i],
              photos: inputs[i].photos ?? [],
              createdAt: stamp?.createdAt ?? '',
              updatedAt: stamp?.updatedAt ?? '',
            })
          : await createRecipe(repo, index, inputs[i], stamp)
      existing.add(summary.id)
      ids.push(summary.id)
    }
    return ids
  } catch (e) {
    const failedAt = ids.length + 1
    // The reason usually ends with its own period — strip one so
    // the sentences below do not come out doubled ("text..").
    const reason = (e instanceof Error ? e.message : String(e)).replace(/\.$/, '')
    const created = ids.length
    const rollbackFailed: string[] = []
    for (const id of ids) {
      try {
        await deleteRecipe(repo, index, id)
      } catch {
        rollbackFailed.push(id)
      }
    }
    if (rollbackFailed.length > 0) {
      throw new Error(
        `Import failed at recipe ${failedAt} of ${inputs.length}: ${reason}. ` +
          `${created} ${created === 1 ? 'recipe was' : 'recipes were'} created before the failure, and ` +
          `${rollbackFailed.length} could not be removed — ` +
          `${rollbackFailed.length === 1 ? 'it is' : 'they are'} still in the cookbook: ${rollbackFailed.join(', ')}.`,
        { cause: e },
      )
    }
    if (created === 0) {
      throw new Error(
        `Import failed at recipe 1 of ${inputs.length}: ${reason}. Nothing was imported.`,
        { cause: e },
      )
    }
    throw new Error(
      `Import failed at recipe ${failedAt} of ${inputs.length}: ${reason}. The ${created} ` +
        `${created === 1 ? 'recipe' : 'recipes'} created before the failure ${created === 1 ? 'was' : 'were'} removed, so nothing was imported.`,
      { cause: e },
    )
  }
}

/**
 * Restore one recipe under a GIVEN id with GIVEN content and timestamps
 * (Wave 3 C3: the encrypted backup restores recipes under their original
 * ids, so the vault, share records, and received-shares mapping — all
 * keyed by recipe id — keep working with no remapping). Like
 * createRecipe, but the id is the caller's, not a fresh UUID; an
 * existing doc under that id is overwritten in place. The index entry
 * is (re)registered with the restored timestamps.
 */
export async function restoreRecipe(
  repo: YjsStore,
  // Named for call-shape compatibility; the index doc is resolved from
  // the store (its guid is deterministic), so the handle itself is not needed here.
  _index: IndexHandle,
  id: string,
  recipe: Recipe,
): Promise<RecipeSummary> {
  const input = sanitizeRecipeInput({
    title: recipe.title,
    ingredients: recipe.ingredients,
    steps: recipe.steps,
    photos: recipe.photos,
    prepMinutes: recipe.prepMinutes,
    cookMinutes: recipe.cookMinutes,
    visibility: recipe.visibility,
    description: recipe.description,
    recipeYield: recipe.recipeYield,
    tags: recipe.tags,
    author: recipe.author,
    sourceUrl: recipe.sourceUrl,
  })
  const createdAt = typeof recipe.createdAt === 'string' && recipe.createdAt ? recipe.createdAt : nowIso()
  const updatedAt = typeof recipe.updatedAt === 'string' && recipe.updatedAt ? recipe.updatedAt : createdAt
  const doc = await getOrCreateDoc(repo, id)
  doc.transact(() => {
    const map = doc.getMap(RECIPE_MAP)
    map.set('schemaVersion', SCHEMA_VERSION)
    map.set('title', input.title)
    map.set('ingredients', strArray(input.ingredients))
    map.set('steps', strArray(input.steps))
    map.set('photos', strArray(input.photos))
    map.set('createdAt', createdAt)
    map.set('updatedAt', updatedAt)
    if (input.visibility !== undefined) map.set('visibility', input.visibility)
    else map.delete('visibility')
    if (input.prepMinutes !== undefined) map.set('prepMinutes', input.prepMinutes)
    else map.delete('prepMinutes')
    if (input.cookMinutes !== undefined) map.set('cookMinutes', input.cookMinutes)
    else map.delete('cookMinutes')
    if (input.description !== undefined) map.set('description', input.description)
    else map.delete('description')
    if (input.recipeYield !== undefined) map.set('recipeYield', input.recipeYield)
    else map.delete('recipeYield')
    if (input.tags !== undefined) map.set('tags', strArray(input.tags))
    else map.delete('tags')
    if (input.author !== undefined) map.set('author', input.author)
    else map.delete('author')
    if (input.sourceUrl !== undefined) map.set('sourceUrl', input.sourceUrl)
    else map.delete('sourceUrl')
  })
  const url = docUrl(id)
  const summary: RecipeSummary = {
    id,
    title: input.title,
    url,
    updatedAt,
    searchText: buildSearchText(input),
  }
  const indexDoc = await getOrCreateDoc(repo, INDEX_GUID)
  indexDoc.transact(() => {
    indexDoc.getMap(INDEX_MAP).set(
      id,
      entryMap({
        title: input.title,
        url,
        updatedAt,
        ...(input.visibility === 'public' || input.visibility === 'friends-only'
          ? { visibility: input.visibility }
          : {}),
        searchText: buildSearchText(input),
      }),
    )
  })
  await flushQuietly(repo)
  return summary
}

/**
 * Register a recipe received via P2P share in the local index so it appears
 * in the list. The document content itself arrives via Yjs sync; this only
 * adds the index entry. Idempotent — a second join is a no-op.
 */
export async function registerSharedRecipe(
  repo: YjsStore,
  id: string,
  title: string,
): Promise<void> {
  const url = docUrl(id)
  const updatedAt = new Date().toISOString()
  const indexDoc = await getOrCreateDoc(repo, INDEX_GUID)
  // No visibility is stamped here: the guest does not read the doc,
  // and the tier arrives with the sync. The startup reconcile pass
  // backfills it from the doc on the next launch (see
  // reconcileIndexOrphans); until then the entry reads as private.
  indexDoc.transact(() => {
    const map = indexDoc.getMap(INDEX_MAP)
    if (!map.has(id)) {
      map.set(id, entryMap({ title, url, updatedAt }))
    }
  })
  await flushQuietly(repo)
}

/** List all recipes (newest first) from the index document. */
export async function listRecipes(index: IndexHandle): Promise<RecipeSummary[]> {
  const snap = await index.doc()
  if (!snap) return []
  return Object.entries(snap.recipes)
    .map(([id, entry]) => ({
      id,
      title: entry.title,
      url: entry.url,
      updatedAt: entry.updatedAt,
      ...(entry.visibility ? { visibility: entry.visibility } : {}),
      ...(entry.searchText ? { searchText: entry.searchText } : {}),
    }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/**
 * Filter already-loaded list summaries by a free-text query (Int L10
 * part (b): the UI list search). Matches the title AND the index
 * search text (Wave 7, U-M2: ingredients + steps, stamped in the
 * index at create/update and backfilled by the startup reconcile) —
 * summaries still carry no full docs, so no N+1. Case-insensitive
 * substring; an empty query returns the list unchanged.
 */
export function filterSummaries(summaries: RecipeSummary[], query: string): RecipeSummary[] {
  const q = query.trim().toLowerCase()
  if (!q) return summaries
  return summaries.filter(
    (s) =>
      s.title.toLowerCase().includes(q) ||
      (s.searchText ? s.searchText.toLowerCase().includes(q) : false),
  )
}

/** Load a full recipe document by its `yjs:` URL. Returns a plain object. */
export async function getRecipe(repo: YjsStore, url: string): Promise<Recipe | null> {
  const guid = guidFromUrl(url)
  if (!guid) return null
  const doc = await getOrCreateDoc(repo, guid)
  const map = doc.getMap(RECIPE_MAP)
  const title = map.get('title')
  // A missing title means the document holds no recipe (e.g. deleted).
  if (typeof title !== 'string') return null
  const createdAt = map.get('createdAt')
  const updatedAt = map.get('updatedAt')
  return {
    title,
    ingredients: toStringArray(map.get('ingredients')),
    steps: toStringArray(map.get('steps')),
    photos: toStringArray(map.get('photos')),
    ...(typeof map.get('description') === 'string'
      ? { description: map.get('description') as string }
      : {}),
    ...(typeof map.get('recipeYield') === 'string'
      ? { recipeYield: map.get('recipeYield') as string }
      : {}),
    ...(map.has('tags') ? { tags: toStringArray(map.get('tags')) } : {}),
    ...(typeof map.get('author') === 'string'
      ? { author: map.get('author') as string }
      : {}),
    ...(typeof map.get('sourceUrl') === 'string'
      ? { sourceUrl: map.get('sourceUrl') as string }
      : {}),
    createdAt: typeof createdAt === 'string' ? createdAt : '',
    updatedAt: typeof updatedAt === 'string' ? updatedAt : '',
    ...(map.get('visibility') === 'friends-only'
      ? { visibility: 'friends-only' as const }
      : map.get('visibility') === 'public'
        ? { visibility: 'public' as const }
        : {}),
    ...(map.has('prepMinutes')
      ? (() => {
          // Rel L4: never cast a stored value to number unchecked — a
          // mistyped or out-of-bounds minute (e.g. written by a pre-fix
          // build, or a corrupt doc) reads as absent, never as NaN/1e9.
          const prep = cleanMinutesValue(map.get('prepMinutes'))
          return prep !== undefined ? { prepMinutes: prep } : {}
        })()
      : {}),
    ...(map.has('cookMinutes')
      ? (() => {
          const cook = cleanMinutesValue(map.get('cookMinutes'))
          return cook !== undefined ? { cookMinutes: cook } : {}
        })()
      : {}),
  }
}

/** Patch a recipe document and refresh its index entry. */
export async function updateRecipe(
  repo: YjsStore,
  index: IndexHandle,
  id: string,
  patch: RecipePatch,
): Promise<void> {
  // Defense in depth (H-N3 + S9): fractional minutes are rounded and
  // oversized/mistyped fields capped/rejected here as well as at the form,
  // so no write path can persist them.
  patch = sanitizeRecipePatch(patch)
  const snap = await index.doc()
  const entry = snap?.recipes[id]
  if (!entry) throw new Error(`recipe not found: ${id}`)

  const doc = await getOrCreateDoc(repo, guidFromUrl(entry.url) ?? id)
  let updatedAt = nowIso()
  // Wave 7 (U-M2): rebuilt from the patched doc below, so a rename or
  // reworded step updates the index search text without a second read.
  let searchText = ''
  doc.transact(() => {
    const map = doc.getMap(RECIPE_MAP)
    // M22: updatedAt doubles as the lost-update version token, so it
    // must be strictly increasing per recipe. Two writes inside one
    // millisecond would otherwise mint the same stamp and the
    // precondition could not tell them apart — bump past the stored
    // stamp by 1 ms in that case.
    const prevUpdatedAt = map.get('updatedAt')
    if (typeof prevUpdatedAt === 'string') {
      const prevMs = Date.parse(prevUpdatedAt)
      if (Number.isFinite(prevMs) && prevMs >= Date.parse(updatedAt)) {
        updatedAt = new Date(prevMs + 1).toISOString()
      }
    }
    // Skip scalar writes whose value is unchanged (same rationale as
    // replaceArray's identical-content guard): map.set() mints a new Yjs
    // item even for an identical value, and that item is a *concurrent*
    // write against any peer edit made while partitioned. Y.Map conflict
    // resolution awards the key to the item from the higher clientID, so
    // an unchanged-value write from the higher-ID peer silently reverts
    // the other peer's genuine edit on merge. That was the proof-p2p
    // post-heal flake: a form save re-wrote the old title, and whenever
    // the saver's random per-install clientID outranked the renamer's,
    // both devices converged onto the pre-rename title.
    const setIfChanged = (key: string, value: unknown) => {
      if (map.get(key) !== value) map.set(key, value)
    }
    if (patch.title !== undefined) setIfChanged('title', patch.title)
    if ('visibility' in patch) {
      if (patch.visibility === undefined || patch.visibility === 'private') {
        map.delete('visibility')
      } else {
        setIfChanged('visibility', patch.visibility)
      }
    }
    // Integrity M13: stamp the schema version on first write after
    // versioning landed, so old documents gain it without a migration.
    if (!map.has('schemaVersion')) map.set('schemaVersion', SCHEMA_VERSION)
    if (patch.ingredients !== undefined) replaceArray(map, 'ingredients', patch.ingredients)
    if (patch.steps !== undefined) replaceArray(map, 'steps', patch.steps)
    if (patch.photos !== undefined) replaceArray(map, 'photos', patch.photos)
    if ('description' in patch) {
      if (patch.description === undefined) map.delete('description')
      else setIfChanged('description', patch.description)
    }
    if ('recipeYield' in patch) {
      if (patch.recipeYield === undefined) map.delete('recipeYield')
      else setIfChanged('recipeYield', patch.recipeYield)
    }
    if ('tags' in patch) {
      if (patch.tags === undefined) map.delete('tags')
      else replaceArray(map, 'tags', patch.tags)
    }
    if ('author' in patch) {
      if (patch.author === undefined) map.delete('author')
      else setIfChanged('author', patch.author)
    }
    if ('sourceUrl' in patch) {
      if (patch.sourceUrl === undefined) map.delete('sourceUrl')
      else setIfChanged('sourceUrl', patch.sourceUrl)
    }
    // Optional fields are only touched when the patch explicitly mentions them,
    // so a partial patch never clobbers them; explicit `undefined` clears.
    if ('prepMinutes' in patch) {
      if (patch.prepMinutes === undefined) {
        map.delete('prepMinutes')
      } else {
        setIfChanged('prepMinutes', patch.prepMinutes)
      }
    }
    if ('cookMinutes' in patch) {
      if (patch.cookMinutes === undefined) {
        map.delete('cookMinutes')
      } else {
        setIfChanged('cookMinutes', patch.cookMinutes)
      }
    }
    map.set('updatedAt', updatedAt)
    searchText = buildSearchText({
      title: typeof map.get('title') === 'string' ? (map.get('title') as string) : '',
      ingredients: toStringArray(map.get('ingredients')),
      steps: toStringArray(map.get('steps')),
    })
  })
  const indexDoc = await getOrCreateDoc(repo, INDEX_GUID)
  // Rel L2: per-field index update — only the title (when renamed),
  // the visibility (when the patch carries it), and updatedAt move.
  // The entry's other fields (notably a peer's concurrent rename)
  // are never rebuilt from this call's snapshot.
  updateIndexEntry(
    indexDoc,
    id,
    {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...('visibility' in patch
        ? {
            visibility:
              patch.visibility === undefined || patch.visibility === 'private'
                ? null
                : patch.visibility,
          }
        : {}),
      updatedAt,
      ...(searchText ? { searchText } : {}),
    },
    entry,
  )
  await flushQuietly(repo)
}

/**
 * Remove a recipe from the index and wipe its Y.Doc from IndexedDB so it no
 * longer loads. Other recipes are untouched.
 */
export async function deleteRecipe(
  repo: YjsStore,
  index: IndexHandle,
  id: string,
): Promise<void> {
  const snap = await index.doc()
  const entry = snap?.recipes[id]
  if (!entry) return
  const indexDoc = await getOrCreateDoc(repo, INDEX_GUID)
  indexDoc.transact(() => {
    indexDoc.getMap(INDEX_MAP).delete(id)
  })
  const guid = guidFromUrl(entry.url)
  if (!guid) return
  // Ensure the doc is loaded so we hold its persistence, then destroy the
  // persistence and delete the doc's IndexedDB database.
  await getOrCreateDoc(repo, guid)
  const cached = repo.docs.get(guid)
  repo.docs.delete(guid)
  repo.pending.delete(guid)
  // L-N3: an in-memory (degraded) doc has no persistence to clear;
  // dropping it from the cache is the whole wipe.
  if (cached?.persistence) {
    // L3: the index entry is already gone, so the delete is
    // semantically complete — a wipe failure must not throw and leave
    // the caller thinking the delete failed (the doc would stay on
    // disk, unreachable from the index).
    try {
      await cached.persistence.clearData()
    } catch (e) {
      console.warn(
        'deleteRecipe: doc wipe failed after the index entry was removed',
        e,
      )
    }
  }
  await flushQuietly(repo)
}

/**
 * Startup index-integrity pass (integrity M11/M13). Removes index
 * entries whose recipe document is missing or holds no recipe (the
 * crash window the index-first create leaves behind), and entries
 * whose shape the snapshot drops as malformed. Entries whose document
 * cannot be read at all (an I/O error, not an empty document) are left
 * alone — a read failure is not proof the recipe is gone. Returns the
 * ids removed, so the caller can log them; never throws.
 */
export async function reconcileIndexOrphans(
  repo: YjsStore,
): Promise<{ checked: number; removed: string[] }> {
  const removed: string[] = []
  let checked = 0
  let touched = false
  try {
    const indexDoc = await getOrCreateDoc(repo, INDEX_GUID)
    const map = indexDoc.getMap(INDEX_MAP)
    const ids = [...map.keys()]
    checked = ids.length
    for (const id of ids) {
      const raw = map.get(id)
      let malformed = false
      if (raw instanceof Y.Map) {
        const e = raw.toJSON() as IndexEntry
        malformed = !(
          typeof e.title === 'string' &&
          typeof e.url === 'string' &&
          typeof e.updatedAt === 'string'
        )
      } else {
        malformed = true
      }
      if (malformed) {
        indexDoc.transact(() => {
          map.delete(id)
        })
        removed.push(id)
        continue
      }
      try {
        const entry = (raw as Y.Map<unknown>).toJSON() as IndexEntry
        const recipe = await getRecipe(repo, entry.url)
        if (!recipe) {
          indexDoc.transact(() => {
            map.delete(id)
          })
          removed.push(id)
          continue
        }
        // Int L10 part (b): backfill the index visibility from the doc
        // this pass already reads. Entries written before the tier was
        // stamped in the index (and guest-joined shares, registered
        // without reading the doc) carry no tier, so the API list
        // would otherwise report them private until their next edit.
        // Only touch the field when it disagrees — no churn.
        const docTier = recipe.visibility ?? 'private'
        const entryTier = entry.visibility ?? 'private'
        if (docTier !== entryTier) {
          touched = true
          indexDoc.transact(() => {
            const live = map.get(id)
            if (live instanceof Y.Map) {
              if (docTier === 'private') live.delete('visibility')
              else live.set('visibility', docTier)
            }
          })
        }
        // NEW-M2: backfill the index title + updatedAt from the doc
        // too. A P2P guest's index title is set once at join
        // (registerSharedRecipe); when the host renames or edits, the
        // doc moves but the index entry does not — the list shows the
        // old title and sort order while the detail view shows the
        // new one. The doc is the truth for both fields, so a
        // disagreement is stale, not a conflict; write the live entry
        // (never a rebuilt snapshot) and only when it disagrees.
        // (Within one session a rename still shows stale in the list
        // until the next launch — the live refresh reads the index
        // only. The startup pass is the heal; see docs/merge-
        // semantics.md.)
        if (
          entry.title !== recipe.title ||
          (recipe.updatedAt !== '' && entry.updatedAt !== recipe.updatedAt)
        ) {
          touched = true
          indexDoc.transact(() => {
            const live = map.get(id)
            if (live instanceof Y.Map) {
              if (live.get('title') !== recipe.title) {
                live.set('title', recipe.title)
              }
              // A doc with no updatedAt at all (pre-versioning) leaves
              // the index stamp alone — '' is not a time.
              if (
                recipe.updatedAt !== '' &&
                live.get('updatedAt') !== recipe.updatedAt
              ) {
                live.set('updatedAt', recipe.updatedAt)
              }
            }
          })
        }
        // Wave 7 (U-M2): backfill the index search text from the doc
        // this pass already reads. Entries written before search text
        // existed (and guest-joined shares, registered without reading
        // the doc) carry none, so an ingredient word would find nothing
        // until their next edit. Only touch the field when it differs.
        const wantSearch = buildSearchText(recipe)
        if (entry.searchText !== wantSearch) {
          touched = true
          indexDoc.transact(() => {
            const live = map.get(id)
            if (live instanceof Y.Map) {
              if (live.get('searchText') !== wantSearch) {
                live.set('searchText', wantSearch)
              }
            }
          })
        }
      } catch (e) {
        // Read failure, not an empty document — leave the entry alone.
        console.warn(
          `[longtable] index cleanup: could not read recipe ${id}; leaving it in place:`,
          e,
        )
      }
    }
  } catch (e) {
    console.warn('[longtable] index cleanup failed:', e)
  }
  if (removed.length > 0) {
    console.warn(
      `[longtable] startup index cleanup removed ${removed.length} orphaned ${removed.length === 1 ? 'entry' : 'entries'}: ${removed.join(', ')}`,
    )
  }
  if (removed.length > 0 || touched) {
    await flushQuietly(repo)
  }
  return { checked, removed }
}
