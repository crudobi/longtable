/**
 * Peer-connection pre-flight + error registry (F1, 2026-12-31 review).
 *
 * Why this exists: y-webrtc constructs simple-peer lazily, inside its
 * signaling message handler, and swallows peer errors into a
 * re-announce loop. When the RTCPeerConnection constructor itself
 * rejects the ICE configuration (the F1 credential-less TURN entry),
 * no error ever reaches the app: the share/friends UI showed
 * "waiting…" forever while the peers flooded signaling with announce
 * messages. getIceServers now refuses to emit that shape, but any
 * future invalid ICE configuration (a malformed TURN URL from a hub
 * invite, a WebView quirk) would fail the same silent way.
 *
 * So every peer-room join first proves the ICE configuration is
 * constructible on this device (assertIceServersUsable) and throws a
 * plain-language error the UI can show instead of waiting forever.
 * Joins that happen without a UI caller awaiting them (share/friend
 * rejoin on launch, hub switch) record the failure in the registry
 * below, keyed by room/channel, and the share/friends UI polls it —
 * a recorded error replaces the "waiting" state until a later join
 * for the same key succeeds or the room is left.
 */

export const PEER_CONNECTION_ERROR_MESSAGE =
  "This device couldn't start a peer connection with the current hub " +
  'settings, so sharing and pairing cannot connect. Check the hub ' +
  'signaling and TURN settings under Hubs, then try again.'

/** A peer connection could not be constructed with the ICE config. */
export class PeerConnectionError extends Error {
  constructor(cause?: unknown) {
    super(PEER_CONNECTION_ERROR_MESSAGE, { cause })
    this.name = 'PeerConnectionError'
  }
}

// ICE configurations already proven constructible on this device.
// Keyed by the exact server list, so fixing a hub (which changes the
// list) re-proves instead of reusing a stale verdict. Failures are
// never cached: a transient WebView failure must not wedge pairing
// until restart.
const provenConfigs = new Set<string>()

/**
 * Prove `iceServers` can construct an RTCPeerConnection here.
 * Throws PeerConnectionError (plain language, UI-ready) when the
 * constructor rejects the configuration. A no-op where WebRTC is
 * absent (Node unit tests): there is no constructor to reject
 * anything, and the manual-SDP path already reports that case.
 */
export function assertIceServersUsable(iceServers: RTCIceServer[]): void {
  if (typeof RTCPeerConnection === 'undefined') return
  const key = JSON.stringify(iceServers)
  if (provenConfigs.has(key)) return
  let pc: RTCPeerConnection
  try {
    pc = new RTCPeerConnection({ iceServers })
  } catch (e) {
    throw new PeerConnectionError(e)
  }
  pc.close()
  provenConfigs.add(key)
}

// --- error registry -------------------------------------------------------

const peerErrors = new Map<string, string>()

/** Record a peer-connection failure for a room/channel key. */
export function recordPeerError(key: string, error: unknown): void {
  peerErrors.set(
    key,
    error instanceof PeerConnectionError
      ? error.message
      : PEER_CONNECTION_ERROR_MESSAGE,
  )
}

/** The recorded peer-connection error for a key, if any. */
export function peerErrorFor(key: string): string | null {
  return peerErrors.get(key) ?? null
}

/** Clear a key's recorded error (successful join, or room left). */
export function clearPeerError(key: string): void {
  peerErrors.delete(key)
}
