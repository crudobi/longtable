import { useRef, useState } from 'react'
import type { RecipeInput } from '../types'
import {
  loadAppViewUrl,
  loadSession,
  saveAppViewUrl,
} from '../public/atproto'
import {
  blobBytesToDataUrl,
  fetchAuthorPhotoBytes,
  fetchPublicRecipe,
  publicRecordToInput,
  publicRecordTimestamps,
  searchAppView,
  type PublicRecipe,
  type PublicSearchResult,
} from '../public/discover'
import { getActiveHub, getUserConfiguredHub } from '../hubs/hubs'
import { DEFAULT_PLC_URL } from '../public/binding'
import { friendlyError } from '../friendlyError'
import { backdropClickProps, useModalBehavior } from './modalShell'

interface DiscoverProps {
  onClose: () => void
  /**
   * App's create handler: saves the input as a new local recipe.
   * The optional timestamps are the ORIGINAL recipe's (save-a-copy
   * preserves authorship + timestamps); absent, the store stamps now.
   */
  onSaveCopy: (
    input: RecipeInput,
    timestamps?: { createdAt?: string; updatedAt?: string },
  ) => Promise<void> | void
}

function shortDid(did: string): string {
  return did.length > 28 ? `${did.slice(0, 20)}…${did.slice(-6)}` : did
}

/**
 * Read-only view of one public recipe, with its author's account DID,
 * the authoring device (verified against the author's PDS, with
 * known/new-device status — S3/H-N4), and a "Save a copy" action that
 * imports it as an ordinary local recipe.
 */
