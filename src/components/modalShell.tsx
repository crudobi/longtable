import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'

/**
 * Shared modal shell (Wave 7, U-M3 + U-L4).
 *
 * Before this wave every modal was its own island: no Escape key, no
 * backdrop click (except UrlImportDialog), no focus handling, and the
 * four destructive confirms used the native window.confirm dialog.
 * Every modal in the app now wires `useModalBehavior` on its dialog
 * element and `backdropClickProps` on its backdrop:
 *  - Escape closes the topmost modal only (a module-level stack, so a
 *    nested scanner does not also close the panel behind it);
 *  - Tab cycles inside the topmost dialog (focus trap);
 *  - opening a modal moves focus to its first focusable control;
 *  - a click directly on the backdrop (not bubbled from a child)
 *    closes the modal.
 * Destructive confirms go through `ConfirmDialog` (role=alertdialog)
 * instead of window.confirm, so they render in the app's own chrome.
 */

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Open dialogs, innermost last. Module-level so separate hook
 * instances can tell which dialog is on top. */
const openDialogs: HTMLElement[] = []

function focusables(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll(FOCUSABLE_SELECTOR)].filter(
    (n): n is HTMLElement => n instanceof HTMLElement,
  )
}

export function useModalBehavior(
  dialogRef: RefObject<HTMLElement | null>,
  onClose: () => void,
): void {
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    openDialogs.push(el)
    // Move focus inside on open: first focusable control, else the
    // dialog itself (tabIndex -1 on the dialog element).
    const first = focusables(el)[0]
    if (first) first.focus()
    else el.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      // Only the topmost dialog answers keys — a nested modal (e.g.
      // the QR scanner inside Friends) owns Escape/Tab while open.
      if (openDialogs[openDialogs.length - 1] !== el) return
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeRef.current()
        return
      }
      if (e.key !== 'Tab') return
      const items = focusables(el)
      if (items.length === 0) {
        e.preventDefault()
        return
      }
      const firstItem = items[0]!
      const lastItem = items[items.length - 1]!
      const active = document.activeElement
      if (e.shiftKey && active === firstItem) {
        e.preventDefault()
        lastItem.focus()
      } else if (!e.shiftKey && active === lastItem) {
        e.preventDefault()
        firstItem.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      const i = openDialogs.indexOf(el)
      if (i >= 0) openDialogs.splice(i, 1)
    }
  }, [dialogRef])
}

/**
 * Backdrop click that closes only on a direct backdrop hit. A click
 * bubbling up from a child (including a nested modal's own backdrop)
 * has target !== currentTarget and is ignored.
 */
export function backdropClickProps(onClose: () => void): {
  onClick: (e: ReactMouseEvent<HTMLDivElement>) => void
} {
  return {
    onClick: (e) => {
      if (e.target === e.currentTarget) onClose()
    },
  }
}

interface ConfirmDialogProps {
  title: string
  message: string
  confirmLabel: string
  cancelLabel?: string
  /** Destructive action: the confirm button renders in danger styling. */
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel = 'Cancel',
  danger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useModalBehavior(dialogRef, onCancel)
  return (
    <div
      className="modal-backdrop"
      data-testid="confirm-dialog"
      {...backdropClickProps(onCancel)}
    >
      <div
        className="modal"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        ref={dialogRef}
        tabIndex={-1}
      >
        <h2>{title}</h2>
        <p className="muted">{message}</p>
        <div className="modal-actions">
          <button className="ghost" data-testid="confirm-cancel" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            className={danger ? 'danger' : 'primary'}
            data-testid="confirm-ok"
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * The single aria-live region (U-M3): fed by the app's existing status
 * strings (error + startup notices), so a screen reader announces a
 * save, share, pairing, or backup outcome when it lands. Visually
 * hidden — the visible banners stay the sighted equivalent.
 */
export function LiveRegion({ message }: { message: string }) {
  return (
    <div aria-live="polite" role="status" className="sr-only" data-testid="live-region">
      {message}
    </div>
  )
}
