// @vitest-environment jsdom
/**
 * Wave 2 UI fixes (2026-12-31 review): platform copy (U-M1), honest
 * share labeling (U-M3 + zero-friends nit), empty-recipe refusal
 * (U-M4), Discover not-configured (U-M5), modal action-first
 * structure (U-M6), unified Close labels (U-L1), no URL import in
 * Edit (U-L3), v2 join placeholder (U-L4), local-date backup
 * filename (U-L6), and the user-configured-hub check behind U-M5 /
 * the PDS prefill.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { platformCopy } from '../platform'
import { sharedChipText, visibilityChipText } from '../components/RecipeList'
import { isCompletelyEmptyRecipe, RecipeForm } from '../components/RecipeForm'
import { localDateStamp } from '../backup/lastBackup'
import { backupFileName } from '../backup/backup'
import { exportFileName } from '../backup/export'
import { DEFAULT_HUB, getUserConfiguredHub } from '../hubs/hubs'
import { memoryStore } from '../store/recipes'
import { DiscoverPanel } from '../components/DiscoverPanel'
import { JoinModal } from '../components/JoinModal'
import { BackupPanel } from '../components/BackupPanel'
import type { RecipeInput, RecipeSummary } from '../types'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const summary = (visibility?: RecipeSummary['visibility']): RecipeSummary => ({
  id: 'x',
  title: 'Soup',
  url: 'yjs:x',
  updatedAt: '2026-12-31T00:00:00.000Z',
  ...(visibility ? { visibility } : {}),
})

describe('platform copy (U-M1)', () => {
  it('web copy names browser storage eviction, never Android/phone', () => {
    const web = platformCopy(false)
    expect(web.lossWarning).toContain('browser')
    expect(web.lossWarning).not.toContain('phone')
    expect(web.plainSecretsWarning).toContain('browser')
    expect(web.plainSecretsWarning).not.toContain('Android')
    expect(web.plainSecretsWarning).not.toContain('Keystore')
  })
  it('native copy keeps the Keystore / lost-phone wording', () => {
    const native = platformCopy(true)
    expect(native.lossWarning).toContain('phone is lost')
    expect(native.plainSecretsWarning).toContain('Android Keystore')
  })
})

describe('honest share labeling (U-M3, zero-friends nit)', () => {
  it('syncing is only claimed with a connected peer', () => {
    expect(sharedChipText(0)).toContain('waiting')
    expect(sharedChipText(0)).not.toContain('syncing')
    expect(sharedChipText(1)).toContain('syncing with 1 friend')
    expect(sharedChipText(2)).toContain('syncing with 2 friends')
  })
  it('private + shared-by-code does not read as plain Private', () => {
    expect(visibilityChipText(summary())).toBe('Private')
    expect(visibilityChipText(summary(), { sharedByCode: true })).toContain(
      'shared by code',
    )
  })
  it('friends-only with nobody chosen does not claim chosen friends', () => {
    expect(
      visibilityChipText(summary('friends-only'), { friendsShareCount: 0 }),
    ).toContain('no friends chosen yet')
    expect(
      visibilityChipText(summary('friends-only'), { friendsShareCount: 2 }),
    ).toContain('encrypted for chosen friends')
  })
})

describe('empty recipe refusal (U-M4)', () => {
  it('completely empty is empty; any real content is not', () => {
    expect(
      isCompletelyEmptyRecipe({ title: '  ', ingredients: [], steps: [] }),
    ).toBe(true)
    expect(
      isCompletelyEmptyRecipe({ title: 'Soup', ingredients: [], steps: [] }),
    ).toBe(false)
    expect(
      isCompletelyEmptyRecipe({ title: '', ingredients: ['egg'], steps: [] }),
    ).toBe(false)
    expect(
      isCompletelyEmptyRecipe({ title: '', ingredients: [], steps: ['Boil.'] }),
    ).toBe(false)
  })
})

describe('local-date filenames (U-L6)', () => {
  it('filename date is the local calendar date, not UTC', () => {
    // 2026-12-31 18:49 local — in UTC-ahead-of-local zones the UTC
    // date is already 2027-01-01; the stamp must stay local.
    const local = new Date(2026, 11, 31, 18, 49)
    expect(localDateStamp(local.toISOString())).toBe('2026-12-31')
    expect(backupFileName(local.toISOString())).toBe(
      'longtable-backup-2026-12-31.ltbackup',
    )
    expect(exportFileName(local.toISOString())).toBe(
      'longtable-export-2026-12-31.json',
    )
  })
})

describe('user-configured hub (U-M5)', () => {
  it('fresh install (seeded dev hub only) has no configured hub', () => {
    expect(getUserConfiguredHub(memoryStore())).toBeNull()
  })
  it('an edited built-in hub counts as configured', () => {
    const kv = memoryStore()
    kv.setItem(
      'longtable:hubs:v1',
      JSON.stringify({
        hubs: [{ ...DEFAULT_HUB, appviewUrl: 'https://hub.example:3211' }],
        activeId: DEFAULT_HUB.id,
      }),
    )
    expect(getUserConfiguredHub(kv)?.appviewUrl).toBe('https://hub.example:3211')
  })
})

describe('rendered panels', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('Discover with no hub says so plainly and search explains, no localhost prefill', async () => {
    await act(async () => {
      root.render(
        createElement(DiscoverPanel, { onClose: () => {}, onSaveCopy: () => {} }),
      )
    })
    const field = container.querySelector(
      '[data-testid="field-appview-url"]',
    ) as HTMLInputElement
    expect(field.value).toBe('')
    expect(
      container.querySelector('[data-testid="discover-not-configured"]')
        ?.textContent,
    ).toContain('No discovery service is configured yet')
    await act(async () => {
      ;(
        container.querySelector('[data-testid="discover-search"]') as HTMLButtonElement
      ).click()
    })
    expect(container.textContent).toContain('add a hub first')
    expect(container.textContent).not.toContain("Couldn't reach")
    // U-L1: unified Close label.
    expect(
      container.querySelector('[data-testid="close-discover"]')?.textContent,
    ).toBe('Close')
  })

  it('Join placeholder shows a v2 code (U-L4)', async () => {
    await act(async () => {
      root.render(createElement(JoinModal, { onJoined: () => {}, onClose: () => {} }))
    })
    const area = container.querySelector(
      '[data-testid="join-code"]',
    ) as HTMLTextAreaElement
    expect(area.placeholder).toContain('"v":2')
  })

  it('Backup panel: passphrase fields come before the collapsed detail (U-M6), Close label (U-L1)', async () => {
    await act(async () => {
      root.render(
        createElement(BackupPanel, {
          identity: null,
          onClose: () => {},
          onRestored: () => {},
        }),
      )
    })
    const html = container.innerHTML
    expect(html.indexOf('backup-passphrase')).toBeLessThan(html.indexOf('<details'))
    expect(html.indexOf('create-backup')).toBeLessThan(
      html.indexOf('secondary security'),
    )
    expect(
      container.querySelector('[data-testid="close-backup"]')?.textContent,
    ).toBe('Close')
    // Web copy: no phone wording.
    expect(container.textContent).not.toContain('phone is lost')
  })

  it('empty form save is refused; edit form has no URL import (U-M4, U-L3)', async () => {
    const saved: RecipeInput[] = []
    await act(async () => {
      root.render(
        createElement(RecipeForm, {
          initial: { title: '', ingredients: [], steps: [], photos: [] },
          heading: 'New recipe',
          showUrlImport: true,
          onSave: (input: RecipeInput) => {
            saved.push(input)
          },
          onCancel: () => {},
        }),
      )
    })
    expect(container.querySelector('[data-testid="import-url"]')).not.toBeNull()
    await act(async () => {
      ;(container.querySelector('[data-testid="save-recipe"]') as HTMLButtonElement).click()
    })
    expect(saved).toEqual([])
    expect(
      container.querySelector('[data-testid="form-save-error"]')?.textContent,
    ).toContain('empty')

    await act(async () => {
      root.render(
        createElement(RecipeForm, {
          initial: { title: 'Soup', ingredients: [], steps: [], photos: [] },
          heading: 'Edit recipe',
          showUrlImport: false,
          onSave: () => {},
          onCancel: () => {},
        }),
      )
    })
    expect(container.querySelector('[data-testid="import-url"]')).toBeNull()
  })
})
