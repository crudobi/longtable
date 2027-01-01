/**
 * longtable-json export — Wave 3 C3 (export half).
 *
 * A versioned, human-readable JSON file holding the user's recipes and
 * their friends list (name + DID only). It is the same shape the
 * existing `longtable-json` importer already reads (`{ "recipes": [...] }`
 * — see src/importers/jsonImporter.ts), so an export round-trips through
 * the Import panel with no new import code: export → Import → the same
 * recipes land back in the cookbook.
 *
 * What is deliberately NOT in here: anything secret. The file is
 * plaintext by design (it is meant to be opened, read, and handed to the
 * importer), so it carries no pair secrets, no key-vault entries, and no
 * identity key. A friends-only recipe exported here keeps its
 * `visibility` marker, but the keys that make the share work live only
 * in the encrypted backup (src/backup/backup.ts) — restoring sharing
 * from a bare JSON export alone needs re-pairing and re-sharing. The
 * file says so in its own `notes` field so nobody mistakes it for a
 * full backup — and the notes also say, in plain words, that the
 * friends-only recipes themselves are in the file in full: anyone
 * holding it can read their contents.
 *
 * Provenance (2026-11-28 fix wave): every recipe carries a
 * `provenance` marker — 'own', or 'received' with the owner's DID —
 * so a re-imported received copy cannot be published or shared onward
 * as the importer's own (the importer records it; the publish/share
 * gates refuse it). The recipe's own export id is carried too, so an
 * own export re-imported after the original was deleted keeps its id
 * instead of minting a fresh one that would orphan the original's
 * public record on re-publish.
 */
import type { KeyValueStore } from '../identity/identity'
import { listFriends, type FriendRecord } from '../friends/friends'
import { getRecipeProvenance } from '../friends/provenance'
import { getOrCreateIndex, getRecipe, listRecipes } from '../store/recipes'
import type { YjsStore } from '../store/repo'
import type { Recipe } from '../types'
import { localDateStamp } from './lastBackup'

export const EXPORT_FORMAT = 'longtable-json' as const
export const EXPORT_VERSION = 1 as const

/** One recipe as it appears in the export file. */
export interface ExportedRecipe {
  /** Stable recipe id (the Yjs doc guid). The importer ignores it — a
   *  plain import mints fresh ids — but the encrypted backup restores
   *  it, and keeping it here makes the two formats visibly the same
   *  collection. */
  id: string
  title: string
  ingredients: string[]
  steps: string[]
  photos: string[]
  prepMinutes?: number
  cookMinutes?: number
  /** Present only when the recipe is not private. */
  visibility?: 'private' | 'friends-only' | 'public'
  /**
   * Provenance: 'own' for this device's own recipe, 'received' for a
   * copy a friend shared. A received copy carries the owner's DID
   * (and name + their recipe id when known) so the importer can record
   * it and the publish/share gates can refuse it as not-ours.
   */
  provenance?: 'own' | 'received'
  /** DID of the friend this copy was received from (received only;
   * absent when ownerClaim is 'unknown', L8). */
  ownerDid?: string
  /** How much the ownerDid is worth (L8; see provenance.ts). */
  ownerClaim?: 'verified' | 'claimed' | 'unknown'
  /** Display name the owner announced, if known (received only). */
  ownerName?: string
  /** The owner's recipe id for this copy (received only). */
  ownerRecipeId?: string
  description?: string
  recipeYield?: string
  tags?: string[]
  author?: string
  sourceUrl?: string
  createdAt: string
  updatedAt: string
}

export interface ExportedFriend {
  name: string
  did: string
}

/** Provenance for one exported recipe (see ExportedRecipe). */
export interface ExportProvenance {
  kind: 'own' | 'received'
  ownerDid?: string
  ownerClaim?: 'verified' | 'claimed' | 'unknown'
  ownerName?: string
  ownerRecipeId?: string
}

