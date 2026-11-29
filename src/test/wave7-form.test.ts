// @vitest-environment jsdom
/**
 * Wave 7, batch C (U-M2 store half, U-M7, U-M8, U-M4):
 * - the index carries search text (ingredients + steps) at create and
 *   update, and the startup reconcile backfills pre-fix entries;
 * - the form reorders rows, edits the optional descriptive fields,
 *   clamps over-long minutes with an inline hint, and asks before
 *   discarding a dirty form.
 */
import 'fake-indexeddb/auto'
import * as Y from 'yjs'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRepo, getOrCreateDoc, INDEX_GUID } from '../store/repo'
import {
  buildSearchText,
  createRecipe,
  getOrCreateIndex,
  listRecipes,
  memoryStore,
  reconcileIndexOrphans,
  updateRecipe,
  type KeyValueStore,
} from '../store/recipes'
import type { RecipeInput } from '../types'
import { MAX_RECIPE_MINUTES } from '../types'
import { parseMinutesDetail, RecipeForm } from '../components/RecipeForm'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let dbCounter = 0
let kv: KeyValueStore

function mkLocalStorage(): Storage {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => (m.has(k) ? (m.get(k) as string) : null),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    length: 0,
  } as Storage
}

const makeRepo = () => {
  dbCounter += 1
  return createRepo(`longtable-wave7c-test-${dbCounter}`)
}

beforeEach(() => {
  kv = memoryStore()
  ;(globalThis as { localStorage?: Storage }).localStorage = mkLocalStorage()
})

afterEach(() => {
  delete (globalThis as { localStorage?: Storage }).localStorage
})

describe('index search text (U-M2)', () => {
  it('create stamps it, list returns it, update refreshes it after a reword', async () => {
    const repo = makeRepo()
    const index = await getOrCreateIndex(repo, kv)
    const input: RecipeInput = {
      title: 'Soup',
      ingredients: ['2 cups chickpeas'],
      steps: ['Simmer gently.'],
      photos: [],
    }
    const summary = await createRecipe(repo, index, input)
    expect(summary.searchText).toContain('chickpeas')
    expect(summary.searchText).toContain('Simmer gently.')
    const listed = await listRecipes(index)
    expect(listed[0]?.searchText).toBe(summary.searchText)
    await updateRecipe(repo, index, summary.id, { steps: ['Boil hard.'] })
    const relisted = await listRecipes(index)
    expect(relisted[0]?.searchText).toContain('Boil hard.')
    expect(relisted[0]?.searchText).not.toContain('Simmer gently.')
  })

  it('reconcile backfills search text on a pre-fix entry', async () => {
    const repo = makeRepo()
    const index = await getOrCreateIndex(repo, kv)
    const summary = await createRecipe(repo, index, {
      title: 'Soup',
      ingredients: ['2 cups chickpeas'],
      steps: ['Simmer gently.'],
      photos: [],
    })
    // Simulate a pre-fix entry: strip the field from the live map.
    const indexDoc = await getOrCreateDoc(repo, INDEX_GUID)
    indexDoc.transact(() => {
      const entry = indexDoc.getMap('recipes').get(summary.id)
      if (entry instanceof Y.Map) entry.delete('searchText')
    })
    const before = await listRecipes(index)
    expect(before[0]?.searchText).toBeUndefined()
    await reconcileIndexOrphans(repo)
    const after = await listRecipes(index)
    expect(after[0]?.searchText).toBe(buildSearchText({
      title: 'Soup',
      ingredients: ['2 cups chickpeas'],
      steps: ['Simmer gently.'],
    }))
  })

  it('buildSearchText caps at SEARCH_TEXT_MAX_CHARS with the title first', async () => {
    const { SEARCH_TEXT_MAX_CHARS } = await import('../store/recipes')
    const text = buildSearchText({
      title: 'Soup',
      ingredients: ['x'.repeat(20000)],
      steps: [],
    })
    expect(text.length).toBe(SEARCH_TEXT_MAX_CHARS)
    expect(text.startsWith('Soup')).toBe(true)
  })
})

describe('parseMinutesDetail clamp flag (U-M8)', () => {
  it('reports clamped only when the value was over the cap', () => {
    expect(parseMinutesDetail(String(MAX_RECIPE_MINUTES + 1))).toEqual({
      value: MAX_RECIPE_MINUTES,
      clamped: true,
    })
    expect(parseMinutesDetail('1500')).toEqual({ value: 1500, clamped: false })
    expect(parseMinutesDetail('')).toEqual({ value: undefined, clamped: false })
  })
})

