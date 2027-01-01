import { useEffect, useMemo, useRef, useState } from 'react'
import type { RecipeInput, SourceTimestamps } from '../types'
import { MAX_IMPORT_FILE_BYTES, type ImportProvenance } from '../importers/contract'
import type { ImporterInput, RecipeImporter } from '../importers/contract'
import {
  ensurePluginsLoaded,
  listImporters,
  listPluginIssues,
  runImporter,
} from '../importers/registry'
import { makePdsImageResolver } from '../importers/resolveImageCid'
import { friendlyError } from '../friendlyError'
import { backdropClickProps, useModalBehavior } from './modalShell'

interface Props {
  onClose: () => void
  /** This device's DID, or null when it has no identity yet — the
   * fallback author for image CIDs in the device's own public records
   * re-imported without provenance (M6). */
  ownDid?: string | null
  /** Create the validated recipes in the cookbook. Called only after the
   *  whole import run validated — a failed run imports nothing. The
   *  per-recipe source timestamps (M24) ride along so an import of a
   *  backup keeps its original times, and the provenance + source ids
   *  (2026-11-28 fix wave) ride along so received copies are recorded
   *  and own exports keep their ids. Returns what was actually created
   *  (plus duplicates skipped as already present), or null when the
   *  creation failed — the caller already surfaced the error, and the
   *  panel must not then report a false success. */
  onImported: (
    recipes: RecipeInput[],
    timestamps?: (SourceTimestamps | undefined)[],
    extra?: {
      provenance?: (ImportProvenance | undefined)[]
      sourceIds?: (string | undefined)[]
    },
  ) => Promise<{ importedTitles: string[]; skippedTitles: string[] } | null> | void
}

/**
 * Import recipes through the importer registry (Importer API v1).
 *
 * Every importer the app ships — plus any drop-in plugins found in
 * src/importers/plugins — is listed here with the input it accepts:
 * a file, pasted text, or a URL. Plugins that failed to load are named,
 * with the reason, instead of failing silently.
 */
