import { useState } from 'react'
import type { RecipeSummary } from '../types'
import { filterSummaries } from '../store/recipes'

interface Props {
  recipes: RecipeSummary[]
  onOpen: (id: string) => void
  onNew: () => void
  onJoin: () => void
  onFriends: () => void
  /** Open the importer panel (Phase 5: Importer API v1 front door). */
  onImport?: () => void
  /** Open the public-recipe discovery panel (Phase 3). */
  onDiscover?: () => void
  /** Open the hub settings (Phase 4). */
  onHubs?: () => void
  /** Open the developer settings (localhost API, E9). */
  onDeveloper?: () => void
  /** Open backup & restore (Wave 3 C3: export + encrypted backup). */
  onBackup?: () => void
  /**
   * Recipe ids with an active P2P share (Wave 7, U-H2): their cards
   * carry a Shared chip next to the visibility chip.
   */
  sharedRecipeIds?: ReadonlySet<string>
}

/**
 * Visibility chip copy (U-H2): the detail view's badge copy, reused
 * verbatim — including a Private chip, so the list never leaves the
 * tier to be guessed from the absence of a chip.
 */
export function visibilityChipText(summary: RecipeSummary): string {
  if (summary.visibility === 'friends-only') return 'Friends-only — encrypted for chosen friends'
  if (summary.visibility === 'public') return 'Public — published for anyone to find'
  return 'Private'
}

function formatDate(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString()
}

export function RecipeList({ recipes, onOpen, onNew, onJoin, onFriends, onImport, onDiscover, onHubs, onDeveloper, onBackup, sharedRecipeIds }: Props) {
  // Int L10 part (b): the list finally has a search — it filters the
  // already-loaded summaries (filterSummaries), so searching costs no
  // extra doc reads. Wave 7 (U-M2): it matches the title AND the
  // index search text (ingredients + steps, stamped at create/update
  // and backfilled at startup), not the title alone.
  const [query, setQuery] = useState('')
  const shown = filterSummaries(recipes, query)
  return (
    <div className="view" data-testid="recipe-list">
      <header className="app-header list-header">
        <div className="header-main">
          <h1>Longtable</h1>
          <button className="primary" data-testid="new-recipe" onClick={onNew}>
            + New recipe
          </button>
          <button data-testid="join-recipe" onClick={onJoin}>
            Join shared
          </button>
        </div>
        <div className="header-more">
          {onImport && (
            <button data-testid="open-import" onClick={onImport}>
              Import
            </button>
          )}
          {onBackup && (
            <button data-testid="open-backup" onClick={onBackup}>
              Backup
            </button>
          )}
          <button data-testid="friends-open" onClick={onFriends}>
            Friends
          </button>
          {onDiscover && (
            <button data-testid="open-discover" onClick={onDiscover}>
              Discover
            </button>
          )}
          {onHubs && (
            <button data-testid="open-hubs" onClick={onHubs}>
              Hubs
            </button>
          )}
          {onDeveloper && (
            <button data-testid="open-developer" onClick={onDeveloper}>
              Developer
            </button>
          )}
        </div>
      </header>
      {recipes.length > 0 && (
        <div className="field">
          <input
            type="search"
            data-testid="recipe-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search recipes, ingredients, steps…"
            aria-label="Search recipes, ingredients, and steps"
          />
        </div>
      )}
      {recipes.length === 0 ? (
        <div className="empty empty-state" data-testid="cookbook-empty">
          <p>
            No recipes yet — this is your cookbook, and it lives on this
            device. No account, no cloud.
          </p>
          <p>
            Tap <strong>+ New recipe</strong> to write your first one, or{' '}
            <strong>Import</strong> to bring recipes in from a web page, a
            JSON file, or another app. When you're ready to share,{' '}
            <strong>Friends</strong> pairs you with another cook and{' '}
            <strong>Discover</strong> finds public recipes once you've
            added a hub.
          </p>
          <p>
            <strong>Back up now</strong> — if this phone is lost, your
            recipes go with it. There is no cloud copy.
            {onBackup && (
              <>
                {' '}
                <button className="primary" data-testid="empty-backup-now" onClick={onBackup}>
                  Back up now
                </button>
              </>
            )}
          </p>
        </div>
      ) : shown.length === 0 ? (
        <div className="empty" data-testid="recipe-search-empty">
          <p>No recipes match “{query.trim()}” — try a shorter word.</p>
        </div>
      ) : (
        <ul className="recipe-cards">
          {shown.map((r) => (
            <li key={r.id}>
              <button
                className="recipe-card"
                data-testid="recipe-item"
                onClick={() => onOpen(r.id)}
              >
                <span className="recipe-card-title">{r.title || 'Untitled'}</span>
                <span className="recipe-card-meta">{formatDate(r.updatedAt)}</span>
                <span className="badge recipe-card-chip" data-testid="recipe-visibility-chip">
                  {visibilityChipText(r)}
                </span>
                {sharedRecipeIds?.has(r.id) && (
                  <span className="badge recipe-card-chip" data-testid="recipe-shared-chip">
                    Shared — syncing with a friend
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
