import { useEffect, useRef, useState } from 'react'
import QRCode from 'react-qr-code'
import { peerCount, sharePeerError } from '../p2p/share'
import type { SharePayload } from '../p2p/share'
import { backdropClickProps, useModalBehavior } from './modalShell'

interface Props {
  payload: SharePayload
  onClose: () => void
  /** Leave the P2P room without deleting the recipe. */
  onStopSharing: () => void
}

export function ShareModal({ payload, onClose, onStopSharing }: Props) {
  const [peers, setPeers] = useState(0)
  // F1: a peer connection that could not be constructed is an error
  // state, not an endless "waiting" state.
  const [peerError, setPeerError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useModalBehavior(dialogRef, onClose)
  const code = JSON.stringify(payload)

  useEffect(() => {
    const update = () => {
      setPeers(peerCount(payload.room))
      setPeerError(sharePeerError(payload.room))
    }
    update()
    const t = setInterval(update, 2000)
    return () => clearInterval(t)
  }, [payload.room])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
    } catch {
      /* clipboard unavailable — the text is selectable below */
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="modal-backdrop" data-testid="share-modal" {...backdropClickProps(onClose)}>
      <div className="modal" role="dialog" aria-label="Share recipe" ref={dialogRef} tabIndex={-1}>
        <h2>Share “{payload.title}”</h2>
        <p className="muted">
          Your friend scans this code (or pastes the text below) in Longtable
          to receive the recipe. Edits sync directly between your devices.
        </p>
        <div className="qr-wrap">
          <QRCode value={code} size={264} level="L" data-testid="share-qr" />
        </div>
        {peerError ? (
          <p className="status error" data-testid="share-peer-error">
            {peerError}
          </p>
        ) : (
          <p className="muted">
            {peers === 0
              ? 'Waiting for your friend to join…'
              : `${peers} friend${peers === 1 ? '' : 's'} connected`}
          </p>
        )}
        {payload.upgradedFromLegacy && (
          <p className="muted" data-testid="legacy-upgrade-note">
            This share has a new code — friends using the old code will need
            this new one to keep syncing.
          </p>
        )}
        <textarea
          readOnly
          rows={4}
          value={code}
          data-testid="share-code"
          aria-label="Share code (copy and send manually)"
          onFocus={(e) => e.target.select()}
        />
        <div className="modal-actions">
          <button data-testid="copy-share-code" onClick={() => void copy()}>
            {copied ? 'Copied!' : 'Copy code'}
          </button>
          <button data-testid="stop-sharing" onClick={onStopSharing}>
            Stop sharing
          </button>
          <button className="ghost" data-testid="close-share" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
