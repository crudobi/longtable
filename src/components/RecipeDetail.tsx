import type { Recipe, VisibilityTier } from '../types'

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
}: Props) {
  const tier: VisibilityTier = recipe.visibility ?? 'private'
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
            Share
          </button>
          <button data-testid="share-friends" onClick={onShareFriends}>
            Share with friends
          </button>
        </div>
      </header>

      <h1 className="detail-title" data-testid="recipe-title">
        {recipe.title || 'Untitled'}
      </h1>

      {recipe.visibility === 'friends-only' && (
        <p className="badge" data-testid="visibility-badge">
          Friends-only — encrypted for chosen friends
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

      <div className="times">
        <span>
          Prep <strong>{formatMinutes(recipe.prepMinutes)}</strong>
        </span>
        <span>
          Cook <strong>{formatMinutes(recipe.cookMinutes)}</strong>
        </span>
      </div>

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
