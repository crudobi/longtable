/**
 * Last-backup record + backup-nudge state (Wave 7, U-H1 + U-L5).
 *
 * The app never knew when its last encrypted backup was made, so
 * nothing could nudge the user to make the first one — or to make
 * another one after adding recipes. This module is the whole of that
 * memory: a small JSON record in the app's key/value store (not a
 * secret — a date and a count), plus the user's dismissals of each
 * nudge kind.
 *
 * Nudge kinds (H8): 'first' — the first recipe is saved and there is
 * no backup yet; 'ten' — ~10 recipes and still no backup; 'changed'
 * — recipes were added since the last backup. A dismissal is stored
 * per kind; 'changed' is keyed by the backup it was dismissed
 * against, so a fresh backup re-arms it for the next batch of new
 * recipes.
 */
import type { KeyValueStore } from '../store/recipes'

/**
 * Local-calendar date stamp (YYYY-MM-DD) for a backup/export
 * filename (U-L6). The panel shows the last-backup date in local
 * time, so the filename must too — slicing the UTC ISO string put
 * tomorrow's date on an evening backup. Unparseable input falls
 * back to its first 10 chars, as before.
 */
export function localDateStamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export interface LastBackupRecord {
  /** ISO-8601 time the backup file was created. */
  at: string
  /** How many recipes the backup held. */
  recipeCount: number
}

export interface BackupNudgeDismissals {
  afterFirst?: string
  afterTen?: string
  /** The `at` of the last backup this nudge was dismissed against. */
  afterChange?: string
}

export type BackupNudgeKind = 'first' | 'ten' | 'changed'

const LAST_BACKUP_KEY = 'longtable:last-backup:v1'
const NUDGE_DISMISSALS_KEY = 'longtable:backup-nudge-dismissed:v1'

function memoryKv(): KeyValueStore {
  const map = new Map<string, string>()
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v)
    },
  }
}

function defaultKv(): KeyValueStore {
  try {
    if (typeof localStorage !== 'undefined') return localStorage
  } catch {
    /* storage unavailable (node tests, private mode) — fall through */
  }
  return memoryKv()
}

function readJson<T>(kv: KeyValueStore, key: string): T | null {
  let raw: string | null
  try {
    raw = kv.getItem(key)
  } catch {
    return null
  }
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    // Corrupt record reads as absent, never throws — the nudge just
    // fires again instead of breaking the list view.
    return null
  }
}

function isLastBackup(o: unknown): o is LastBackupRecord {
  if (typeof o !== 'object' || o === null) return false
  const r = o as Record<string, unknown>
  return (
    typeof r.at === 'string' &&
    typeof r.recipeCount === 'number' &&
    Number.isFinite(r.recipeCount)
  )
}

export function loadLastBackup(kv: KeyValueStore = defaultKv()): LastBackupRecord | null {
  const read = readJson<unknown>(kv, LAST_BACKUP_KEY)
  return isLastBackup(read) ? read : null
}

/**
 * Record a backup that was just made (or restored from — the restored
 * state came from the backup made at `at`). Returns the record.
 */
export function recordBackup(
  recipeCount: number,
  at: string = new Date().toISOString(),
  kv: KeyValueStore = defaultKv(),
): LastBackupRecord {
  const record: LastBackupRecord = { at, recipeCount }
  try {
    kv.setItem(LAST_BACKUP_KEY, JSON.stringify(record))
  } catch {
    /* storage unavailable — the panel still reports the backup itself */
  }
  return record
}

export function loadNudgeDismissals(
  kv: KeyValueStore = defaultKv(),
): BackupNudgeDismissals {
  const read = readJson<unknown>(kv, NUDGE_DISMISSALS_KEY)
  if (typeof read !== 'object' || read === null) return {}
  const r = read as Record<string, unknown>
  return {
    ...(typeof r.afterFirst === 'string' ? { afterFirst: r.afterFirst } : {}),
    ...(typeof r.afterTen === 'string' ? { afterTen: r.afterTen } : {}),
    ...(typeof r.afterChange === 'string' ? { afterChange: r.afterChange } : {}),
  }
}

export function dismissNudge(
  kind: BackupNudgeKind,
  againstBackupAt: string | null,
  kv: KeyValueStore = defaultKv(),
): BackupNudgeDismissals {
  const next: BackupNudgeDismissals = {
    ...loadNudgeDismissals(kv),
    ...(kind === 'first'
      ? { afterFirst: new Date().toISOString() }
      : kind === 'ten'
        ? { afterTen: new Date().toISOString() }
        : { afterChange: againstBackupAt ?? '' }),
  }
  try {
    kv.setItem(NUDGE_DISMISSALS_KEY, JSON.stringify(next))
  } catch {
    /* storage unavailable — the banner just shows again next launch */
  }
  return next
}

/**
 * Which nudge, if any, the list view should show right now. Pure:
 * the caller passes the already-loaded record + dismissals.
 */
export function backupNudgeKind(
  recipeCount: number,
  lastBackup: LastBackupRecord | null,
  dismissals: BackupNudgeDismissals,
): BackupNudgeKind | null {
  if (recipeCount <= 0) return null
  if (!lastBackup) {
    if (recipeCount >= 10) return dismissals.afterTen ? null : 'ten'
    return dismissals.afterFirst ? null : 'first'
  }
  if (recipeCount <= lastBackup.recipeCount) return null
  return dismissals.afterChange === lastBackup.at ? null : 'changed'
}
