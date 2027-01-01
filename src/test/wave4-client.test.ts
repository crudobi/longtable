/**
 * Wave 4 client findings (2026-12-31 review): M7, M9, F2, L6, L7, L8.
 * Each describe pins one finding's fix. Fixtures are synthetic; no
 * network (fetch is stubbed), no real secrets.
 */
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import {
  fetchRemotePhotos,
  importRecipeFromUrl,
  isPrivateOrLoopbackHost,
  MAX_PAGE_BYTES,
} from '../importers/urlImport'
import { MAX_PHOTO_BYTES } from '../importers/photoImport'

/** A Response whose body streams the given chunks (M7 streaming cap). */
function streamingResponse(
  chunks: Uint8Array[],
  init: { contentType?: string; url?: string } = {},
): { res: Response; cancelled: () => boolean; pulled: () => number } {
  let i = 0
  let wasCancelled = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++])
      else controller.close()
    },
    cancel() {
      wasCancelled = true
    },
  })
  const res = {
    ok: true,
    status: 200,
    url: init.url ?? '',
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? (init.contentType ?? 'image/jpeg') : null,
    },
    body,
  } as unknown as Response
  return { res, cancelled: () => wasCancelled, pulled: () => i }
}

describe('M7: URL import bounds', () => {
  it('classifies private/loopback hosts', () => {
    for (const h of [
      'localhost',
      '127.0.0.1',
      '127.5.0.9',
      '::1',
      '[::1]',
      '10.0.2.2',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.1.1',
      '100.64.0.1',
      'printer.local',
      'fe80::1',
      'fd00::1',
    ]) {
      expect(isPrivateOrLoopbackHost(h), h).toBe(true)
    }
    for (const h of ['example.com', '172.32.0.1', '192.169.1.1', '8.8.8.8', '2606:4700::1']) {
      expect(isPrivateOrLoopbackHost(h), h).toBe(false)
    }
  })

  it('aborts a chunked photo stream the moment it crosses the cap', async () => {
    const chunk = new Uint8Array(1024 * 1024)
    const chunks = Array.from({ length: 20 }, () => chunk)
    const { res, cancelled, pulled } = streamingResponse(chunks)
    const fetchFn = vi.fn(async () => res)
    const { photos, warnings } = await fetchRemotePhotos(['https://example.com/big.jpg'], {
      fetchFn,
      toDataUrl: async () => 'data:image/jpeg;base64,x',
    })
    expect(photos).toEqual([])
    expect(warnings[0]).toMatch(/larger than/)
    // The stream was cancelled at the cap, not drained to the end:
    // at most cap+2 chunks were pulled of the 20 offered (the +2 is
    // the crossing chunk plus ReadableStream's one-chunk prefetch).
    expect(cancelled()).toBe(true)
    expect(pulled()).toBeLessThanOrEqual(MAX_PHOTO_BYTES / chunk.byteLength + 2)
  })

  it('refuses a page-chosen LAN photo URL without fetching it', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('must not be called')
    })
    const { photos, warnings } = await fetchRemotePhotos(
      ['http://192.168.1.1/admin.jpg', 'http://127.0.0.1:8080/x.jpg'],
      { fetchFn, pageUrl: 'https://example.com/recipe', toDataUrl: async () => 'data:,' },
    )
    expect(fetchFn).not.toHaveBeenCalled()
    expect(photos).toEqual([])
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toMatch(/private or local-network/)
  })

  it('allows a LAN photo on the same host the user entered', async () => {
    const { res } = streamingResponse([new Uint8Array([1, 2, 3])])
    const fetchFn = vi.fn(async () => res)
    const { photos, warnings } = await fetchRemotePhotos(['http://192.168.1.1/cake.jpg'], {
      fetchFn,
      pageUrl: 'http://192.168.1.1/recipe',
      toDataUrl: async () => 'data:image/jpeg;base64,x',
    })
    expect(warnings).toEqual([])
    expect(photos).toHaveLength(1)
  })

  it('drops a photo that redirects to a LAN host', async () => {
    const { res } = streamingResponse([new Uint8Array([1])], {
      url: 'http://192.168.1.1/secret.jpg',
    })
    const { photos, warnings } = await fetchRemotePhotos(['https://example.com/x.jpg'], {
      fetchFn: async () => res,
      pageUrl: 'https://example.com/recipe',
      toDataUrl: async () => 'data:,',
    })
    expect(photos).toEqual([])
    expect(warnings[0]).toMatch(/redirected/)
  })

  it('caps the page body and times the page fetch out', async () => {
    const chunk = new Uint8Array(1024 * 1024)
    const { res, cancelled } = streamingResponse(
      Array.from({ length: 20 }, () => chunk),
      { contentType: 'text/html' },
    )
    await expect(
      importRecipeFromUrl('https://example.com/huge', { fetchFn: async () => res }),
    ).rejects.toThrow(/larger than/)
    expect(cancelled()).toBe(true)
    expect(MAX_PAGE_BYTES).toBe(5 * 1024 * 1024)

    const timeout = new Error('timed out')
    timeout.name = 'TimeoutError'
    let sawSignal = false
    await expect(
      importRecipeFromUrl('https://example.com/slow', {
        fetchFn: async (_url, init) => {
          sawSignal = init?.signal instanceof AbortSignal
          throw timeout
        },
      }),
    ).rejects.toThrow(/took too long/)
    expect(sawSignal).toBe(true)
  })
})

import { CSP } from '../csp'
import {
  isSafeEndpointUrl,
  LOOPBACK_PLAINTEXT_HOSTS,
} from '../hubs/endpointUrls'

describe('F2: endpoint validation and CSP agree on loopback forms', () => {
  it('every plaintext loopback form validation accepts is in connect-src', () => {
    const connectSrc = CSP.split('; ').find((d) => d.startsWith('connect-src '))
    expect(connectSrc).toBeTruthy()
    for (const host of LOOPBACK_PLAINTEXT_HOSTS) {
      const authority = host.includes(':') ? `[${host}]` : host
      for (const scheme of ['http', 'ws'] as const) {
        // Validation accepts it (signaling ws, appview/PDS/PLC http)…
        expect(isSafeEndpointUrl(`${scheme}://${authority}:4444`, scheme)).toBe(true)
        // …and the CSP lets the WebView actually connect to it.
        expect(connectSrc).toContain(`${scheme}://${authority}:*`)
      }
    }
  })

  it('plaintext to non-loopback hosts is still refused and not in the CSP', () => {
    expect(isSafeEndpointUrl('http://example.com:3210', 'http')).toBe(false)
    expect(isSafeEndpointUrl('ws://example.com:4444', 'ws')).toBe(false)
    expect(CSP).not.toContain('http://*:')
    expect(CSP).not.toContain('ws://*:')
    // TLS stays open for user-configured hubs/PDS/AppView/PLC.
    expect(CSP).toContain('https:')
    expect(CSP).toContain('wss:')
  })
})
