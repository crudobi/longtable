// @vitest-environment jsdom
/**
 * Wave 7, Batch E — cook mode (H11 / U-H4): step-by-step, tap to
 * advance, ingredient/step check-off, wake lock while cooking.
 * Renders with React 19 act + createRoot (no testing-library).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CookMode } from '../components/CookMode'
import type { Recipe } from '../types'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const RECIPE = {
  title: 'Test Soup',
  ingredients: ['2 carrots', '1 onion', '1L stock'],
  steps: ['Chop the carrots.', 'Fry the onion.', 'Simmer everything.'],
  photos: [],
} as unknown as Recipe

let container: HTMLDivElement
let root: Root
let onClose: ReturnType<typeof vi.fn>

function query(testid: string): Element | null {
  return container.querySelector(`[data-testid="${testid}"]`)
}

function click(testid: string) {
  const el = query(testid)
  expect(el).not.toBeNull()
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function renderCook(recipe: Recipe = RECIPE) {
  act(() => {
    root.render(createElement(CookMode, { recipe, onClose }))
  })
}

beforeEach(async () => {
  onClose = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  // A wake-lock stub installed by a test must not leak into the next.
  const nav = navigator as Navigator & { wakeLock?: unknown }
  if ('wakeLock' in navigator) {
    delete (nav as unknown as Record<string, unknown>).wakeLock
  }
})

describe('CookMode (H11)', () => {
  it('shows step 1 of N with the ingredients unchecked', async () => {
    renderCook()
    await flush()
    expect(query('cook-mode')).not.toBeNull()
    expect(query('cook-step')?.textContent).toContain('Step 1 of 3')
    expect(query('cook-step')?.textContent).toContain('Chop the carrots.')
    expect(query('cook-ingredient-0')?.getAttribute('aria-pressed')).toBe('false')
    expect(query('cook-prev')?.hasAttribute('disabled')).toBe(true)
  })

  it('Next advances and marks the step done; tapping a step jumps to it', async () => {
    renderCook()
    await flush()
    click('cook-next')
    expect(query('cook-step')?.textContent).toContain('Step 2 of 3')
    expect(query('cook-jump-0')?.textContent).toMatch(/^✓/)
    click('cook-jump-2')
    expect(query('cook-step')?.textContent).toContain('Step 3 of 3')
    expect(query('cook-next')?.textContent).toBe('Finish')
  })

  it('tapping the step itself advances; Finish on the last step exits', async () => {
    renderCook()
    await flush()
    click('cook-step')
    expect(query('cook-step')?.textContent).toContain('Step 2 of 3')
    click('cook-jump-2')
    click('cook-next')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('ingredient check-off toggles, and Escape exits', async () => {
    renderCook()
    await flush()
    click('cook-ingredient-1')
    expect(query('cook-ingredient-1')?.getAttribute('aria-pressed')).toBe('true')
    click('cook-ingredient-1')
    expect(query('cook-ingredient-1')?.getAttribute('aria-pressed')).toBe('false')
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('says keep-awake is unavailable when the browser has no wake lock', async () => {
    renderCook()
    await flush()
    expect(container.textContent).toContain('Keep-awake is not available')
  })

  it('requests a wake lock when the browser offers one', async () => {
    const release = vi.fn(async () => {})
    const request = vi.fn(async () => ({
      release,
      addEventListener: vi.fn(),
    }))
    Object.defineProperty(navigator, 'wakeLock', {
      value: { request },
      configurable: true,
    })
    renderCook()
    await flush()
    expect(request).toHaveBeenCalledWith('screen')
    expect(container.textContent).toContain('Screen stays awake while you cook')
  })

  it('renders a recipe with no steps without crashing', async () => {
    renderCook({ ...RECIPE, steps: [] })
    await flush()
    expect(query('cook-mode')).not.toBeNull()
    expect(container.textContent).toContain('No steps yet')
    expect(query('cook-next')).toBeNull()
  })
})
