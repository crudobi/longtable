import { useRef, useState } from 'react'
import { joinShare, parseSharePayload } from '../p2p/share'
import { friendlyError } from '../friendlyError'
import { currentScanCapability } from '../qrscan'
import { QrScannerModal } from './QrScannerModal'
import { backdropClickProps, useModalBehavior } from './modalShell'

interface Props {
  onJoined: () => void
  onClose: () => void
}

export function JoinModal({ onJoined, onClose }: Props) {
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // L8: a v1 share code names no owner — warn before joining; the
  // copy will be gated (not publishable/shareable onward) with
  // provenance unknown. Second click confirms.
  const [v1Warning, setV1Warning] = useState<string | null>(null)
  const [scannerOpen, setScannerOpen] = useState(false)
  const scan = currentScanCapability()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useModalBehavior(dialogRef, onClose)

  const join = async (text?: string) => {
    setError(null)
    setBusy(true)
    try {
      // Scanned or pasted, the text takes the exact same parse path.
      const payload = parseSharePayload(text ?? code)
      if (payload.v === 1 && v1Warning !== (text ?? code)) {
        setV1Warning(text ?? code)
        setBusy(false)
        return
      }
      await joinShare(payload)
      onJoined()
    } catch (e) {
      setError(friendlyError(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" data-testid="join-modal" {...backdropClickProps(onClose)}>
      <div className="modal" role="dialog" aria-label="Join shared recipe" ref={dialogRef} tabIndex={-1}>
        <h2>Join a shared recipe</h2>
        <p className="muted">
          Paste the share code your friend sent you. The recipe will appear in
          your list once your devices connect.
        </p>
        <textarea
          rows={4}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder='{"v":2,"room":"longtable-share-…"}'
          data-testid="join-code"
          aria-label="Share code"
        />
        {scan.ok ? (
          <button data-testid="join-scan" disabled={busy} onClick={() => setScannerOpen(true)}>
            Scan a code instead
          </button>
        ) : (
          <p className="muted" data-testid="join-scan-unavailable">
            {scan.reason} Pasting the code still works.
          </p>
        )}
        {v1Warning !== null && v1Warning === code && (
          <p className="status" data-testid="join-v1-warning">
            This is an older share code that does not name the recipe&apos;s
            owner. You can still join, but the copy will be marked as
            received from an unknown owner — you will not be able to
            publish it or share it onward. Tap Join again to continue.
          </p>
        )}
        {error && (
          <p className="status error" data-testid="join-error">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button
            className="primary"
            data-testid="join-confirm"
            disabled={busy || !code.trim()}
            onClick={() => void join()}
          >
            {busy ? 'Joining…' : 'Join'}
          </button>
          <button className="ghost" data-testid="close-join" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
      {scannerOpen && (
        <QrScannerModal
          title="Scan a share code"
          onClose={() => setScannerOpen(false)}
          onScanned={(text) => {
            setScannerOpen(false)
            setCode(text)
            void join(text)
          }}
        />
      )}
    </div>
  )
}