export interface LongtableExport {
  format: typeof EXPORT_FORMAT
  version: typeof EXPORT_VERSION
  exportedAt: string
  /** Plain-language scope note, so the file is self-describing. */
  notes: string
  recipes: ExportedRecipe[]
  /** Name + DID only — never pair secrets (see module header). */
  friends: ExportedFriend[]
}

export const EXPORT_NOTES =
  'Longtable recipe export. Recipes only, plus friends by name and DID. ' +
  'This file is NOT a full backup: it holds no identity key, no key-vault ' +
  'entries, and no friend pair secrets, so friends-only shares cannot be ' +
  'restored from it alone. Use the encrypted backup (Backup panel) for that. ' +
  'Warning: this file is plaintext, and friends-only recipes are in it in ' +
  'full — anyone holding this file can read their contents.'

export class ExportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExportError'
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

function isVisibility(v: unknown): v is ExportedRecipe['visibility'] {
  return v === 'private' || v === 'friends-only' || v === 'public'
}

/** Build the export document from already-loaded recipes and friends. */
export function buildExport(
  recipes: { id: string; recipe: Recipe; provenance?: ExportProvenance }[],
  friends: FriendRecord[],
  exportedAt: string = new Date().toISOString(),
): LongtableExport {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt,
    notes: EXPORT_NOTES,
    recipes: recipes.map(({ id, recipe, provenance }) => ({
      id,
      title: recipe.title,
      ingredients: [...recipe.ingredients],
      steps: [...recipe.steps],
      photos: [...recipe.photos],
      ...(recipe.prepMinutes !== undefined ? { prepMinutes: recipe.prepMinutes } : {}),
      ...(recipe.cookMinutes !== undefined ? { cookMinutes: recipe.cookMinutes } : {}),
      ...(recipe.visibility !== undefined ? { visibility: recipe.visibility } : {}),
      // Provenance rides with the recipe: 'own', or 'received' with
      // the owner's DID, so a re-import cannot launder a received
      // copy into an own one (see the module header).
      ...(provenance !== undefined ? { provenance: provenance.kind } : {}),
      ...(provenance?.ownerDid !== undefined ? { ownerDid: provenance.ownerDid } : {}),
      ...(provenance?.ownerClaim !== undefined ? { ownerClaim: provenance.ownerClaim } : {}),
      ...(provenance?.ownerName !== undefined ? { ownerName: provenance.ownerName } : {}),
      ...(provenance?.ownerRecipeId !== undefined ? { ownerRecipeId: provenance.ownerRecipeId } : {}),
      ...(recipe.description !== undefined ? { description: recipe.description } : {}),
      ...(recipe.recipeYield !== undefined ? { recipeYield: recipe.recipeYield } : {}),
      ...(recipe.tags !== undefined ? { tags: [...recipe.tags] } : {}),
      ...(recipe.author !== undefined ? { author: recipe.author } : {}),
      ...(recipe.sourceUrl !== undefined ? { sourceUrl: recipe.sourceUrl } : {}),
      createdAt: recipe.createdAt,
      updatedAt: recipe.updatedAt,
    })),
    friends: friends.map((f) => ({ name: f.name, did: f.did })),
  }
}

/** Serialize an export document (2-space JSON, trailing newline). */
export function serializeExport(exp: LongtableExport): string {
  return JSON.stringify(exp, null, 2) + '\n'
}

/**
 * Parse and validate an export document. Throws ExportError on anything
 * malformed. Unknown fields are ignored (forward compatibility); the
 * recipe content itself is validated field by field, mirroring the
 * importer contract's limits.
 */