export function PublicRecipeView({
  record,
  onBack,
  onSaveCopy,
  saveError,
}: {
  record: PublicRecipe
  onBack: () => void
  onSaveCopy: () => Promise<void> | void
  /** A save failure reported by the panel (blob fetch / create). */
  saveError?: string | null
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      await onSaveCopy()
    } catch (e) {
      setError(friendlyError(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid="public-recipe-view">
      <div className="modal-actions" style={{ justifyContent: 'flex-start' }}>
        <button className="ghost" data-testid="public-back" onClick={onBack}>
          ‹ Discover
        </button>
      </div>
      <h3 className="detail-title">{record.name || 'Untitled'}</h3>
      <p className="muted">
        by <span data-testid="public-author">{record.did}</span>
      </p>
      {record.deviceDid && (
        <p className="muted">Device: {shortDid(record.deviceDid)}</p>
      )}
      {/* S3/H-N4: the device binding was verified against the author's
          PDS (not the hub), and the pin store says whether this device
          was seen for this author before — a substitution after first
          sight is visible here, not silent. */}
      {record.bindingVerifiedVia === 'pds' && (
        <p className="muted" data-testid="public-device-verified">
          Device verified against the author&apos;s PDS
          {record.deviceSeenBefore === false
            ? ' — new device for this author, first time seen. If you were not expecting a new device, treat this recipe with care.'
            : record.deviceSeenBefore === true
              ? ' — known device for this author.'
              : ''}
        </p>
      )}
      {/* L6: no DID document named a PDS for this author (the DID may
          not be registered), so the binding came from the fallback
          server and authorship is unverified — say so plainly instead
          of showing the verified badge. */}
      {record.bindingVerifiedVia === 'hint-unverified' && (
        <p className="status" data-testid="public-device-unverified">
          Author not verified — this author is not registered in the
          directory, so the recipe&apos;s authorship could not be
          confirmed. Treat the author name as unproven.
        </p>
      )}
      {record.description && <p>{record.description}</p>}
      <div className="times">
        <span>
          Prep <strong>{record.prepTimeMinutes === undefined ? '—' : `${record.prepTimeMinutes} min`}</strong>
        </span>
        <span>
          Cook <strong>{record.cookTimeMinutes === undefined ? '—' : `${record.cookTimeMinutes} min`}</strong>
        </span>
      </div>
      <section>
        <h2>Ingredients</h2>
        {record.ingredients.length === 0 ? (
          <p className="empty">No ingredients listed.</p>
        ) : (
          <ul className="ingredients">
            {record.ingredients.map((ing, i) => (
              <li key={i}>{ing}</li>
            ))}
          </ul>
        )}
      </section>
      <section>
        <h2>Steps</h2>
        {record.instructions.length === 0 ? (
          <p className="empty">No steps listed.</p>
        ) : (
          <ol className="steps">
            {record.instructions.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        )}
      </section>
      {error && <p className="status error">{error}</p>}
      {saveError && (
        <p className="status error" data-testid="public-save-error">
          {saveError}
        </p>
      )}
      <div className="modal-actions">
        <button
          className="primary"
          data-testid="public-save-copy"
          disabled={busy}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : 'Save a copy'}
        </button>
      </div>
    </div>
  )
}

/**
 * In-app discovery: search the hub AppView by name and/or ingredients,
 * open a result read-only, and save a local copy (photos are pulled from
 * the author's PDS as blobs and stored as data URLs, like any import).
 */
export function DiscoverPanel({ onClose, onSaveCopy }: DiscoverProps) {
  // U-M5: with no user-configured hub there is no discovery service
  // — the field starts empty and the panel says so, instead of
  // pre-filling the dev placeholder's localhost URL and failing
  // opaquely. Typing a URL by hand still works.
  const [configuredHub] = useState(() => getUserConfiguredHub())
  const [appViewUrl, setAppViewUrl] = useState(() =>
    configuredHub ? loadAppViewUrl() : '',
  )
  const [q, setQ] = useState('')
  const [ingredients, setIngredients] = useState('')
  const [results, setResults] = useState<PublicSearchResult[]>([])
  const [selected, setSelected] = useState<PublicRecipe | null>(null)
  const [searched, setSearched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useModalBehavior(dialogRef, onClose)
  const [saveError, setSaveError] = useState<string | null>(null)

  const search = async () => {
    if (!appViewUrl.trim()) {
      setError(
        'No discovery service is configured yet — add a hub first (Hubs on ' +
          'the main screen), or enter a discovery service URL above.',
      )
      return
    }
    setBusy(true)
    setError(null)
    setSelected(null)
    try {
      const url = appViewUrl.trim()
      saveAppViewUrl(url)
      const found = await searchAppView(url, {
        q: q.trim() || undefined,
        ingredients:
          ingredients
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean) || undefined,
      })
      setResults(found)
      setSearched(true)
    } catch (e) {
      setError(friendlyError(e, 'the discovery service'))
    } finally {
      setBusy(false)
    }
  }

  const openResult = async (r: PublicSearchResult) => {
    setBusy(true)
    setError(null)
    setSaveError(null)
    try {
      const url = appViewUrl.trim() || loadAppViewUrl()
      // S3/H-N4: the binding check resolves the author's PDS via PLC
      // first — the viewer's own PDS URL is only a fallback hint when
      // PLC yields no PDS (see binding.ts). Authors on another PDS
      // are resolved through PLC inside fetchPublicRecipe.
      // F6: when the user-configured hub carries its own PLC URL,
      // it is asked FIRST and the public directory only for authors
      // it does not know — hub-local author DIDs are not leaked to
      // plc.directory. The seeded placeholder hub contributes no
      // PLC (U-M5 consistency, Wave 3 follow-up): its endpoints are
      // not a configured discovery service, and a placeholder PLC
      // that is unreachable from the device turns every author the
      // public directory does not know into an inconclusive
      // binding-unknown, blocking the hint fallback below.
      const hub = getActiveHub()
      const plcUrl = getUserConfiguredHub()?.plcUrl
      const rec = await fetchPublicRecipe(url, r.did, r.rkey, undefined, {
        authorPdsUrl: loadSession()?.pdsUrl || hub.pdsUrl,
        plcUrls: plcUrl ? [plcUrl, DEFAULT_PLC_URL] : undefined,
      })
      // Sec N-D / rel L8 (defense-in-depth — fetchPublicRecipe already
      // rejects an envelope mismatch): never display a record whose
      // author/rkey is not the one that was asked for.
      if (rec.did !== r.did || rec.rkey !== r.rkey) {
        throw new Error(
          'The discovery service returned a different recipe than the one requested — it was not shown.',
        )
      }
      setSelected(rec)
    } catch (e) {
      setError(friendlyError(e, 'the discovery service'))
    } finally {
      setBusy(false)
    }
  }

  const saveCopyOfSelected = async () => {
    if (!selected) return
    const rec = selected
    setSaveError(null)
    try {
      // Photos live as blobs on the AUTHOR's PDS (M-N2) — resolved the
      // same way as the binding fetch (viewer's PDS as a first hint for
      // single-PDS deployments, then the author's PDS via PLC) — and
      // hash-checked against their CID before they are stored, so a
      // PDS serving wrong bytes for a CID cannot plant a wrong photo.
      const skipped: string[] = []
      const input = await publicRecordToInput(
        rec,
        async (cid, blob) => {
          const hub = getActiveHub()
          // Same configured-hub-only PLC rule as openResult (F6).
          const plcUrl = getUserConfiguredHub()?.plcUrl
          const bytes = await fetchAuthorPhotoBytes(rec.did, cid, undefined, {
            authorPdsUrl: loadSession()?.pdsUrl || hub.pdsUrl,
            plcUrls: plcUrl ? [plcUrl, DEFAULT_PLC_URL] : undefined,
          })
          return blobBytesToDataUrl(bytes, blob)
        },
        (_cid, reason) => {
          skipped.push(reason)
        },
      )
      await onSaveCopy(input, publicRecordTimestamps(rec))
      if (skipped.length > 0) {
        // The copy saved, but a photo was left out — stay open and say
        // so, instead of closing and leaving the user wondering where
        // the photo went.
        setSaveError(
          `Saved a copy, but ${skipped.length === 1 ? 'a photo' : `${skipped.length} photos`} ${skipped.length === 1 ? 'was' : 'were'} left out: ${skipped.join(' ')}`,
        )
        return
      }
      onClose()
    } catch (e) {
      // A failed photo fetch or create used to reject silently and leave
      // the panel sitting there; surface it like every other panel path.
      setSaveError(friendlyError(e, 'the discovery service'))
    }
  }

  return (
    <div className="modal-backdrop" data-testid="discover-panel" {...backdropClickProps(onClose)}>
      <div className="modal modal-wide" role="dialog" aria-label="Discover public recipes" ref={dialogRef} tabIndex={-1}>
        {selected ? (
          <PublicRecipeView
            record={selected}
            onBack={() => setSelected(null)}
            onSaveCopy={saveCopyOfSelected}
            saveError={saveError}
          />
        ) : (
          <>
            <h2>Discover public recipes</h2>
            <p className="muted">
              Public recipes are published by their authors on ATProto.
              Saving a copy imports it into your local recipe box.
            </p>
            {!configuredHub && !appViewUrl.trim() && (
              <p className="status" data-testid="discover-not-configured">
                No discovery service is configured yet. Discover searches
                the service run by your hub — add a hub first (Hubs on the
                main screen), or enter a discovery service URL below.
              </p>
            )}
            <label className="field-label" htmlFor="appview-url">Discovery service (AppView) URL</label>
            <input
              id="appview-url"
              type="url"
              data-testid="field-appview-url"
              placeholder="No discovery service configured"
              value={appViewUrl}
              onChange={(e) => setAppViewUrl(e.target.value)}
            />
            <p className="muted">
              Usually set by your hub — change it only if you use a different
              discovery service.
            </p>
            <label className="field-label" htmlFor="discover-q">Search by name</label>
            <input
              id="discover-q"
              type="text"
              data-testid="field-discover-q"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <label className="field-label" htmlFor="discover-ingredients">
              Ingredients (comma-separated)
            </label>
            <input
              id="discover-ingredients"
              type="text"
              data-testid="field-discover-ingredients"
              value={ingredients}
              onChange={(e) => setIngredients(e.target.value)}
            />
            {error && <p className="status error">{error}</p>}
            <div className="modal-actions">
              <button
                className="primary"
                data-testid="discover-search"
                disabled={busy}
                onClick={() => void search()}
              >
                {busy ? 'Searching…' : 'Search'}
              </button>
              <button className="ghost" data-testid="close-discover" onClick={onClose}>
                Close
              </button>
            </div>
            {!searched && results.length === 0 && (
              <p className="empty" data-testid="discover-hint">
                Search for a dish by name, or list ingredients you have —
                for example “eggs, spinach” — to find public recipes that
                use them.
              </p>
            )}
            {searched && results.length === 0 && (
              <p className="empty" data-testid="discover-no-results">
                No public recipes matched — try a shorter name or fewer ingredients.
              </p>
            )}
            <ul className="recipe-cards">
              {results.map((r) => (
                <li key={`${r.did}/${r.rkey}`}>
                  <button
                    className="recipe-card"
                    data-testid="discover-result"
                    onClick={() => void openResult(r)}
                  >
                    <span className="recipe-card-title">{r.title}</span>
                    <span className="recipe-card-meta">{shortDid(r.did)}</span>
                    {/* S10: search summaries are UNVERIFIED until opened
                        (the summary alone cannot be signature-checked —
                        see discover.ts), so every card says so plainly
                        instead of implying the DID attribution is
                        verified. Opening the card verifies the full
                        record before anything is displayed. */}
                    <span className="recipe-card-meta" data-testid="discover-result-unverified">
                      Unverified — open to verify
                    </span>
                    {r.ingredients.length > 0 && (
                      <span className="recipe-card-meta">
                        {r.ingredients.slice(0, 3).join(', ')}
                        {r.ingredients.length > 3 ? '…' : ''}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}
