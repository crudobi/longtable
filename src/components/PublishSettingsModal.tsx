import { useCallback, useEffect, useRef, useState } from 'react'
import type { Identity } from '../identity/identity'
import {
  AtprotoClient,
  PUBKEY_COLLECTION,
  clearSession,
  loadSession,
  saveSession,
  type AtprotoSession,
} from '../public/atproto'
import { friendlyError } from '../friendlyError'
import { pubkeyRkeyForDeviceDid } from '../public/publish'
import { getUserConfiguredHub } from '../hubs/hubs'
import { backdropClickProps, useModalBehavior } from './modalShell'

interface Props {
  identity: Identity | null
  onClose: () => void
  onSessionChanged?: () => void
}

function shortDid(did: string): string {
  return did.length > 28 ? `${did.slice(0, 20)}…${did.slice(-6)}` : did
}

/**
 * ATProto publishing settings: sign in to the (testnet) PDS with a handle
 * + app password, see the account DID, this device's DID, and whether the
 * kitchen.longtable.pubkey binding record is in place for this device.
 */
export function PublishSettingsModal({ identity, onClose, onSessionChanged }: Props) {
  const [session, setSession] = useState<AtprotoSession | null>(() => loadSession())
  // Minor nit (2026-12-31): prefill the PDS URL from the active
  // user-configured hub, like Discover prefills its AppView URL.
  const [pdsUrl, setPdsUrl] = useState(
    () => loadSession()?.pdsUrl ?? getUserConfiguredHub()?.pdsUrl ?? '',
  )
  const [handle, setHandle] = useState(() => loadSession()?.handle ?? '')
  const [password, setPassword] = useState('')
  const [binding, setBinding] = useState<string>('unknown')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useModalBehavior(dialogRef, onClose)

  const checkBinding = useCallback(
    async (sess: AtprotoSession | null) => {
      if (!sess || !identity) {
        setBinding('unknown')
        return
      }
      try {
        const client = new AtprotoClient(sess.pdsUrl)
        // F3: publish writes the binding at the per-device rkey
        // (dev-…, H-N1), not 'self' — checking 'self' always said
        // "not bound yet". Check this device's rkey first; fall back
        // to the legacy 'self' record for pre-H-N1 bindings.
        const rkey = await pubkeyRkeyForDeviceDid(identity.did)
        const rec =
          (await client.getRecord(sess.did, PUBKEY_COLLECTION, rkey)) ??
          (await client.getRecord(sess.did, PUBKEY_COLLECTION, 'self'))
        if (!rec) setBinding('not bound yet — created automatically on first publish')
        else if (rec.value.deviceDid === identity.did) setBinding('bound to this device')
        else setBinding('bound to a different device — re-bound on next publish')
      } catch {
        setBinding('could not be checked (PDS unreachable)')
      }
    },
    [identity],
  )

  useEffect(() => {
    void checkBinding(session)
    // Run once on open (and when identity lands); sign-in/out re-check explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity])

  const signIn = async () => {
    setBusy(true)
    setError(null)
    try {
      const url = pdsUrl.trim()
      if (!url) throw new Error('Enter the PDS URL first.')
      const client = new AtprotoClient(url)
      const sess = await client.createSession(handle.trim(), password)
      saveSession(sess)
      setSession(sess)
      setPassword('')
      onSessionChanged?.()
      await checkBinding(sess)
    } catch (e) {
      setError(friendlyError(e, 'the publishing server'))
    } finally {
      setBusy(false)
    }
  }

  const signOut = () => {
    clearSession()
    setSession(null)
    setBinding('unknown')
    onSessionChanged?.()
  }

  return (
    <div className="modal-backdrop" data-testid="publish-settings-modal" {...backdropClickProps(onClose)}>
      <div className="modal" role="dialog" aria-label="Publishing settings" ref={dialogRef} tabIndex={-1}>
        <h2>Publishing account</h2>
        <p className="muted">
          Publishing is optional, and only for recipes you mark public: it
          puts a signed copy of the recipe on your publishing server (an
          ATProto PDS) so anyone can find it in Discover. Private and
          friends-only recipes never leave this device (friends-only stays
          encrypted). Signing in here uses an existing ATProto account —
          your cookbook itself needs no account at all.
        </p>

        <p className="status" data-testid="atproto-session-status">
          {session ? (
            <>
              Signed in as <strong>{session.handle || session.did}</strong>
              <br />
              Account DID: <span>{shortDid(session.did)}</span>
              <br />
              Device DID: <span>{identity ? shortDid(identity.did) : '…'}</span>
              <br />
              Pubkey binding: <span>{binding}</span>
            </>
          ) : (
            <>
              Not signed in.
              <br />
              Device DID: <span>{identity ? shortDid(identity.did) : '…'}</span>
            </>
          )}
        </p>
        <p className="muted">
          Pubkey binding: the link between this device and your publishing
          account — it proves a public recipe came from this device. It
          is created automatically on first publish; you never need to
          make it by hand.
        </p>

        {!session && (
          <>
            <label className="field-label" htmlFor="pds-url">Publishing server (PDS) URL</label>
            <input
              id="pds-url"
              type="url"
              placeholder="https://your-pds.example"
              data-testid="field-pds-url"
              value={pdsUrl}
              onChange={(e) => setPdsUrl(e.target.value)}
            />
            <label className="field-label" htmlFor="atproto-handle">Handle</label>
            <input
              id="atproto-handle"
              type="text"
              autoComplete="username"
              data-testid="field-handle"
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
            />
            <label className="field-label" htmlFor="atproto-password">App password</label>
            <input
              id="atproto-password"
              type="password"
              autoComplete="current-password"
              data-testid="field-app-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <p className="muted">
              Use an app password from your account's settings — not your main
              account password. It is used once to sign in and never stored.
            </p>
          </>
        )}

        {error && (
          <p className="status error" data-testid="atproto-error">{error}</p>
        )}

        <div className="modal-actions">
          {session ? (
            <button data-testid="atproto-signout" onClick={signOut}>
              Sign out
            </button>
          ) : (
            <button
              className="primary"
              data-testid="atproto-signin"
              disabled={busy || !handle.trim() || !password}
              onClick={() => void signIn()}
            >
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          )}
          <button className="ghost" data-testid="close-publish-settings" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
