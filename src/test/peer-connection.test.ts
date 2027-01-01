/**
 * Peer-connection pre-flight + error registry tests (F1).
 *
 * Node has no RTCPeerConnection, so the constructor is faked with the
 * browser's rule: a turn:/turns: URL without both username and
 * credential throws InvalidAccessError. The pre-flight must turn that
 * into a plain-language PeerConnectionError (the share/friends UI
 * shows it instead of waiting forever), accept constructible
 * configurations, and the registry must record/clear per-room errors.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PEER_CONNECTION_ERROR_MESSAGE,
  PeerConnectionError,
  assertIceServersUsable,
  clearPeerError,
  peerErrorFor,
  recordPeerError,
} from '../p2p/peerConnection'

class FakePeerConnection {
  closed = false
  constructor(config?: RTCConfiguration) {
    for (const server of config?.iceServers ?? []) {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
      for (const url of urls) {
        if (
          (url.startsWith('turn:') || url.startsWith('turns:')) &&
          (!server.username || !server.credential)
        ) {
          throw new DOMException(
            'Both username and credential are required when the URL ' +
              'scheme is "turn" or "turns".',
            'InvalidAccessError',
          )
        }
      }
    }
  }
  close(): void {
    this.closed = true
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('assertIceServersUsable (F1)', () => {
  it('throws a plain-language PeerConnectionError for credential-less TURN', () => {
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection)
    let thrown: unknown
    try {
      assertIceServersUsable([
        { urls: 'stun:stun.example:3478' },
        { urls: 'turn:turn.example:3478', username: 'u' },
      ])
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(PeerConnectionError)
    expect((thrown as Error).message).toBe(PEER_CONNECTION_ERROR_MESSAGE)
    // Plain language for the UI: no raw browser/DOM jargon.
    expect((thrown as Error).message).not.toMatch(
      /InvalidAccessError|RTCPeerConnection|credential are required/,
    )
  })

  it('accepts STUN-only, empty, and complete-TURN configurations', () => {
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection)
    expect(() => assertIceServersUsable([])).not.toThrow()
    expect(() =>
      assertIceServersUsable([{ urls: 'stun:stun.example:3478' }]),
    ).not.toThrow()
    expect(() =>
      assertIceServersUsable([
        {
          urls: 'turn:turn.example:3478',
          username: 'u',
          credential: 'p',
        },
      ]),
    ).not.toThrow()
  })

  it('is a no-op where WebRTC is absent (Node)', () => {
    vi.stubGlobal('RTCPeerConnection', undefined)
    expect(() =>
      assertIceServersUsable([{ urls: 'turn:turn.example:3478' }]),
    ).not.toThrow()
  })
})

describe('peer error registry (F1)', () => {
  it('records, reads back, and clears per-room errors', () => {
    const room = 'longtable-share-test-room'
    expect(peerErrorFor(room)).toBeNull()
    recordPeerError(room, new PeerConnectionError(new Error('boom')))
    expect(peerErrorFor(room)).toBe(PEER_CONNECTION_ERROR_MESSAGE)
    // Other rooms are unaffected.
    expect(peerErrorFor('some-other-room')).toBeNull()
    clearPeerError(room)
    expect(peerErrorFor(room)).toBeNull()
  })

  it('records the plain-language message for unknown failures', () => {
    const room = 'longtable-share-test-room-2'
    recordPeerError(room, new Error('raw internal detail'))
    expect(peerErrorFor(room)).toBe(PEER_CONNECTION_ERROR_MESSAGE)
    clearPeerError(room)
  })
})
