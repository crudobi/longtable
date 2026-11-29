// @vitest-environment jsdom
/**
 * Wave 5 provenance cluster, UI half (sec L-NEW-10): the detail view
 * shows a persistent friends-shares-live line when the vault's
 * authorized-friend set for the recipe is non-empty.
 *
 * Split from wave5-provenance.test.ts on purpose: the shelf-crypto
 * tests there run under node because libsodium's typed-array checks
 * reject Uint8Arrays created in jsdom's realm, while this render
 * test needs jsdom. Renders with React 19 `act` + `createRoot` (no
 * testing-library in this repo), as in wave5a-friends.test.ts.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RecipeDetail } from '../components/RecipeDetail'
import type { Recipe } from '../types'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

describe('sec L-NEW-10 persistent friends-shares-live line', () => {
  let container: HTMLDivElement
  let root: Root

  const RECIPE: Recipe = {
    title: 'Public Soup',
    ingredients: ['1 onion'],
    steps: ['Chop.'],
    photos: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    visibility: 'public',
  }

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

  async function renderDetail(friendsShareCount?: number) {
    await act(async () => {
      root.render(
        createElement(RecipeDetail, {
          recipe: RECIPE,
          onEdit: () => {},
          onDelete: () => {},
          onShare: () => {},
          onShareFriends: () => {},
          onBack: () => {},
          friendsShareCount,
        }),
      )
    })
  }

  it('shows the persistent line with the friend count when shares are live', async () => {
    await renderDetail(2)
    const line = container.querySelector('[data-testid="friends-shares-live"]')
    expect(line).not.toBeNull()
    expect(line!.textContent).toMatch(/2 friends/)
    expect(line!.textContent).toMatch(/keep receiving encrypted updates/)
  })

  it('shows nothing when no friends hold a copy', async () => {
    await renderDetail(0)
    expect(container.querySelector('[data-testid="friends-shares-live"]')).toBeNull()
    await renderDetail(undefined)
    expect(container.querySelector('[data-testid="friends-shares-live"]')).toBeNull()
  })
})