export function parseExport(text: string): LongtableExport {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ExportError('That file is not valid JSON — check the file and try again.')
  }
  if (!isRecord(parsed)) {
    throw new ExportError('That file is not a Longtable export (expected a JSON object).')
  }
  if (
    parsed.format === EXPORT_FORMAT &&
    typeof parsed.version === 'number' &&
    parsed.version > EXPORT_VERSION
  ) {
    // L6: a newer format version means a newer app made this file —
    // say so, instead of the generic "not an export" rejection.
    throw new ExportError(
      `That export was made by a newer version of Longtable ` +
        `(v${parsed.version}) — update the app to open it.`,
    )
  }
  if (parsed.format !== EXPORT_FORMAT || parsed.version !== EXPORT_VERSION) {
    throw new ExportError(
      `That file is not a ${EXPORT_FORMAT} v${EXPORT_VERSION} export ` +
        `(found format ${String(parsed.format)} v${String(parsed.version)}).`,
    )
  }
  if (typeof parsed.exportedAt !== 'string' || !parsed.exportedAt) {
    throw new ExportError('That export file has no export date.')
  }
  if (!Array.isArray(parsed.recipes)) {
    throw new ExportError('That export file has no recipes list.')
  }
  const recipes: ExportedRecipe[] = parsed.recipes.map((raw, i) => {
    const where = `export recipe ${i + 1}`
    if (!isRecord(raw)) throw new ExportError(`${where}: not a JSON object.`)
    if (typeof raw.id !== 'string' || !raw.id) {
      throw new ExportError(`${where}: missing an id.`)
    }
    if (typeof raw.title !== 'string' || !raw.title.trim()) {
      throw new ExportError(`${where}: missing a title.`)
    }
    if (!isStringArray(raw.ingredients) || !isStringArray(raw.steps)) {
      throw new ExportError(`${where}: ingredients and steps must be lists of text.`)
    }
    if (raw.photos !== undefined && !isStringArray(raw.photos)) {
      throw new ExportError(`${where}: photos must be a list of text.`)
    }
    for (const key of ['prepMinutes', 'cookMinutes'] as const) {
      const v = raw[key]
      if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
        throw new ExportError(`${where}: "${key}" must be a number of minutes (0 or more).`)
      }
    }
    if (raw.visibility !== undefined && !isVisibility(raw.visibility)) {
      throw new ExportError(`${where}: unknown visibility "${String(raw.visibility)}".`)
    }
    if (
      raw.provenance !== undefined &&
      raw.provenance !== 'own' &&
      raw.provenance !== 'received'
    ) {
      throw new ExportError(`${where}: unknown provenance "${String(raw.provenance)}".`)
    }
    if (
      raw.ownerClaim !== undefined &&
      raw.ownerClaim !== 'verified' &&
      raw.ownerClaim !== 'claimed' &&
      raw.ownerClaim !== 'unknown'
    ) {
      throw new ExportError(`${where}: unknown ownerClaim "${String(raw.ownerClaim)}".`)
    }
    if (raw.provenance === 'received' && raw.ownerClaim !== 'unknown') {
      if (typeof raw.ownerDid !== 'string' || !raw.ownerDid.startsWith('did:key:z')) {
        throw new ExportError(`${where}: a received recipe must name its owner's DID.`)
      }
    }
    for (const key of ['ownerDid', 'ownerName', 'ownerRecipeId'] as const) {
      if (raw[key] !== undefined && typeof raw[key] !== 'string') {
        throw new ExportError(`${where}: "${key}" must be text.`)
      }
    }
    for (const key of ['description', 'recipeYield', 'author', 'sourceUrl'] as const) {
      if (raw[key] !== undefined && typeof raw[key] !== 'string') {
        throw new ExportError(`${where}: "${key}" must be text.`)
      }
    }
    if (raw.tags !== undefined && !isStringArray(raw.tags)) {
      throw new ExportError(`${where}: tags must be a list of text.`)
    }
    if (typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') {
      throw new ExportError(`${where}: missing created/updated timestamps.`)
    }
    return {
      id: raw.id,
      title: raw.title,
      ingredients: raw.ingredients,
      steps: raw.steps,
      photos: (raw.photos as string[] | undefined) ?? [],
      ...(typeof raw.prepMinutes === 'number' ? { prepMinutes: raw.prepMinutes } : {}),
      ...(typeof raw.cookMinutes === 'number' ? { cookMinutes: raw.cookMinutes } : {}),
      ...(isVisibility(raw.visibility) ? { visibility: raw.visibility } : {}),
      ...(raw.provenance === 'own' || raw.provenance === 'received'
        ? { provenance: raw.provenance }
        : {}),
      ...(typeof raw.ownerDid === 'string' && raw.ownerDid ? { ownerDid: raw.ownerDid } : {}),
      ...(raw.ownerClaim === 'verified' || raw.ownerClaim === 'claimed' || raw.ownerClaim === 'unknown'
        ? { ownerClaim: raw.ownerClaim }
        : {}),
      ...(typeof raw.ownerName === 'string' ? { ownerName: raw.ownerName } : {}),
      ...(typeof raw.ownerRecipeId === 'string' ? { ownerRecipeId: raw.ownerRecipeId } : {}),
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      ...(typeof raw.recipeYield === 'string' ? { recipeYield: raw.recipeYield } : {}),
      ...(isStringArray(raw.tags) ? { tags: raw.tags } : {}),
      ...(typeof raw.author === 'string' ? { author: raw.author } : {}),
      ...(typeof raw.sourceUrl === 'string' ? { sourceUrl: raw.sourceUrl } : {}),
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    }
  })
  if (!Array.isArray(parsed.friends)) {
    throw new ExportError('That export file has no friends list.')
  }
  const friends: ExportedFriend[] = parsed.friends.map((raw, i) => {
    if (
      !isRecord(raw) ||
      typeof raw.name !== 'string' ||
      typeof raw.did !== 'string' ||
      !raw.did.startsWith('did:key:z')
    ) {
      throw new ExportError(`export friend ${i + 1}: expected a name and a did:key DID.`)
    }
    return { name: raw.name, did: raw.did }
  })
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: parsed.exportedAt,
    notes: typeof parsed.notes === 'string' ? parsed.notes : '',
    recipes,
    friends,
  }
}