export function ImportPanel({ onClose, onImported, ownDid }: Props) {
  const [importers, setImporters] = useState<RecipeImporter[]>(() => listImporters())
  const [issues, setIssues] = useState(() => listPluginIssues())
  const [selectedId, setSelectedId] = useState<string>(() => listImporters()[0]?.id ?? '')
  const [url, setUrl] = useState('')
  const [text, setText] = useState('')
  const [fileText, setFileText] = useState<string | null>(null)
  const [fileName, setFileName] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useModalBehavior(dialogRef, onClose)

  // Drop-in plugins load lazily; refresh the list when they land.
  useEffect(() => {
    let live = true
    void ensurePluginsLoaded().then(() => {
      if (!live) return
      setImporters(listImporters())
      setIssues(listPluginIssues())
    })
    return () => {
      live = false
    }
  }, [])

  const selected = useMemo(
    () => importers.find((i) => i.id === selectedId) ?? importers[0],
    [importers, selectedId],
  )

  const pickFile = async (file: File | null) => {
    setResult(null)
    setWarnings([])
    setError(null)
    if (!file) {
      setFileText(null)
      setFileName('')
      return
    }
    // Integrity M17: cap the file before reading it — a huge file
    // cannot be imported anyway (at most 500 recipes per run), and
    // reading it into memory first would waste the device's RAM.
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      setFileText(null)
      setFileName('')
      setError(
        `That file is too large (${(file.size / 1048576).toFixed(1)} MB; at most 10 MB). Choose a smaller file.`,
      )
      return
    }
    try {
      setFileText(await file.text())
      setFileName(file.name)
    } catch {
      setError("That file couldn't be read on this device.")
    }
  }

  const buildInput = (): ImporterInput | null => {
    if (!selected) return null
    if (selected.accepts.includes('url') && url.trim()) {
      return { kind: 'url', url: url.trim() }
    }
    if (selected.accepts.includes('file') && fileText !== null) {
      return { kind: 'file', text: fileText, fileName }
    }
    if (selected.accepts.includes('text') && text.trim()) {
      return { kind: 'text', text }
    }
    // Fall back to whichever declared kind the user filled in.
    if (selected.accepts.includes('file')) return { kind: 'file', text: fileText ?? '' }
    if (selected.accepts.includes('text')) return { kind: 'text', text }
    if (selected.accepts.includes('url')) return { kind: 'url', url: url.trim() }
    return null
  }

  const run = async () => {
    if (!selected) return
    const input = buildInput()
    if (!input) return
    setBusy(true)
    setResult(null)
    setWarnings([])
    setError(null)
    try {
      const {
        recipes,
        warnings: runWarnings,
        timestamps,
        provenance,
        sourceIds,
      } = await runImporter(selected.id, {
        ...input,
        // M6: image CIDs in an imported public record resolve from the
        // author's PDS (provenance owner DID first, this device's DID
        // for its own records); without a DID the photos warn as before.
        resolveImageCid: makePdsImageResolver(ownDid),
      })
      const summary = await onImported(recipes, timestamps, { provenance, sourceIds })
      // A null summary means creation failed (the error is already
      // shown by the caller) — report nothing, never a false success.
      if (!summary) return
      const titles = summary.importedTitles
      const skipped = summary.skippedTitles
      setResult(
        (titles.length === 0
          ? 'Nothing new was imported.'
          : titles.length === 1
            ? `Imported “${titles[0]}”.`
            : `Imported ${titles.length} recipes: ${titles.map((t) => `“${t}”`).join(', ')}.`) +
          (skipped.length > 0
            ? ` ${skipped.length} ${skipped.length === 1 ? 'recipe was' : 'recipes were'} already in your cookbook and ${skipped.length === 1 ? 'was' : 'were'} skipped: ${skipped.map((t) => `“${t}”`).join(', ')}.`
            : '') +
          (runWarnings.length > 0 ? ` ${runWarnings.join(' ')}` : ''),
      )
      setWarnings(runWarnings)
      setText('')
      setFileText(null)
      setFileName('')
      setUrl('')
    } catch (e) {
      setError(friendlyError(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" data-testid="import-panel" {...backdropClickProps(onClose)}>
      <div className="modal modal-wide" role="dialog" aria-label="Import recipes" ref={dialogRef} tabIndex={-1}>
        <h2>Import recipes</h2>
        <p className="muted">
          Bring recipes in from another app or a file. Pick where they're
          coming from, give Longtable the source, and the recipes land in
          your cookbook — stored on this device like everything else.
        </p>

        <label className="field-label" htmlFor="importer-select">Import from</label>
        <select
          id="importer-select"
          data-testid="importer-select"
          value={selected?.id ?? ''}
          onChange={(e) => {
            setSelectedId(e.target.value)
            setResult(null)
            setError(null)
          }}
        >
          {importers.map((i) => (
            <option key={i.id} value={i.id}>
              {i.name}
            </option>
          ))}
        </select>
        {selected?.description && <p className="muted">{selected.description}</p>}

        {issues.length > 0 && (
          <div className="status error" data-testid="plugin-issues">
            {issues.map((issue) => (
              <p key={issue.file}>
                An importer plugin ({issue.file.split('/').pop()}) couldn't load: {issue.message}.
                Everything else still works.
              </p>
            ))}
          </div>
        )}

        {selected?.accepts.includes('url') && (
          <>
            <label className="field-label" htmlFor="import-url">Recipe page URL</label>
            <input
              id="import-url"
              type="url"
              inputMode="url"
              placeholder="https://example.com/recipe"
              data-testid="import-url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </>
        )}

        {selected?.accepts.includes('file') && (
          <>
            <label className="field-label" htmlFor="import-file">File</label>
            <input
              id="import-file"
              type="file"
              accept={(selected.fileExtensions ?? []).join(',') || undefined}
              data-testid="import-file"
              onChange={(e) => void pickFile(e.target.files?.[0] ?? null)}
            />
            {fileName && <p className="muted">Chosen: {fileName}</p>}
          </>
        )}

        {selected?.accepts.includes('text') && (
          <>
            <label className="field-label" htmlFor="import-text">
              …or paste the {selected.accepts.includes('file') ? 'file contents' : 'text'} here
            </label>
            <textarea
              id="import-text"
              rows={6}
              data-testid="import-text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Paste here"
            />
          </>
        )}

        {result && (
          <p className="status" data-testid="import-result">{result}</p>
        )}
        {warnings.length > 0 && (
          <div className="status" data-testid="import-warnings">
            {warnings.map((w, i) => (
              <p key={i}>{w}</p>
            ))}
          </div>
        )}
        {error && (
          <p className="status error" data-testid="import-error">{error}</p>
        )}

        <div className="modal-actions">
          <button
            className="primary"
            data-testid="run-import"
            disabled={busy || !selected}
            onClick={() => void run()}
          >
            {busy ? 'Importing…' : 'Import'}
          </button>
          <button className="ghost" data-testid="close-import" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
