// @vitest-environment jsdom
/**
 * Wave 7, Batch D — sharing-side fixes:
 *  - U-M12: parseHubInviteLink turns one longtable://hub? link into a
 *    HubConfig (no more six hand-typed fields).
 *  - U-M5: FriendsPanel manual pairing starts with a role choice
 *    ("I start the pairing" / "I'm answering a friend") and the
 *    user-facing copy says "code", not "blob".
 *  - U-L3: the invite textarea shows a plain-language placeholder,
 *    not raw JSON.
 * FriendsPanel render pattern follows wave5a-friends.test.ts (React 19
 * act + createRoot, friends modules mocked); manualSdp is mocked too
 * so isManualSdpSupported() is true in jsdom (no RTCPeerConnection).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createFriendInvite: vi.fn(),
  getFriend: vi.fn(() => undefined),
  joinFriendChannel: vi.fn(async () => {}),
  listFriends: vi.fn(() => []),
  parseFriendInvite: vi.fn(),
  runPairing: vi.fn(async () => {}),
  getDisplayName: vi.fn(() => ''),
  importReceivedShares: vi.fn(async () => 0),
  listReceivedShares: vi.fn(async () => []),
  setDisplayName: vi.fn(),
  unfriendAndRekey: vi.fn(async () => {}),
  createManualOffer: vi.fn(async () => ({ offerText: 'fake-offer-code' })),
  completeManualOffer: vi.fn(async () => {}),
}))

vi.mock('../friends/friends', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../friends/friends')>()
  return {
    ...actual,
    createFriendInvite: mocks.createFriendInvite,
    getFriend: mocks.getFriend,
    joinFriendChannel: mocks.joinFriendChannel,
    listFriends: mocks.listFriends,
    parseFriendInvite: mocks.parseFriendInvite,
    runPairing: mocks.runPairing,
  }
})

vi.mock('../friends/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../friends/service')>()
  return {
    ...actual,
    getDisplayName: mocks.getDisplayName,
    importReceivedShares: mocks.importReceivedShares,
    listReceivedShares: mocks.listReceivedShares,
    setDisplayName: mocks.setDisplayName,
    unfriendAndRekey: mocks.unfriendAndRekey,
  }
})

vi.mock('../friends/manualSdp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../friends/manualSdp')>()
  return {
    ...actual,
    isManualSdpSupported: () => true,
    createManualOffer: mocks.createManualOffer,
    completeManualOffer: mocks.completeManualOffer,
    extractManualBlob: (s: string) => s,
    manualOfferLink: (t: string) => `https://example.invalid/#lt-manual-offer=${t}`,
  }
})

import { parseHubInviteLink } from '../hubs/hubs'
import { FriendsPanel } from '../components/FriendsPanel'
import type { Identity } from '../identity/identity'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const IDENTITY = { did: 'did:plc:friendtest1234567890' } as unknown as Identity

describe('parseHubInviteLink (U-M12)', () => {
  const FULL =
    'longtable://hub?name=My%20Hub&signaling=wss%3A%2F%2Fhub.example%3A4444&turn=turn%3Ahub.example%3A3478&turnUser=lt&turnPass=s3cret&appview=https%3A%2F%2Fhub.example%3A3210&pds=https%3A%2F%2Fhub.example%3A2583'

  it('parses a full invite link into a hub config', () => {
    const hub = parseHubInviteLink(FULL)
    expect(hub.name).toBe('My Hub')
    expect(hub.signalingUrl).toBe('wss://hub.example:4444')
    expect(hub.turnUrl).toBe('turn:hub.example:3478')
    expect(hub.stunUrl).toBe('stun:hub.example:3478')
    expect(hub.turnUsername).toBe('lt')
    expect(hub.turnCredential).toBe('s3cret')
    expect(hub.appviewUrl).toBe('https://hub.example:3210')
    expect(hub.pdsUrl).toBe('https://hub.example:2583')
  })

  it('parses a minimal link — TURN fields stay absent, not empty', () => {
    const hub = parseHubInviteLink(
      'longtable://hub?name=H&signaling=wss%3A%2F%2Fh%3A4444&appview=https%3A%2F%2Fh%3A3210&pds=https%3A%2F%2Fh%3A2583',
    )
    expect(hub.name).toBe('H')
    expect(hub.turnUrl).toBeUndefined()
    expect(hub.stunUrl).toBeUndefined()
    expect(hub.turnUsername).toBeUndefined()
    expect(hub.turnCredential).toBeUndefined()
  })

  it('rejects non-hub links and links missing a required field', () => {
    expect(() => parseHubInviteLink('https://hub.example/')).toThrow(/longtable:\/\/hub/)
    expect(() => parseHubInviteLink('not a link')).toThrow(/longtable:\/\/hub/)
    expect(() =>
      parseHubInviteLink('longtable://hub?signaling=wss%3A%2F%2Fh&appview=https%3A%2F%2Fh&pds=https%3A%2F%2Fh'),
    ).toThrow(/no hub name/)
    expect(() =>
      parseHubInviteLink('longtable://hub?name=H&appview=https%3A%2F%2Fh&pds=https%3A%2F%2Fh'),
    ).toThrow(/no signaling URL/)
    expect(() =>
      parseHubInviteLink('longtable://hub?name=H&signaling=wss%3A%2F%2Fh&pds=https%3A%2F%2Fh'),
    ).toThrow(/no discovery/)
    expect(() =>
      parseHubInviteLink('longtable://hub?name=H&signaling=wss%3A%2F%2Fh&appview=https%3A%2F%2Fh'),
    ).toThrow(/no publishing/)
  })

  it('tolerates surrounding whitespace', () => {
    const hub = parseHubInviteLink(
      '  longtable://hub?name=H&signaling=wss%3A%2F%2Fh%3A4444&appview=https%3A%2F%2Fh%3A3210&pds=https%3A%2F%2Fh%3A2583  ',
    )
    expect(hub.name).toBe('H')
  })
})

describe('FriendsPanel manual role choice (U-M5, U-L3)', () => {
  let container: HTMLDivElement
  let root: Root

  function query(testid: string): Element | null {
    return container.querySelector(`[data-testid="${testid}"]`)
  }

  function click(testid: string) {
    const el = query(testid)
    expect(el).not.toBeNull()
    act(() => {
      el!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
  }

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root.render(
        createElement(FriendsPanel, {
          identity: IDENTITY,
          onClose: () => {},
          onOpenRecipe: () => {},
          onChanged: () => {},
        }),
      )
    })
    await flush()
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it('starts with a role choice — neither half shown until a role is picked', () => {
    expect(query('manual-role-offer')).not.toBeNull()
    expect(query('manual-role-answer')).not.toBeNull()
    expect(query('manual-offer-input')).toBeNull()
    expect(query('manual-offer-text')).toBeNull()
    expect(query('manual-answer-input')).toBeNull()
    // The invite textarea no longer shows raw JSON (U-L3).
    expect(
      (query('friend-join-code') as HTMLTextAreaElement | null)?.placeholder,
    ).toBe("Paste your friend's invite code here")
  })

  it('"I\'m answering a friend" shows only the answer half, Cancel returns to the choice', () => {
    click('manual-role-answer')
    expect(query('manual-offer-input')).not.toBeNull()
    expect(
      (query('manual-offer-input') as HTMLTextAreaElement | null)?.placeholder,
    ).toBe('Paste the offer code or link')
    expect(query('manual-offer-text')).toBeNull()
    expect(query('manual-role-offer')).toBeNull()
    click('manual-answer-cancel')
    expect(query('manual-role-offer')).not.toBeNull()
    expect(query('manual-offer-input')).toBeNull()
  })

  it('"I start the pairing" creates the offer and shows the answer half', async () => {
    click('manual-role-offer')
    await flush()
    expect(mocks.createManualOffer).toHaveBeenCalledTimes(1)
    expect(query('manual-offer-text')).not.toBeNull()
    expect((query('manual-offer-text') as HTMLTextAreaElement | null)?.value).toBe('fake-offer-code')
    expect(query('manual-answer-input')).not.toBeNull()
    expect(
      (query('manual-answer-input') as HTMLTextAreaElement | null)?.placeholder,
    ).toBe('Paste their answer code')
    expect(query('manual-offer-input')).toBeNull()
  })
})
