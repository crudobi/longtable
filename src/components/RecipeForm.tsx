import { useState } from 'react'
import { filesToDataUrlsDetailed } from '../importers/photoImport'
import type { UrlImportResult } from '../importers/urlImport'
import { UrlImportDialog } from './UrlImportDialog'
import { ConfirmDialog } from './modalShell'
import { friendlyError } from '../friendlyError'
import type { RecipeInput } from '../types'
import { MAX_RECIPE_MINUTES } from '../types'

interface Props {
  initial: RecipeInput
  heading: string
  /**
   * Offer "Import from a web page…" (U-L3). Only for a NEW recipe:
   * in the edit form it implied replacing the recipe being edited.
   */
  showUrlImport?: boolean
  /** May be async; a rejection is shown in the form and nothing navigates. */
  onSave: (input: RecipeInput) => Promise<void> | void
  onCancel: () => void
}

export interface ParsedMinutes {
  value: number | undefined
  /** True when the typed value was over the cap and clamped to it. */
  clamped: boolean
}

/**
 * Parse a minutes field (Wave 7, U-M8): whole minutes only (H-N3),
 * and values over MAX_RECIPE_MINUTES (7 days) are CLAMPED to the cap
 * with `clamped: true`, so the form can say so — the old code dropped
 * them silently, and a user typing 1500 minutes got nothing with no
 * explanation. Negative / non-numeric / empty still parse to
 * undefined (no time), as before.
 */
export function parseMinutesDetail(raw: string): ParsedMinutes {
  const n = Number(raw)
  if (raw.trim() === '' || !Number.isFinite(n) || n < 0) {
    return { value: undefined, clamped: false }
  }
  const rounded = Math.round(n)
  if (rounded > MAX_RECIPE_MINUTES) {
    return { value: MAX_RECIPE_MINUTES, clamped: true }
  }
  return { value: rounded, clamped: false }
}

export function parseMinutes(raw: string): number | undefined {
  return parseMinutesDetail(raw).value
}

/**
 * U-M4: a completely empty recipe (no title, no ingredients, no
 * steps — and no photos/description either) must not save silently
 * as junk "Untitled". Anything with real content saves as before,
 * including a title-only or ingredients-only recipe.
 */
export function isCompletelyEmptyRecipe(input: {
  title: string
  ingredients: string[]
  steps: string[]
  photos?: string[]
  description?: string
}): boolean {
  return (
    input.title.trim() === '' &&
    input.ingredients.every((s) => s.trim() === '') &&
    input.steps.every((s) => s.trim() === '') &&
    (input.photos ?? []).length === 0 &&
    (input.description ?? '').trim() === ''
  )
}

