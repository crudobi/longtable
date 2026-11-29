/**
 * Importer registry + plugin loader (Importer API v1).
 *
 * Built-in importers register at module load. Drop-in plugins are plain
 * modules placed in `src/importers/plugins/` (see plugins/README.md and
 * docs/importers.md): they are discovered with import.meta.glob and loaded
 * lazily by `ensurePluginsLoaded()`. A plugin that fails to load or fails
 * the shape check is recorded in the plugin-issue list — shown in the
 * import UI — and skipped; it can never stop the app or other importers.
 *
 * `runImporter` is the only path from importer output to the cookbook:
 * it runs the importer, then validates EVERY returned recipe with the
 * contract validator. One bad recipe fails the whole run (nothing is
 * imported) with a plain-language message.
 */
import type { RecipeInput, SourceTimestamps } from '../types'
import {
  ImporterError,
  MAX_IMPORT_PHOTOS,
  MAX_IMPORT_RECIPES,
  assertImporterShape,
  isValidIsoTimestamp,
  validateImportedRecipe,
  type ImporterInput,
  type ImportProvenance,
  type RecipeImporter,
} from './contract'
import { jsonImporter } from './jsonImporter'
import { mealieImporter } from './mealieImporter'
import { urlImporterAdapter } from './urlImporterAdapter'

const registry = new Map<string, RecipeImporter>()

/** Register an importer. Throws (a developer error) on a bad shape or id clash. */
export function registerImporter(importer: RecipeImporter): void {
  assertImporterShape(importer)
  if (registry.has(importer.id)) {
    throw new Error(`duplicate importer id: ${importer.id}`)
  }
  registry.set(importer.id, importer)
}

export function listImporters(): RecipeImporter[] {
  return [...registry.values()]
}

export function getImporter(id: string): RecipeImporter | undefined {
  return registry.get(id)
}

// Built-ins.
registerImporter(urlImporterAdapter)
registerImporter(jsonImporter)
registerImporter(mealieImporter)

// ---------------------------------------------------------------------------
// Drop-in plugins
// ---------------------------------------------------------------------------

export interface PluginIssue {
  file: string
  message: string
}

const pluginIssues: PluginIssue[] = []
let pluginsLoaded = false

/** Load every module in ./plugins exactly once. Never rejects. */
export async function ensurePluginsLoaded(): Promise<void> {
  if (pluginsLoaded) return
  pluginsLoaded = true
  const modules = import.meta.glob('./plugins/*.{ts,tsx,js,mjs}', { eager: false })
  for (const [file, load] of Object.entries(modules)) {
    try {
      const mod = (await load()) as { default?: unknown; importer?: unknown }
      const candidate = mod.default ?? mod.importer
      assertImporterShape(candidate)
      if (registry.has(candidate.id)) {
        throw new Error(`an importer with id "${candidate.id}" is already registered`)
      }
      registry.set(candidate.id, candidate)
    } catch (e) {
      pluginIssues.push({
        file,
        message: e instanceof Error ? e.message : String(e),
      })
      console.warn(`[longtable] importer plugin ${file} not loaded:`, e)
    }
  }
}

/** Plugins that failed to load, with the reason — surfaced in the import UI. */
export function listPluginIssues(): PluginIssue[] {
  return [...pluginIssues]
}

// ---------------------------------------------------------------------------
// Running an import
// ---------------------------------------------------------------------------

/** Longest plugin-thrown message the UI will show. */
const PLUGIN_MESSAGE_MAX = 300

/**
 * Does this text look like raw machine output rather than a sentence
 * written for a user? Mirrors friendlyError's looksRaw heuristic —
 * duplicated here on purpose: friendlyError imports this package's
 * contract, so importing it back from here would close a cycle.
 */