describe('RecipeForm reorder + optional fields + dirty cancel (U-M7, U-M4)', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  function setInput(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(
      el instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype,
      'value',
    )!.set!
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function ingredientTexts(): string[] {
    // Ingredients render in a <ul>, steps in an <ol> — both carry
    // .edit-list, so scope to the <ul>.
    return [...container.querySelectorAll('ul.edit-list li > span:first-child')].map(
      (el) => el.textContent ?? '',
    )
  }

  it('move-down reorders ingredients, and the optional fields ride through on save', async () => {
    // Holder object, not a `let`: TS narrows a captured `let` to its
    // initial null across the awaited renders and types the reads
    // as `never`.
    const savedHolder: { current: RecipeInput | null } = { current: null }
    await act(async () => {
      root.render(
        createElement(RecipeForm, {
          initial: {
            title: 'Soup',
            ingredients: ['a', 'b', 'c'],
            steps: ['Stir.'],
            photos: [],
          },
          heading: 'Edit recipe',
          onSave: (input: RecipeInput) => {
            savedHolder.current = input
          },
          onCancel: () => {},
        }),
      )
    })
    expect(ingredientTexts()).toEqual(['a', 'b', 'c'])
    await act(async () => {
      ;(
        container.querySelector('[aria-label="Move ingredient 1 down"]') as HTMLButtonElement
      ).click()
    })
    expect(ingredientTexts()).toEqual(['b', 'a', 'c'])
    await act(async () => {
      setInput(
        container.querySelector('[data-testid="field-description"]') as HTMLTextAreaElement,
        'A winter warmer.',
      )
      setInput(
        container.querySelector('[data-testid="field-yield"]') as HTMLInputElement,
        '4 servings',
      )
      setInput(
        container.querySelector('[data-testid="field-tags"]') as HTMLInputElement,
        'soup, winter',
      )
      setInput(
        container.querySelector('[data-testid="field-author"]') as HTMLInputElement,
        'Grandma',
      )
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="save-recipe"]') as HTMLButtonElement).click()
    })
    expect(savedHolder.current?.ingredients).toEqual(['b', 'a', 'c'])
    expect(savedHolder.current?.description).toBe('A winter warmer.')
    expect(savedHolder.current?.recipeYield).toBe('4 servings')
    expect(savedHolder.current?.tags).toEqual(['soup', 'winter'])
    expect(savedHolder.current?.author).toBe('Grandma')
  })

  it('an over-long prep time shows the clamp hint and saves at the cap', async () => {
    const savedHolder: { current: RecipeInput | null } = { current: null }
    await act(async () => {
      root.render(
        createElement(RecipeForm, {
          initial: { title: 'Soup', ingredients: [], steps: [], photos: [] },
          heading: 'New recipe',
          onSave: (input: RecipeInput) => {
            savedHolder.current = input
          },
          onCancel: () => {},
        }),
      )
    })
    await act(async () => {
      setInput(
        container.querySelector('[data-testid="field-prep"]') as HTMLInputElement,
        '15000',
      )
    })
    expect(container.querySelector('[data-testid="minutes-clamped-hint"]')?.textContent).toContain(
      'Over 7 days — saved as 7 days',
    )
    await act(async () => {
      ;(container.querySelector('[data-testid="save-recipe"]') as HTMLButtonElement).click()
    })
    expect(savedHolder.current?.prepMinutes).toBe(MAX_RECIPE_MINUTES)
  })

  it('Cancel on a clean form leaves at once; on a dirty form it asks first', async () => {
    const onCancel = vi.fn()
    await act(async () => {
      root.render(
        createElement(RecipeForm, {
          initial: { title: 'Soup', ingredients: [], steps: [], photos: [] },
          heading: 'Edit recipe',
          onSave: () => {},
          onCancel,
        }),
      )
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="cancel-recipe"]') as HTMLButtonElement).click()
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
    // Dirty it: type a new title.
    await act(async () => {
      setInput(
        container.querySelector('[data-testid="field-title"]') as HTMLInputElement,
        'Soup 2',
      )
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="cancel-recipe"]') as HTMLButtonElement).click()
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull()
    await act(async () => {
      ;(container.querySelector('[data-testid="confirm-cancel"]') as HTMLButtonElement).click()
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
    await act(async () => {
      ;(container.querySelector('[data-testid="cancel-recipe"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="confirm-ok"]') as HTMLButtonElement).click()
    })
    expect(onCancel).toHaveBeenCalledTimes(2)
  })
})