export function RecipeForm({ initial, heading, showUrlImport = true, onSave, onCancel }: Props) {
  const [title, setTitle] = useState(initial.title)
  const [ingredients, setIngredients] = useState<string[]>(initial.ingredients)
  const [steps, setSteps] = useState<string[]>(initial.steps)
  const [photos, setPhotos] = useState<string[]>(initial.photos)
  const [prep, setPrep] = useState(initial.prepMinutes?.toString() ?? '')
  const [cook, setCook] = useState(initial.cookMinutes?.toString() ?? '')
  const [ingredientDraft, setIngredientDraft] = useState('')
  const [stepDraft, setStepDraft] = useState('')
  const [photoBusy, setPhotoBusy] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importWarnings, setImportWarnings] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // Wave 7 (U-M7): the optional descriptive fields the store already
  // keeps (importers record them) but the form never edited. Tags ride
  // as one comma-separated line and are split on save.
  const [description, setDescription] = useState(initial.description ?? '')
  const [recipeYield, setRecipeYield] = useState(initial.recipeYield ?? '')
  const [tagsText, setTagsText] = useState((initial.tags ?? []).join(', '))
  const [author, setAuthor] = useState(initial.author ?? '')
  // Wave 7 (U-M4): Cancel asks before discarding a dirty form.
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false)

  const initialSnapshot = JSON.stringify({
    title: initial.title,
    ingredients: initial.ingredients,
    steps: initial.steps,
    photos: initial.photos,
    prep: initial.prepMinutes?.toString() ?? '',
    cook: initial.cookMinutes?.toString() ?? '',
    description: initial.description ?? '',
    recipeYield: initial.recipeYield ?? '',
    tagsText: (initial.tags ?? []).join(', '),
    author: initial.author ?? '',
  })
  const isDirty =
    JSON.stringify({
      title,
      ingredients,
      steps,
      photos,
      prep,
      cook,
      description,
      recipeYield,
      tagsText,
      author,
    }) !== initialSnapshot

  const moveItem = (
    list: string[],
    setList: (xs: string[]) => void,
    i: number,
    dir: -1 | 1,
  ) => {
    const j = i + dir
    if (j < 0 || j >= list.length) return
    const next = [...list]
    const tmp = next[i]!
    next[i] = next[j]!
    next[j] = tmp
    setList(next)
  }

  const addIngredient = () => {
    const v = ingredientDraft.trim()
    if (v) setIngredients((xs) => [...xs, v])
    setIngredientDraft('')
  }

  const addStep = () => {
    const v = stepDraft.trim()
    if (v) setSteps((xs) => [...xs, v])
    setStepDraft('')
  }

  const attachPhotos = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setPhotoBusy(true)
    setSaveError(null)
    try {
      const { urls, failed, tooLarge } = await filesToDataUrlsDetailed(files)
      if (urls.length > 0) setPhotos((xs) => [...xs, ...urls])
      const problems: string[] = []
      if (failed.length > 0) {
        problems.push(
          failed.length === 1
            ? `Couldn't attach “${failed[0]}” — the file couldn't be read as an image. Nothing was attached for it.`
            : `Couldn't attach ${failed.length} photos (${failed.join(', ')}) — those files couldn't be read as images. The rest were attached.`,
        )
      }
      if (tooLarge.length > 0) {
        problems.push(
          tooLarge.length === 1
            ? `Couldn't attach “${tooLarge[0]}” — it is still over the 5 MB photo limit after downscaling. Try a smaller photo.`
            : `Couldn't attach ${tooLarge.length} photos (${tooLarge.join(', ')}) — they are still over the 5 MB photo limit after downscaling. The rest were attached.`,
        )
      }
      if (problems.length > 0) setSaveError(problems.join(' '))
    } catch (e) {
      // attachPhotos is fired from an event handler (void) — a
      // rejection here used to vanish as an unhandled rejection (M18).
      // Show it on the form instead.
      setSaveError(friendlyError(e))
    } finally {
      setPhotoBusy(false)
    }
  }

  const applyImport = (result: UrlImportResult) => {
    const partial = result.recipe
    if (partial.title) setTitle(partial.title)
    if (partial.ingredients && partial.ingredients.length > 0)
      setIngredients(partial.ingredients)
    if (partial.steps && partial.steps.length > 0) setSteps(partial.steps)
    if (partial.photos && partial.photos.length > 0) setPhotos((xs) => [...xs, ...partial.photos!])
    // H10: photos the page import had to leave out stay visible next to
    // the prefilled form until the recipe is saved, so the user knows
    // the photo is missing instead of wondering where it went.
    setImportWarnings(result.photoWarnings)
  }

  const save = async () => {
    // Guarded + disabled while in flight: a double-tap must not create
    // the recipe twice. A failure stays on the form, in plain words —
    // it used to vanish as an unhandled rejection.
    if (saving) return
    // U-M4: refuse a completely empty recipe instead of silently
    // creating "Untitled" junk. Typed-but-not-added ingredient/step
    // drafts count as content and are included, not dropped.
    const allIngredients = ingredientDraft.trim()
      ? [...ingredients, ingredientDraft.trim()]
      : ingredients
    const allSteps = stepDraft.trim() ? [...steps, stepDraft.trim()] : steps
    if (
      isCompletelyEmptyRecipe({
        title,
        ingredients: allIngredients,
        steps: allSteps,
        photos,
        description,
      })
    ) {
      setSaveError(
        'This recipe is empty — give it a name, or add an ingredient or a step, before saving.',
      )
      return
    }
    setSaving(true)
    setSaveError(null)
    try {
      const tags = tagsText
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
      await onSave({
        title: title.trim(),
        ingredients: allIngredients,
        steps: allSteps,
        photos,
        prepMinutes: parseMinutesDetail(prep).value,
        cookMinutes: parseMinutesDetail(cook).value,
        // The optional fields ride through as explicit keys (even
        // when undefined): an edit that clears one clears it in the
        // store, instead of leaving the old value behind.
        description: description.trim() || undefined,
        recipeYield: recipeYield.trim() || undefined,
        tags: tags.length > 0 ? tags : undefined,
        author: author.trim() || undefined,
      })
    } catch (e) {
      setSaveError(friendlyError(e))
    } finally {
      setSaving(false)
    }
  }

  // U-M8: show the clamp where the user typed it, while they type.
  const prepClamped = parseMinutesDetail(prep).clamped
  const cookClamped = parseMinutesDetail(cook).clamped

  return (
    <div className="view" data-testid="recipe-form">
      <header className="app-header">
        <button
          className="ghost"
          data-testid="cancel-recipe"
          onClick={() => {
            if (isDirty) setCancelConfirmOpen(true)
            else onCancel()
          }}
        >
          ‹ Cancel
        </button>
        <h1 className="header-title">{heading}</h1>
        <button
          className="primary"
          data-testid="save-recipe"
          disabled={saving}
          onClick={() => void save()}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </header>

      {cancelConfirmOpen && (
        <ConfirmDialog
          title="Discard this recipe?"
          message="Your unsaved changes will be lost."
          confirmLabel="Discard changes"
          danger
          onConfirm={() => {
            setCancelConfirmOpen(false)
            onCancel()
          }}
          onCancel={() => setCancelConfirmOpen(false)}
        />
      )}

      {saveError && (
        <p className="status error" data-testid="form-save-error">
          {saveError}
        </p>
      )}

      {showUrlImport && (
        <button className="import-link" data-testid="import-url" onClick={() => setImportOpen(true)}>
          Import from a web page…
        </button>
      )}
      {importOpen && (
        <UrlImportDialog onImport={applyImport} onClose={() => setImportOpen(false)} />
      )}
      {importWarnings.length > 0 && (
        <p className="status" data-testid="import-photo-warnings">
          {importWarnings.join(' ')}
        </p>
      )}

      <label className="field">
        <span>Name</span>
        <input
          data-testid="field-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="e.g. Sunday ragù"
        />
      </label>

      <div className="field-row">
        <label className="field">
          <span>Prep (min)</span>
          <input
            data-testid="field-prep"
            inputMode="numeric"
            value={prep}
            onChange={(e) => setPrep(e.target.value)}
            placeholder="—"
          />
        </label>
        <label className="field">
          <span>Cook (min)</span>
          <input
            data-testid="field-cook"
            inputMode="numeric"
            value={cook}
            onChange={(e) => setCook(e.target.value)}
            placeholder="—"
          />
        </label>
      </div>
      {(prepClamped || cookClamped) && (
        <p className="muted" data-testid="minutes-clamped-hint">
          Over 7 days — saved as 7 days (the longest the app stores).
        </p>
      )}

      <div className="field">
        <span>Ingredients</span>
        <ul className="edit-list">
          {ingredients.map((ing, i) => (
            <li key={i}>
              <span>{ing}</span>
              <span className="row-actions">
                <button
                  className="icon-btn"
                  aria-label={`Move ingredient ${i + 1} up`}
                  disabled={i === 0}
                  onClick={() => moveItem(ingredients, setIngredients, i, -1)}
                >
                  ↑
                </button>
                <button
                  className="icon-btn"
                  aria-label={`Move ingredient ${i + 1} down`}
                  disabled={i === ingredients.length - 1}
                  onClick={() => moveItem(ingredients, setIngredients, i, 1)}
                >
                  ↓
                </button>
                <button
                  className="icon-btn"
                  aria-label={`Remove ingredient ${i + 1}`}
                  onClick={() => setIngredients((xs) => xs.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </span>
            </li>
          ))}
        </ul>
        <div className="add-row">
          <input
            data-testid="field-ingredient"
            value={ingredientDraft}
            onChange={(e) => setIngredientDraft(e.target.value)}
            placeholder="Add an ingredient"
            onKeyDown={(e) => {
              if (e.key === 'Enter') addIngredient()
            }}
          />
          <button data-testid="add-ingredient" onClick={addIngredient}>
            Add
          </button>
        </div>
      </div>

      <div className="field">
        <span>Steps</span>
        <ol className="edit-list">
          {steps.map((step, i) => (
            <li key={i}>
              <span>{step}</span>
              <span className="row-actions">
                <button
                  className="icon-btn"
                  aria-label={`Move step ${i + 1} up`}
                  disabled={i === 0}
                  onClick={() => moveItem(steps, setSteps, i, -1)}
                >
                  ↑
                </button>
                <button
                  className="icon-btn"
                  aria-label={`Move step ${i + 1} down`}
                  disabled={i === steps.length - 1}
                  onClick={() => moveItem(steps, setSteps, i, 1)}
                >
                  ↓
                </button>
                <button
                  className="icon-btn"
                  aria-label={`Remove step ${i + 1}`}
                  onClick={() => setSteps((xs) => xs.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </span>
            </li>
          ))}
        </ol>
        <div className="add-row">
          <input
            data-testid="field-step"
            value={stepDraft}
            onChange={(e) => setStepDraft(e.target.value)}
            placeholder="Add a step"
            onKeyDown={(e) => {
              if (e.key === 'Enter') addStep()
            }}
          />
          <button data-testid="add-step" onClick={addStep}>
            Add
          </button>
        </div>
      </div>

      <div className="field">
        <span>About this recipe (optional)</span>
        <label className="field">
          <span>Description</span>
          <textarea
            data-testid="field-description"
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What is this dish?"
          />
        </label>
        <div className="field-row">
          <label className="field">
            <span>Yield / servings</span>
            <input
              data-testid="field-yield"
              value={recipeYield}
              onChange={(e) => setRecipeYield(e.target.value)}
              placeholder="e.g. 4 servings"
            />
          </label>
          <label className="field">
            <span>Author</span>
            <input
              data-testid="field-author"
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
              placeholder="e.g. Grandma"
            />
          </label>
        </div>
        <label className="field">
          <span>Tags (comma-separated)</span>
          <input
            data-testid="field-tags"
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="e.g. soup, winter, quick"
          />
        </label>
      </div>

      <div className="field">
        <span>Photos</span>
        {photos.length > 0 && (
          <div className="photo-grid">
            {photos.map((src, i) => (
              <div key={i} className="photo-thumb">
                <img src={src} alt={`Attached photo ${i + 1}`} />
                <button
                  className="icon-btn photo-remove"
                  aria-label={`Remove photo ${i + 1}`}
                  onClick={() => setPhotos((xs) => xs.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <label className="file-label">
          <input
            type="file"
            accept="image/*"
            multiple
            data-testid="field-photos"
            onChange={(e) => {
              void attachPhotos(e.target.files)
              e.target.value = ''
            }}
          />
          <span className="file-button">{photoBusy ? 'Reading…' : 'Attach photos'}</span>
        </label>
      </div>
    </div>
  )
}
