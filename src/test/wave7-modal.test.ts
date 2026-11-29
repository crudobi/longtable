// @vitest-environment jsdom
/**
 * Wave 7, batch A (U-M3 + U-L4): the shared modal shell.
 *
 * - One aria-live region (LiveRegion) fed by the app's status strings.
 * - Escape closes the topmost modal, backdrop click closes, Tab cycles
 *   inside the dialog (focus trap), focus moves inside on open.
 * - Destructive confirms render as the app's own ConfirmDialog
 *   (role=alertdialog), not window.confirm.
 *
 * Renders with React 19 `act` + `createRoot` (no testing-library in
 * this repo), as in wave5-provenance-ui.test.ts.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfirmDialog, LiveRegion } from '../components/modalShell'
import { ShareModal } from '../components/ShareModal'
import type { SharePayload } from '../p2p/share'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

describe('Wave 7 modal shell (U-M3, U-L4)', () => {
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

  function keyDown(key: string, opts?: { shiftKey?: boolean }) {
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        shiftKey: opts?.shiftKey ?? false,
      }),
    )
  }

  it('LiveRegion is a polite aria-live status region carrying the message', async () => {
    await act(async () => {
      root.render(createElement(LiveRegion, { message: 'Saved on this device.' }))
    })
    const region = container.querySelector('[data-testid="live-region"]')
    expect(region?.getAttribute('aria-live')).toBe('polite')
    expect(region?.getAttribute('role')).toBe('status')
    expect(region?.textContent).toBe('Saved on this device.')
    expect(region?.classList.contains('sr-only')).toBe(true)
  })

  it('ConfirmDialog: Cancel calls onCancel, OK calls onConfirm, nothing else runs', async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    await act(async () => {
      root.render(
        createElement(ConfirmDialog, {
          title: 'Delete "Soup"?',
          message: 'This cannot be undone.',
          confirmLabel: 'Delete',
          danger: true,
          onConfirm,
          onCancel,
        }),
      )
    })
    const dialog = container.querySelector('[data-testid="confirm-dialog"]')
    expect(dialog?.querySelector('[role="alertdialog"]')).not.toBeNull()
    expect(dialog?.textContent).toContain('This cannot be undone.')
    await act(async () => {
      ;(container.querySelector('[data-testid="confirm-cancel"]') as HTMLButtonElement).click()
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
    await act(async () => {
      ;(container.querySelector('[data-testid="confirm-ok"]') as HTMLButtonElement).click()
    })
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('ConfirmDialog: Escape closes it, backdrop click closes it, a click inside does not', async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    await act(async () => {
      root.render(
        createElement(ConfirmDialog, {
          title: 'Make "Soup" public?',
          message: 'Anyone can find it.',
          confirmLabel: 'Make public',
          onConfirm,
          onCancel,
        }),
      )
    })
    // Click inside the dialog: no close.
    await act(async () => {
      ;(container.querySelector('[role="alertdialog"]') as HTMLDivElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      )
    })
    expect(onCancel).not.toHaveBeenCalled()
    // Escape: close.
    await act(async () => {
      keyDown('Escape')
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
    // Backdrop click: close (target === backdrop itself).
    await act(async () => {
      ;(container.querySelector('[data-testid="confirm-dialog"]') as HTMLDivElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      )
    })
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('ConfirmDialog: Tab cycles inside the dialog (focus trap)', async () => {
    await act(async () => {
      root.render(
        createElement(ConfirmDialog, {
          title: 'Discard?',
          message: 'Gone for good.',
          confirmLabel: 'Discard',
          danger: true,
          onConfirm: () => {},
          onCancel: () => {},
        }),
      )
    })
    const cancel = container.querySelector(
      '[data-testid="confirm-cancel"]',
    ) as HTMLButtonElement
    const ok = container.querySelector('[data-testid="confirm-ok"]') as HTMLButtonElement
    // Opening moves focus inside (first focusable = Cancel).
    expect(document.activeElement).toBe(cancel)
    // Tab on the last control wraps to the first.
    await act(async () => {
      ok.focus()
      keyDown('Tab')
    })
    expect(document.activeElement).toBe(cancel)
    // Shift+Tab on the first wraps to the last.
    await act(async () => {
      cancel.focus()
      keyDown('Tab', { shiftKey: true })
    })
    expect(document.activeElement).toBe(ok)
  })

  it('ShareModal: Escape closes it via the shared shell', async () => {
    const onClose = vi.fn()
    const payload: SharePayload = {
      v: 2,
      room: 'longtable-share-test-room',
      title: 'Soup',
      recipeId: 'r1',
      signaling: 'wss://example.invalid:4444',
      snapshot: '',
    }
    await act(async () => {
      root.render(
        createElement(ShareModal, { payload, onClose, onStopSharing: () => {} }),
      )
    })
    expect(container.querySelector('[data-testid="share-modal"]')).not.toBeNull()
    await act(async () => {
      keyDown('Escape')
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
