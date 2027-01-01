// @vitest-environment jsdom
/**
 * Wave 7, batch B (U-H1, U-H2, U-H3, U-L2, U-L5, U-M6):
 * first-backup nudge + last-backup record, list visibility/share
 * chips, detail-view sync indication, Discover qualification, and
 * the Share-by-code / Share-with-friends disambiguation.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  backupNudgeKind,
  dismissNudge,
  loadLastBackup,
  recordBackup,
  type LastBackupRecord,
} from '../backup/lastBackup'
import { memoryStore } from '../store/recipes'
import { RecipeList } from '../components/RecipeList'
import { RecipeDetail } from '../components/RecipeDetail'
import type { Recipe, RecipeSummary } from '../types'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

describe('last-backup record + nudge state (U-H1, U-L5)', () => {
  it('records and reloads a backup; a corrupt record reads as absent', () => {
    const kv = memoryStore()
    expect(loadLastBackup(kv)).toBeNull()
    const rec = recordBackup(3, '2026-11-28T10:00:00.000Z', kv)
    expect(rec).toEqual({ at: '2026-11-28T10:00:00.000Z', recipeCount: 3 })
    expect(loadLastBackup(kv)).toEqual(rec)
    kv.setItem('longtable:last-backup:v1', '{not json')
    expect(loadLastBackup(kv)).toBeNull()
  })

  it('nudge fires after the first recipe, again after ~10, and on new recipes after a backup', () => {
    const kv = memoryStore()
    expect(backupNudgeKind(0, null, {})).toBeNull()
    expect(backupNudgeKind(1, null, {})).toBe('first')
    expect(backupNudgeKind(9, null, {})).toBe('first')
    expect(backupNudgeKind(10, null, {})).toBe('ten')
    expect(backupNudgeKind(25, null, {})).toBe('ten')
    const last: LastBackupRecord = { at: '2026-11-28T10:00:00.000Z', recipeCount: 10 }
    expect(backupNudgeKind(10, last, {})).toBeNull()
    expect(backupNudgeKind(12, last, {})).toBe('changed')
    // Dismissing 'changed' is keyed to that backup: a fresh backup re-arms it.
    const dismissed = dismissNudge('changed', last.at, kv)
    expect(backupNudgeKind(12, last, dismissed)).toBeNull()
    expect(
      backupNudgeKind(13, { at: '2026-11-29T10:00:00.000Z', recipeCount: 12 }, dismissed),
    ).toBe('changed')
    // Dismissing 'first'/'ten' sticks while there is still no backup.
    const d2 = dismissNudge('first', null, kv)
    expect(backupNudgeKind(1, null, d2)).toBeNull()
    const d3 = dismissNudge('ten', null, kv)
    expect(backupNudgeKind(10, null, d3)).toBeNull()
  })
})

describe('list chips + empty state (U-H2, U-L2, U-H1)', () => {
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

  const SUMMARIES: RecipeSummary[] = [
    { id: 'a', title: 'Private Soup', url: 'yjs:a', updatedAt: '2026-11-28T00:00:00.000Z' },
    {
      id: 'b',
      title: 'Friends Stew',
      url: 'yjs:b',
      updatedAt: '2026-11-28T00:00:00.000Z',
      visibility: 'friends-only',
    },
    {
      id: 'c',
      title: 'Public Salad',
      url: 'yjs:c',
      updatedAt: '2026-11-28T00:00:00.000Z',
      visibility: 'public',
    },
  ]

  it('every card carries its visibility chip, and a shared recipe carries a Shared chip', async () => {
    await act(async () => {
      root.render(
        createElement(RecipeList, {
          recipes: SUMMARIES,
          onOpen: () => {},
          onNew: () => {},
          onJoin: () => {},
          onFriends: () => {},
          sharedRecipeIds: new Set(['c']),
        }),
      )
    })
    const chips = [...container.querySelectorAll('[data-testid="recipe-visibility-chip"]')].map(
      (el) => el.textContent,
    )
    expect(chips).toEqual([
      'Private',
      'Friends-only',
      'Public — published for anyone to find',
    ])
    const shared = container.querySelectorAll('[data-testid="recipe-shared-chip"]')
    expect(shared.length).toBe(1)
    expect(shared[0]?.textContent).toBe('Shared by code — waiting for a friend to join')
  })

  it('empty state qualifies Discover and nudges the first backup', async () => {
    let backupOpened = false
    await act(async () => {
      root.render(
        createElement(RecipeList, {
          recipes: [],
          onOpen: () => {},
          onNew: () => {},
          onJoin: () => {},
          onFriends: () => {},
          onBackup: () => {
            backupOpened = true
          },
        }),
      )
    })
    const empty = container.querySelector('[data-testid="cookbook-empty"]')
    expect(empty?.textContent).toContain('Discover finds public recipes once you')
    expect(empty?.textContent).toContain('Back up now')
    expect(empty?.textContent).not.toContain('phone is lost')
    await act(async () => {
      ;(container.querySelector('[data-testid="empty-backup-now"]') as HTMLButtonElement).click()
    })
    expect(backupOpened).toBe(true)
  })
})

describe('detail sync indication + share labels (U-H3, U-M6)', () => {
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

  const RECIPE: Recipe = {
    title: 'Soup',
    ingredients: ['1 onion'],
    steps: ['Chop.'],
    photos: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }

  async function renderDetail(sharedRoom?: string) {
    await act(async () => {
      root.render(
        createElement(RecipeDetail, {
          recipe: RECIPE,
          onEdit: () => {},
          onDelete: () => {},
          onShare: () => {},
          onShareFriends: () => {},
          onBack: () => {},
          sharedRoom,
        }),
      )
    })
  }

  it('no indicator for an unshared recipe; a waiting line for a shared one with no peers yet', async () => {
    await renderDetail()
    expect(container.querySelector('[data-testid="share-sync-status"]')).toBeNull()
    await renderDetail('longtable-share-test-room')
    const status = container.querySelector('[data-testid="share-sync-status"]')
    expect(status?.textContent).toContain('Shared by code — waiting for your friend to join')
  })

  it('share buttons say what each one does', async () => {
    await renderDetail()
    const share = container.querySelector('[data-testid="share-recipe"]')
    expect(share?.textContent).toContain('Share by code')
    expect(share?.textContent).toContain('A code anyone can use to get a copy')
    const friends = container.querySelector('[data-testid="share-friends"]')
    expect(friends?.textContent).toContain('Share with friends')
    expect(friends?.textContent).toContain('Encrypted, only for friends you choose')
  })
})
