import { useCallback, useEffect, useRef, useState } from 'react'
import {
  addHub,
  getActiveHub,
  listHubs,
  parseHubInviteLink,
  removeHub,
  setActiveHub,
  type HubConfig,
} from '../hubs/hubs'
import { friendlyError } from '../friendlyError'
import { backdropClickProps, useModalBehavior } from './modalShell'

interface Props {
  onClose: () => void
  /** Fired after the hub list or the active hub changes, so the app can
   * rebuild its network providers against the new endpoints. */
  onChanged?: () => void
}

/**
 * Hub settings (Phase 4): list / add / remove / select hubs.
 *
 * A hub is only a bundle of endpoints (signaling, TURN, AppView, default
 * PDS). Nothing of the user's lives on a hub — recipes, friends, shares,
 * and identity are all local — so switching hubs loses nothing, and the
 * network survives any hub's death.
 */
export function HubSettingsModal({ onClose, onChanged }: Props) {
  const [hubs, setHubs] = useState<HubConfig[]>(() => listHubs())
  const [activeId, setActiveId] = useState<string>(() => getActiveHub().id)
  const [error, setError] = useState('')
  const [name, setName] = useState('')
  const [signaling, setSignaling] = useState('')
  const [turn, setTurn] = useState('')
  const [turnUser, setTurnUser] = useState('')
  const [turnPass, setTurnPass] = useState('')
  const [appview, setAppview] = useState('')
  const [pds, setPds] = useState('')
  const [plc, setPlc] = useState('')
  const [inviteLink, setInviteLink] = useState('')
  // Per-hub reachability (Wave 7, U-M12) — see probeHub below.
  const [reachability, setReachability] = useState<Record<string, 'checking' | 'reachable' | 'unreachable'>>({})
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useModalBehavior(dialogRef, onClose)

  /**
   * Probe one hub's AppView base URL with a no-cors fetch — any HTTP
   * answer (even a 404) resolves, so this is reachability, not a
   * health check. A hub that answers is 'reachable'; anything else
   * is 'unreachable'.
   */
  const probeHub = useCallback((hub: HubConfig) => {
    void (async () => {
      let state: 'reachable' | 'unreachable' = 'unreachable'
      try {
        await fetch(hub.appviewUrl, {
          mode: 'no-cors',
          signal: AbortSignal.timeout(5000),
        })
        state = 'reachable'
      } catch {
        state = 'unreachable'
      }
      setReachability((prev) => ({ ...prev, [hub.id]: state }))
    })()
  }, [])

  useEffect(() => {
    const hubs = listHubs()
    setReachability(Object.fromEntries(hubs.map((h) => [h.id, 'checking' as const])))
    hubs.forEach(probeHub)
    // Probe once on open; a hub added below is probed by its add path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const refresh = () => {
    setHubs(listHubs())
    setActiveId(getActiveHub().id)
  }

  const activate = (id: string) => {
    try {
      setActiveHub(id)
      setError('')
      refresh()
      onChanged?.()
    } catch (e) {
      setError(friendlyError(e))
    }
  }

  const remove = (id: string) => {
    try {
      removeHub(id)
      setError('')
      refresh()
      onChanged?.()
    } catch (e) {
      setError(friendlyError(e))
    }
  }

  const add = () => {
    try {
      if (!name.trim()) throw new Error('Give the hub a name.')
      if (!signaling.trim()) throw new Error('Enter the hub signaling URL (wss://…).')
      if (!appview.trim()) throw new Error('Enter the hub AppView URL.')
      if (!pds.trim()) throw new Error('Enter the hub PDS URL.')
      const hub = addHub({
        name: name.trim(),
        signalingUrl: signaling.trim(),
        stunUrl: turn.trim() ? turn.trim().replace(/^turn:/, 'stun:') : undefined,
        turnUrl: turn.trim() || undefined,
        turnUsername: turnUser.trim() || undefined,
        turnCredential: turnPass || undefined,
        appviewUrl: appview.trim(),
        pdsUrl: pds.trim(),
        plcUrl: plc.trim() || undefined,
      })
      setName('')
      setSignaling('')
      setTurn('')
      setTurnUser('')
      setTurnPass('')
      setAppview('')
      setPds('')
      setPlc('')
      setError('')
      refresh()
      onChanged?.()
      // Adding a hub the user just typed usually means "use this one".
      activate(hub.id)
      probeHub(hub)
    } catch (e) {
      setError(friendlyError(e))
    }
  }

  const addFromLink = () => {
    try {
      const hub = addHub(parseHubInviteLink(inviteLink))
      setInviteLink('')
      setError('')
      refresh()
      onChanged?.()
      activate(hub.id)
      probeHub(hub)
    } catch (e) {
      setError(friendlyError(e))
    }
  }

  return (
    <div className="modal-backdrop" data-testid="hubs-modal" {...backdropClickProps(onClose)}>
      <div className="modal modal-wide" role="dialog" aria-label="Hub settings" ref={dialogRef} tabIndex={-1}>
        <h2>Hubs</h2>
        <p className="muted">
          A hub relays encrypted sync traffic, helps devices find each other,
          and indexes public recipes. It can never read your recipes. Your
          recipes, friends, and identity live on this device — switching hubs
          loses nothing, and if a hub dies the others carry on.
        </p>
        <p className="muted">
          The built-in hub is a development placeholder: it points at a
          developer&apos;s machine, not a public service, and the release
          build carries no TURN credential for it. Until you add a hub you
          (or someone you trust) runs, invite-code pairing, publishing,
          and Discover do nothing. Pairing by hand (&ldquo;Pair without a
          hub&rdquo;) and local cooking need no hub.
        </p>

        <ul className="hub-list">
          {hubs.map((h) => (
            <li key={h.id} data-testid={`hub-row-${h.id}`} className="hub-row">
              <div>
                <strong>{h.name}</strong>
                {h.id === activeId && <span data-testid="hub-active-badge"> · active</span>}
                <br />
                <span
                  className={`hub-status-dot hub-status-${reachability[h.id] ?? 'checking'}`}
                  data-testid={`hub-status-${h.id}`}
                  title={
                    reachability[h.id] === 'reachable'
                      ? 'Reachable — this device could reach the hub just now'
                      : reachability[h.id] === 'unreachable'
                        ? 'Unreachable — this device could not reach the hub just now'
                        : 'Checking whether the hub answers…'
                  }
                >
                  ●
                </span>{' '}
                <span className="muted">{h.signalingUrl}</span>
              </div>
              <div className="modal-actions">
                {h.id !== activeId && (
                  <button data-testid={`hub-set-active-${h.id}`} onClick={() => activate(h.id)}>
                    Use this hub
                  </button>
                )}
                <button
                  className="ghost"
                  data-testid={`hub-remove-${h.id}`}
                  disabled={hubs.length <= 1}
                  onClick={() => remove(h.id)}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>

        <h3>Add a hub from an invite link</h3>
        <p className="muted">
          A hub operator can send you one link carrying everything — name,
          signaling, TURN, discovery, and publishing addresses — instead
          of six fields to type by hand. Paste it here.
        </p>
        <label className="field-label" htmlFor="hub-invite-link">Hub invite link</label>
        <input
          id="hub-invite-link"
          type="url"
          placeholder="longtable://hub?name=…&signaling=wss://…&appview=https://…&pds=https://…"
          data-testid="field-hub-invite-link"
          value={inviteLink}
          onChange={(e) => setInviteLink(e.target.value)}
        />
        <div className="modal-actions">
          <button
            className="primary"
            data-testid="add-hub-from-link"
            disabled={!inviteLink.trim()}
            onClick={addFromLink}
          >
            Add hub from link
          </button>
        </div>

        <h3>Add a hub</h3>
        <label className="field-label" htmlFor="hub-name">Name</label>
        <input id="hub-name" type="text" data-testid="field-hub-name" value={name}
          onChange={(e) => setName(e.target.value)} />
        <label className="field-label" htmlFor="hub-signaling">Signaling URL (starts with wss://)</label>
        <input id="hub-signaling" type="url" placeholder="wss://hub.example:4444" data-testid="field-hub-signaling" value={signaling}
          onChange={(e) => setSignaling(e.target.value)} />
        <label className="field-label" htmlFor="hub-turn">TURN URL (optional)</label>
        <input id="hub-turn" type="text" placeholder="turn:hub.example:3478" data-testid="field-hub-turn" value={turn}
          onChange={(e) => setTurn(e.target.value)} />
        <label className="field-label" htmlFor="hub-turn-user">TURN username</label>
        <input id="hub-turn-user" type="text" data-testid="field-hub-turn-user" value={turnUser}
          onChange={(e) => setTurnUser(e.target.value)} />
        <label className="field-label" htmlFor="hub-turn-pass">TURN password</label>
        <input id="hub-turn-pass" type="password" data-testid="field-hub-turn-pass" value={turnPass}
          onChange={(e) => setTurnPass(e.target.value)} />
        <label className="field-label" htmlFor="hub-appview">Discovery (AppView) URL</label>
        <input id="hub-appview" type="url" placeholder="https://hub.example:3211" data-testid="field-hub-appview" value={appview}
          onChange={(e) => setAppview(e.target.value)} />
        <label className="field-label" htmlFor="hub-pds">Publishing (PDS) URL</label>
        <input id="hub-pds" type="url" placeholder="https://hub.example:2584" data-testid="field-hub-pds" value={pds}
          onChange={(e) => setPds(e.target.value)} />
        <label className="field-label" htmlFor="hub-plc">PLC URL (optional)</label>
        <input id="hub-plc" type="url" placeholder="https://hub.example:2582" data-testid="field-hub-plc" value={plc}
          onChange={(e) => setPlc(e.target.value)} />
        <p className="muted">
          If this hub runs its own publishing server, its PLC address lets
          Discover verify this hub&apos;s authors locally instead of asking
          the public directory about them.
        </p>

        {error && <p className="status error" data-testid="hubs-error">{error}</p>}

        <div className="modal-actions">
          <button className="primary" data-testid="add-hub" onClick={add}>
            Add hub
          </button>
          <button className="ghost" data-testid="close-hubs" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
