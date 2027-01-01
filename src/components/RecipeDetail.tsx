import { useEffect, useState } from 'react'
import type { Recipe, VisibilityTier } from '../types'
import { peerCount, sharePeerError } from '../p2p/share'
import { CookMode } from './CookMode'

interface Props {
  recipe: Recipe
  onEdit: () => void
  onDelete: () => void
  onShare: () => void
  onShareFriends: () => void
  onBack: () => void
  /**
   * Set the visibility tier (Phase 3). App implements the real byte
   * movement: public publishes a signed ATProto record, leaving public
   * deletes it, friends-only opens the friend picker. Optional so the
   * detail view still renders without publishing wired up.
   */
  onSetVisibility?: (recipe: Recipe, tier: VisibilityTier) => void
  /** Open the ATProto publishing settings (also used when going public signed-out). */
  onOpenPublishSettings?: () => void
  /**
   * How many friends hold a live encrypted copy of this recipe
   * (L-NEW-10): the vault's authorized-friend set for it. When
   * non-zero the detail view says so persistently — the tier badge
   * alone never showed that the friends channel is still open.
   */
  friendsShareCount?: number
  /**
   * The P2P room this recipe is shared in (Wave 7, U-H3), if it has
   * an active share. The detail view polls the live peer count, so a
   * user sharing a recipe can tell whether anyone is connected.
   * Absent = not shared by code; no indicator is shown.
   */
  sharedRoom?: string
  /** Cook mode entered/left (U-M2): App suppresses non-critical
   * banners while cooking so they don't bury the recipe. */
  onCookingChange?: (cooking: boolean) => void
}

function formatMinutes(min?: number): string {
  return min === undefined ? '—' : `${min} min`
}