/**
 * Collect the user's current recipes + friends into an export document.
 * Reads through the store's existing accessors only; touches nothing.
 */
export async function collectExport(
  repo: YjsStore,
  kv: KeyValueStore,
): Promise<LongtableExport> {
  const index = await getOrCreateIndex(repo, kv)
  const summaries = await listRecipes(index)
  const recipes: { id: string; recipe: Recipe; provenance: ExportProvenance }[] = []
  let skipped = 0
  for (const s of summaries) {
    const recipe = await getRecipe(repo, s.url)
    if (!recipe) {
      skipped++
      continue
    }
    // Provenance rides with the recipe: a received copy is marked
    // with its owner, so re-import cannot launder it into an own
    // recipe; an own recipe is marked 'own' explicitly, so the
    // importer can tell it apart from an old export with no marker.
    const prov = getRecipeProvenance(s.id, kv)
    recipes.push({
      id: s.id,
      recipe,
      provenance: prov
        ? {
            kind: 'received',
            ...(prov.ownerDid ? { ownerDid: prov.ownerDid } : {}),
            ...(prov.ownerClaim ? { ownerClaim: prov.ownerClaim } : {}),
            ...(prov.ownerName ? { ownerName: prov.ownerName } : {}),
            ...(prov.recipeId ? { ownerRecipeId: prov.recipeId } : {}),
          }
        : { kind: 'own' },
    })
  }
  // An export that silently drops recipes is worse than no export: the
  // user reads "Exported N recipes" and believes it complete. An index
  // entry whose document cannot be read means the index or the store
  // is damaged — refuse, and say how many recipes are unreadable.
  if (skipped > 0) {
    throw new ExportError(
      `Cannot export right now: ${skipped} ${skipped === 1 ? 'recipe' : 'recipes'} ` +
        `in the cookbook could not be read. An export made now would leave ` +
        `${skipped === 1 ? 'it' : 'them'} out, so nothing was written.`,
    )
  }
  return buildExport(recipes, listFriends(kv))
}

/** Suggested filename for a download/share, e.g. `longtable-export-2026-11-21.json`. */
export function exportFileName(exportedAt: string = new Date().toISOString()): string {
  return `longtable-export-${localDateStamp(exportedAt)}.json`
}
