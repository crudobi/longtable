import { useCallback, useEffect, useRef, useState } from 'react'
import type { Recipe } from '../types'

/**
 * Cook mode (Wave 7, H11 / U-H4): a step-by-step, large-type view for
 * cooking from a recipe — the detail view is a static list and does
 * not help you cook. Tap-to-advance (Next, or tap the step itself),
 * ingredient and step check-off, and a screen wake lock while you
 * cook. Deliberately NOT included (reviewer's fix line only): a
 * timer and serving scaling.
 */
export function CookMode({ recipe, onClose }: { recipe: Recipe; onClose: () => void }) {
  const steps = recipe.steps
  const [index, setIndex] = useState(0)
  const [doneSteps, setDoneSteps] = useState<ReadonlySet<number>>(new Set())
  const [doneIngredients, setDoneIngredients] = useState<ReadonlySet<number>>(new Set())
  const [awake, setAwake] = useState(false)
  const sentinelRef = useRef<WakeLockSentinelLike | null>(null)

  const acquire = useCallback(async () => {
    if (sentinelRef.current) return
    const sentinel = await requestWakeLock()
    if (!sentinel) return
    sentinelRef.current = sentinel
    setAwake(true)
    sentinel.addEventListener?.('release', () => {
      sentinelRef.current = null
      setAwake(false)
    })
  }, [])

  // Keep the screen awake while cooking; re-request when the tab
  // becomes visible again (the OS releases the lock on hide).
  useEffect(() => {
    void acquire()
    const onVisible = () => {
      if (document.visibilityState === 'visible') void acquire()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      const sentinel = sentinelRef.current
      sentinelRef.current = null
      setAwake(false)
      void sentinel?.release().catch(() => {})
    }
  }, [acquire])

  const next = useCallback(() => {
    setDoneSteps((prev) => new Set(prev).add(index))
    if (index >= steps.length - 1) {
      onClose()
      return
    }
    setIndex(index + 1)
  }, [index, steps.length, onClose])

  const prev = useCallback(() => {
    if (index > 0) setIndex(index - 1)
  }, [index])

  // Escape leaves cook mode; arrow keys step through the recipe.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowRight') next()
      else if (e.key === 'ArrowLeft') prev()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, next, prev])

  const toggleIngredient = (i: number) => {
    setDoneIngredients((prev) => {
      const nextSet = new Set(prev)
      if (nextSet.has(i)) nextSet.delete(i)
      else nextSet.add(i)
      return nextSet
    })
  }

  return (
    <div className="cook-mode" data-testid="cook-mode">
      <div className="cook-header">
        <div>
          <h2>{recipe.title}</h2>
          <p className="muted">
            {awake
              ? 'Screen stays awake while you cook'
              : 'Keep-awake is not available in this browser — the screen may sleep'}
          </p>
        </div>
        <button className="ghost" data-testid="cook-done" onClick={onClose}>
          Done cooking
        </button>
      </div>

      {recipe.description && <p className="cook-description">{recipe.description}</p>}

      <h3>Ingredients</h3>
      <ul className="cook-ingredients">
        {recipe.ingredients.map((ing, i) => (
          <li key={i}>
            <button
              type="button"
              className={doneIngredients.has(i) ? 'cook-checked' : ''}
              data-testid={`cook-ingredient-${i}`}
              aria-pressed={doneIngredients.has(i)}
              onClick={() => toggleIngredient(i)}
            >
              {doneIngredients.has(i) ? '✓ ' : '○ '}
              {ing}
            </button>
          </li>
        ))}
      </ul>

      {steps.length === 0 ? (
        <p className="muted">No steps yet — add some in the editor.</p>
      ) : (
        <>
          <div
            className="cook-step"
            data-testid="cook-step"
            onClick={next}
            role="button"
            tabIndex={0}
            aria-label={`Step ${index + 1} of ${steps.length}: ${steps[index]}. Activate to go to the next step.`}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                next()
              }
            }}
          >
            <p className="muted">
              Step {index + 1} of {steps.length}
            </p>
            <p className="cook-step-text">{steps[index]}</p>
            <p className="muted">Tap the step to go on →</p>
          </div>
          <div className="modal-actions">
            <button type="button" data-testid="cook-prev" disabled={index === 0} onClick={prev}>
              ← Previous
            </button>
            <button type="button" className="primary" data-testid="cook-next" onClick={next}>
              {index === steps.length - 1 ? 'Finish' : 'Next step'}
            </button>
          </div>
          <ol className="cook-steps">
            {steps.map((s, i) => (
              <li key={i}>
                <button
                  type="button"
                  className={doneSteps.has(i) ? 'cook-checked' : ''}
                  data-testid={`cook-jump-${i}`}
                  aria-current={i === index ? 'step' : undefined}
                  onClick={() => setIndex(i)}
                >
                  {doneSteps.has(i) ? '✓ ' : `${i + 1}. `}
                  {s}
                </button>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  )
}

type WakeLockSentinelLike = {
  release: () => Promise<void>
  addEventListener?: (type: 'release', cb: () => void) => void
}

async function requestWakeLock(): Promise<WakeLockSentinelLike | null> {
  const nav = navigator as Navigator & {
    wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> }
  }
  if (!nav.wakeLock) return null
  try {
    return await nav.wakeLock.request('screen')
  } catch {
    return null
  }
}