export function RecipeDetail({
  recipe,
  onEdit,
  onDelete,
  onShare,
  onShareFriends,
  onBack,
  onSetVisibility,
  onOpenPublishSettings,
  friendsShareCount = 0,
  sharedRoom,
  onCookingChange,
}: Props) {
  const tier: VisibilityTier = recipe.visibility ?? 'private'
  // U-H3: live peer count for the P2P share, same 2 s poll as the
  // ShareModal. 0 with a room means the share is live but nobody has
  // joined yet — "waiting", not "broken".
  const [peers, setPeers] = useState(0)
  // F1: a peer connection that could not be constructed is an error
  // state, not an endless "waiting" state.
  const [peerError, setPeerError] = useState<string | null>(null)
  useEffect(() => {
    if (!sharedRoom) return
    const update = () => {
      setPeers(peerCount(sharedRoom))
      setPeerError(sharePeerError(sharedRoom))
    }
    update()
    const t = setInterval(update, 2000)
    return () => clearInterval(t)
  }, [sharedRoom])
  const [cooking, setCooking] = useState(false)
  useEffect(() => {
    onCookingChange?.(cooking)
    return () => onCookingChange?.(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cooking])
  // Wave 7 (H11 / U-H4): cook mode replaces the detail view while
  // cooking - same recipe, step by step, tap to advance.
  if (cooking) {
    return (
      <div className="view" data-testid="recipe-detail">
        <CookMode recipe={recipe} onClose={() => setCooking(false)} />
      </div>
    )
  }
  return (
    <div className="view" data-testid="recipe-detail">
      <header className="app-header">
        <button className="ghost" data-testid="back-to-list" onClick={onBack}>
          ‹ Recipes
        </button>
        <div className="header-actions">
          <button data-testid="edit-recipe" onClick={onEdit}>
            Edit
          </button>
          <button className="danger" data-testid="delete-recipe" onClick={onDelete}>
            Delete
          </button>
          <button data-testid="share-recipe" onClick={onShare}>
            Share by code
            <span className="btn-sub">A code anyone can use to get a copy</span>
          </button>
          <button data-testid="share-friends" onClick={onShareFriends}>
            Share with friends
            <span className="btn-sub">Encrypted, only for friends you choose</span>
          </button>
          <button className="primary" data-testid="cook-mode-open" onClick={() => setCooking(true)}>
            Cook
            <span className="btn-sub">Step by step, screen stays awake</span>
          </button>
        </div>
      </header>

      <h1 className="detail-title" data-testid="recipe-title">
        {recipe.title || 'Untitled'}
      </h1>

      {recipe.visibility === 'friends-only' && (
        <p className="badge" data-testid="visibility-badge">
          {friendsShareCount > 0
            ? 'Friends-only — encrypted for chosen friends'
            : 'Friends-only — no friends chosen yet, so nobody else can read it'}
        </p>
      )}
      {recipe.visibility === 'public' && (
        <p className="badge" data-testid="visibility-badge">
          Public — published for anyone to find
        </p>
      )}

      {friendsShareCount > 0 && (
        <p className="muted" data-testid="friends-shares-live">
          Also shared with {friendsShareCount}{' '}
          {friendsShareCount === 1 ? 'friend' : 'friends'} — they keep
          receiving encrypted updates. Stop sharing it with a friend to
          end that copy.
        </p>
      )}

      {sharedRoom &&
        (peerError ? (
          <p className="status error" data-testid="share-peer-error">
            Shared by code — {peerError}
          </p>
        ) : (
          <p className="muted" data-testid="share-sync-status">
            {peers === 0
              ? 'Shared by code — waiting for your friend to join…'
              : `Shared by code — ${peers} friend${peers === 1 ? '' : 's'} connected`}
          </p>
        ))}

      {onSetVisibility && (
        <div className="visibility-control" data-testid="visibility-control">
          <span className="visibility-label">Visibility:</span>
          <button
            data-testid="visibility-private"
            className={tier === 'private' ? 'primary' : undefined}
            aria-pressed={tier === 'private'}
            onClick={() => onSetVisibility(recipe, 'private')}
          >
            Private{tier === 'private' ? ' ✓' : ''}
          </button>
          <button
            data-testid="visibility-friends"
            className={tier === 'friends-only' ? 'primary' : undefined}
            aria-pressed={tier === 'friends-only'}
            onClick={() => onSetVisibility(recipe, 'friends-only')}
          >
            Friends only{tier === 'friends-only' ? ' ✓' : ''}
          </button>
          <button
            data-testid="visibility-public"
            className={tier === 'public' ? 'primary' : undefined}
            aria-pressed={tier === 'public'}
            onClick={() => onSetVisibility(recipe, 'public')}
          >
            Public{tier === 'public' ? ' ✓' : ''}
          </button>
          {onOpenPublishSettings && (
            <button
              className="ghost"
              data-testid="open-publish-settings"
              onClick={onOpenPublishSettings}
            >
              Publishing settings
            </button>
          )}
        </div>
      )}

      {sharedRoom && tier === 'private' && (
        <p className="muted" data-testid="share-visibility-note">
          The visibility tier is Private (not published, not shared with
          friends) — but this recipe is also shared by code, so anyone
          with the code can copy it and sync edits while sharing is on.
          Stop sharing to end that.
        </p>
      )}

      <div className="times">
        <span>
          Prep <strong>{formatMinutes(recipe.prepMinutes)}</strong>
        </span>
        <span>
          Cook <strong>{formatMinutes(recipe.cookMinutes)}</strong>
        </span>
      </div>

      {recipe.description && (
        <p className="detail-description" data-testid="recipe-description">
          {recipe.description}
        </p>
      )}
      {recipe.recipeYield && (
        <p className="muted" data-testid="recipe-yield">
          Yield: {recipe.recipeYield}
        </p>
      )}
      {recipe.author && (
        <p className="muted" data-testid="recipe-author">
          By {recipe.author}
        </p>
      )}
      {recipe.tags && recipe.tags.length > 0 && (
        <p data-testid="recipe-tags">
          {recipe.tags.map((t) => (
            <span key={t} className="badge">
              {t}
            </span>
          ))}
        </p>
      )}

      {recipe.photos.length > 0 && (
        <div className="photo-strip">
          {recipe.photos.map((src, i) => (
            <img key={i} src={src} alt={`Recipe photo ${i + 1}`} loading="lazy" />
          ))}
        </div>
      )}

      <section>
        <h2>Ingredients</h2>
        {recipe.ingredients.length === 0 ? (
          <p className="empty">No ingredients listed.</p>
        ) : (
          <ul className="ingredients">
            {recipe.ingredients.map((ing, i) => (
              <li key={i}>{ing}</li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2>Steps</h2>
        {recipe.steps.length === 0 ? (
          <p className="empty">No steps listed.</p>
        ) : (
          <ol className="steps">
            {recipe.steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        )}
      </section>
    </div>
  )
}
