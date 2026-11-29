/**
 * Friend-channel join race (M15): two concurrent joinFriendChannel
 * calls for one friend must share one provider build. y-webrtc is
 * mocked with a recording fake — no network.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const providerCalls = vi.hoisted(() => [] as Array<{ room: string }>)

vi.mock('y-webrtc', () => ({
  WebrtcProvider: class {
    awareness = { getStates: () => new Map() }
    constructor(room: string) {
      providerCalls.push({ room })
    }
    destroy() {}
  },
}))

import {
  disconnectAllFriendChannels,
  disconnectFriendChannel,
  hasFriendChannelProvider,
  joinFriendChannel,
  type FriendRecord,
} from '../friends/friends'
import { u8ToBase64 } from '../identity/codec'

function mkLocalStorage(): Storage {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => (m.has(k) ? (m.get(k) as string) : null),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    length: 0,
  } as Storage
}

const friend: FriendRecord = {
  did: 'did:key:zFakeFriend',
  name: 'Bob',
  pairSecret: u8ToBase64(new Uint8Array(32).fill(7)),
  pairId: 'b'.repeat(64),
  signaling: 'wss://test:4444',
  addedAt: new Date().toISOString(),
}

beforeEach(() => {
  ;(globalThis as { localStorage?: Storage }).localStorage = mkLocalStorage()
  providerCalls.length = 0
})

afterEach(() => {
  disconnectAllFriendChannels()
  delete (globalThis as { localStorage?: Storage }).localStorage
})

describe('joinFriendChannel race (M15)', () => {
  it('two concurrent joins build exactly one provider', async () => {
    const [docA, docB] = await Promise.all([
      joinFriendChannel(friend),
      joinFriendChannel(friend),
    ])
    expect(docA).toBe(docB)
    expect(providerCalls).toHaveLength(1)
    expect(hasFriendChannelProvider(friend.did)).toBe(true)
  })

  it('a join after disconnect builds a fresh provider', async () => {
    await joinFriendChannel(friend)
    expect(providerCalls).toHaveLength(1)
    disconnectFriendChannel(friend.did)
    expect(hasFriendChannelProvider(friend.did)).toBe(false)
    await joinFriendChannel(friend)
    expect(providerCalls).toHaveLength(2)
  })
})