function looksRawMessage(message: string): boolean {
  return (
    /^\s*[{[]/.test(message) ||
    /\s+at\s+\S+/.test(message) || // stack frames ("… at fn (file:1:2)")
    /HTTP \d{3}\b/.test(message) ||
    /^(TypeError|ReferenceError|SyntaxError|RangeError)\b/.test(message)
  )
}

/**
 * Make a plugin-thrown message safe to show: collapse it to one line,
 * strip control characters, cap it at PLUGIN_MESSAGE_MAX characters.
 * Returns null when nothing showable remains — empty text, or text that
 * looks like raw machine output (a stack trace, a JSON blob, …) — so the
 * caller falls back to its generic failure sentence instead.
 */
export function sanitizePluginMessage(raw: string): string | null {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex -- stripping control chars is the point
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || looksRawMessage(cleaned)) return null
  return cleaned.length > PLUGIN_MESSAGE_MAX
    ? `${cleaned.slice(0, PLUGIN_MESSAGE_MAX - 1).trimEnd()}…`
    : cleaned
}

/**
 * Run an importer and validate its output. Resolves with the recipes as
 * app-ready `RecipeInput[]` plus any non-fatal `warnings` the import
 * raised (H10: dropped photos; a recipe with no steps, a Mealie photo
 * file name that could not be fetched, image references that could not
 * be resolved); rejects with an `ImporterError` whose message is safe
 * to show the user. Nothing is saved by this function — the caller
 * creates the recipes only after the whole run validates.
 * Warnings ride on the importer's raw output and are stripped by
 * validation — they are never stored in a recipe.
 *
 * Image CIDs (M-N6): a recipe may carry `imageCids` (a saved public
 * record's `images[].ref.$link`). When the caller supplied
 * `input.resolveImageCid`, each CID is resolved to a data URL and
 * appended to the recipe's photos (within the photo cap); CIDs that
 * cannot be resolved — or a run with no resolver at all — produce a
 * warning naming the recipe and the count, never a silent drop.
 *
 * Source timestamps (M24): a recipe may carry `createdAt` /
 * `updatedAt`. They are validated here (an unparseable timestamp
 * fails the whole run, like any other bad recipe) and returned
 * parallel to `recipes` as `timestamps`, so the caller can create
 * each recipe with its original times instead of "now".
 */
export async function runImporter(
  id: string,
  input: ImporterInput,
): Promise<{
  importer: RecipeImporter
  recipes: RecipeInput[]
  warnings: string[]
  /** Per-recipe source timestamps (M24), parallel to `recipes`. */
  timestamps: (SourceTimestamps | undefined)[]
  /** Per-recipe provenance (received copies), parallel to `recipes`. */
  provenance: (ImportProvenance | undefined)[]
  /** Per-recipe source ids (an export's own ids), parallel to `recipes`. */
  sourceIds: (string | undefined)[]
}> {
  const importer = registry.get(id)
  if (!importer) throw new ImporterError('That importer is not available.')
  if (!importer.accepts.includes(input.kind)) {
    throw new ImporterError(`${importer.name} can't use ${input.kind} input.`)
  }
  let raw: unknown
  try {
    raw = await importer.import(input)
  } catch (e) {
    // ImporterErrors (thrown by the contract validator and built-ins) are
    // written for users and pass through as-is. A plugin's own Error is
    // also shown — that is the documented contract (docs/importers.md) —
    // after sanitization (see sanitizePluginMessage). Anything that
    // isn't an Error becomes the plain generic failure.
    if (e instanceof ImporterError) throw e
    if (e instanceof Error && e.name === 'UrlImportError') throw new ImporterError(e.message)
    if (e instanceof Error) {
      const msg = sanitizePluginMessage(e.message)
      if (msg) throw new ImporterError(msg)
    }
    throw new ImporterError(
      `${importer.name} failed — the source couldn't be read. Nothing was imported.`,
    )
  }
  if (!Array.isArray(raw)) {
    throw new ImporterError(`${importer.name} returned something that isn't a list of recipes. Nothing was imported.`)
  }
  if (raw.length === 0) {
    throw new ImporterError(`${importer.name} found no recipes in that source. Nothing was imported.`)
  }
  if (raw.length > MAX_IMPORT_RECIPES) {
    throw new ImporterError(
      `${importer.name} found ${raw.length} recipes — at most ${MAX_IMPORT_RECIPES} can be imported at once. Nothing was imported.`,
    )
  }
  // Non-fatal notes the importers attached (warnings) and photo CIDs
  // they could not turn into bytes themselves (imageCids) are read off
  // the raw output here — validation strips both, so they must be
  // collected before it runs.
  const warnings: string[] = []
  const imageCidsByIndex = new Map<number, string[]>()
  const timestampsByIndex = new Map<number, SourceTimestamps>()
  const provenanceByIndex = new Map<number, ImportProvenance>()
  const sourceIdsByIndex = new Map<number, string>()
  raw.forEach((r, i) => {
    if (typeof r !== 'object' || r === null || Array.isArray(r)) return
    const rec = r as Record<string, unknown>
    if (Array.isArray(rec.warnings)) {
      for (const w of rec.warnings) {
        if (typeof w === 'string' && w.trim()) warnings.push(w)
      }
    }
    if (Array.isArray(rec.imageCids)) {
      const cids = rec.imageCids.filter(
        (c): c is string => typeof c === 'string' && c.trim() !== '',
      )
      if (cids.length > 0) imageCidsByIndex.set(i, cids)
    }
    // Source timestamps (M24): validated now, so a bad date fails the
    // run before anything is saved — never stored unvalidated.
    if (rec.createdAt !== undefined || rec.updatedAt !== undefined) {
      const label = `${importer.name}, recipe ${i + 1}`
      if (rec.createdAt !== undefined && !isValidIsoTimestamp(rec.createdAt)) {
        throw new ImporterError(`${label}: "createdAt" is not a valid date.`)
      }
      if (rec.updatedAt !== undefined && !isValidIsoTimestamp(rec.updatedAt)) {
        throw new ImporterError(`${label}: "updatedAt" is not a valid date.`)
      }
      timestampsByIndex.set(i, {
        ...(rec.createdAt !== undefined
          ? { createdAt: rec.createdAt as string }
          : {}),
        ...(rec.updatedAt !== undefined
          ? { updatedAt: rec.updatedAt as string }
          : {}),
      })
    }
    // Provenance + source id (2026-11-28 fix wave): import-time only,
    // like timestamps — validated here, handed to the caller, never
    // stored by validation.
    if (rec.provenance !== undefined) {
      const label = `${importer.name}, recipe ${i + 1}`
      const prov = rec.provenance as Record<string, unknown>
      if (
        typeof prov !== 'object' ||
        prov === null ||
        typeof prov.ownerDid !== 'string' ||
        !prov.ownerDid.startsWith('did:key:z') ||
        (prov.ownerName !== undefined && typeof prov.ownerName !== 'string') ||
        (prov.recipeId !== undefined && typeof prov.recipeId !== 'string')
      ) {
        throw new ImporterError(`${label}: "provenance" names no valid owner DID.`)
      }
      provenanceByIndex.set(i, {
        ownerDid: prov.ownerDid as string,
        ...(typeof prov.ownerName === 'string' ? { ownerName: prov.ownerName } : {}),
        ...(typeof prov.recipeId === 'string' ? { recipeId: prov.recipeId } : {}),
      })
    }
    if (typeof rec.sourceId === 'string' && rec.sourceId.trim()) {
      sourceIdsByIndex.set(i, rec.sourceId)
    }
  })
  const recipes = raw.map((r, i) => validateImportedRecipe(r, importer.name, i))
  for (const [i, cids] of imageCidsByIndex) {
    const recipe = recipes[i]
    const label = `${importer.name}, recipe ${i + 1}`
    if (!input.resolveImageCid) {
      warnings.push(
        `${label} has ${cids.length} photo${cids.length === 1 ? '' : 's'} saved as image references that this import couldn't fetch — the photos were left out. Attach them from the original afterwards.`,
      )
      continue
    }
    let resolved = 0
    for (const cid of cids) {
      if ((recipe.photos?.length ?? 0) >= MAX_IMPORT_PHOTOS) break
      try {
        const url = await input.resolveImageCid(
          cid,
          provenanceByIndex.get(i)?.ownerDid,
        )
        if (typeof url === 'string' && url.startsWith('data:image/')) {
          recipe.photos = [...(recipe.photos ?? []), url]
          resolved += 1
        }
      } catch {
        // One unresolvable CID must not fail the whole import.
      }
    }
    const leftOut = cids.length - resolved
    if (leftOut > 0) {
      warnings.push(
        `${label}: ${resolved} of ${cids.length} photo${cids.length === 1 ? '' : 's'} could be fetched; ${leftOut} ${leftOut === 1 ? 'was' : 'were'} left out.`,
      )
    }
  }
  const timestamps = recipes.map((_, i) => timestampsByIndex.get(i))
  const provenance = recipes.map((_, i) => provenanceByIndex.get(i))
  const sourceIds = recipes.map((_, i) => sourceIdsByIndex.get(i))
  return { importer, recipes, warnings, timestamps, provenance, sourceIds }
}
