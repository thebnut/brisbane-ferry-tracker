// @vitest-environment jsdom
/**
 * The header's connection state (THE-118 PR 2): Connecting first, LIVE only from the page's answer, OFFLINE only when
 * the device has no connection, DELAYED while it is online but live calls fail or are slow (29 Nov 2026), SCHEDULED
 * (neutral) for an answer that isn't live while online (19 Nov 2026).
 */
import {
  connectivity,
  LIVE_REQUEST_TIMEOUT_MS,
  OFFLINE_CONFIRM_MS,
  reportOffline,
  reportOnline,
  SW_CACHE_HEADER,
  setNetworkProbe,
  trackedFetch,
} from '@bft/ui/connectivity'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectionState } from '../app/lib/connection.ts'

const LIVE = '/v1/ferry/stops/319743/departures?to=317583'

afterEach(() => {
  reportOnline()
  setNetworkProbe(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('connectionState', () => {
  it('starts as Connecting, never OFFLINE, while the first answer is on its way', () => {
    // The page's LIVE rule says "not live" with no data: that alone must not read as OFFLINE.
    expect(connectionState({ live: false, pending: true, connectivity: 'online' })).toBe('connecting')
    // Nor LIVE (a page whose rule defaults to live before it has data, e.g. the train trip while loading).
    expect(connectionState({ live: true, pending: true, connectivity: 'online' })).toBe('connecting')
  })

  it('Connecting → Live once the answer is live', () => {
    expect(connectionState({ live: true, pending: false, connectivity: 'online' })).toBe('live')
  })

  it('the device offline (the browser says so, or failures confirmed by a probe) => OFFLINE', () => {
    expect(connectionState({ live: false, pending: true, connectivity: 'offline' })).toBe('offline')
    expect(connectionState({ live: false, pending: false, connectivity: 'offline' })).toBe('offline')
    expect(connectionState({ live: true, pending: false, connectivity: 'offline' })).toBe('offline')
  })

  it('online but live calls failing or slow => DELAYED, never OFFLINE or LIVE', () => {
    expect(connectionState({ live: true, pending: false, connectivity: 'delayed' })).toBe('delayed')
    expect(connectionState({ live: false, pending: false, connectivity: 'delayed' })).toBe('delayed')
    expect(connectionState({ live: false, pending: true, connectivity: 'delayed' })).toBe('delayed')
  })

  it('online + API error or stale/unavailable feed => SCHEDULED, never OFFLINE', () => {
    // An answer that is in but not live (an HTTP error, a stale or unavailable feed, one saved card failing): the
    // device is online, so the neutral pill. It said OFFLINE before (release review C3), read as "the site is down".
    expect(connectionState({ live: false, pending: false, connectivity: 'online' })).toBe('scheduled')
    expect(connectionState({ live: false, connectivity: 'online' })).not.toBe('offline')
  })

  it('a page without live data claims nothing while online, even while live calls are delayed', () => {
    expect(connectionState({ live: undefined, connectivity: 'online' })).toBeNull()
    expect(connectionState({ live: undefined, connectivity: 'delayed' })).toBeNull()
    expect(connectionState({ live: undefined, connectivity: 'offline' })).toBe('offline')
  })
})

/** The header's state for a page whose board was live, after the given connection events. */
const header = () => connectionState({ live: true, pending: false, connectivity: connectivity() })

describe('the header through the real connection signals (29 Nov 2026: OFFLINE on a desktop that was online)', () => {
  it('online + a /v1 timeout => DELAYED, not OFFLINE', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      (_: unknown, init?: RequestInit) =>
        new Promise((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    )
    const call = trackedFetch(LIVE).catch(() => {})
    await vi.advanceTimersByTimeAsync(LIVE_REQUEST_TIMEOUT_MS)
    await call
    expect(header()).toBe('delayed')
  })

  it("online + the service worker's cached copy => DELAYED", async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { headers: { [SW_CACHE_HEADER]: 'sw' } }))
    await trackedFetch(LIVE)
    expect(header()).toBe('delayed')
  })

  it('online + one fetch TypeError => DELAYED', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')))
    await trackedFetch(LIVE).catch(() => {})
    expect(header()).toBe('delayed')
  })

  it('navigator offline => OFFLINE', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    expect(header()).toBe('offline')
  })

  it('repeated network failures + a failed probe => OFFLINE; the next answer => LIVE', async () => {
    vi.useFakeTimers()
    setNetworkProbe(() => Promise.reject(new TypeError('Failed to fetch')))
    reportOffline()
    await vi.advanceTimersByTimeAsync(OFFLINE_CONFIRM_MS)
    reportOffline()
    await vi.advanceTimersByTimeAsync(0)
    expect(header()).toBe('offline')
    vi.stubGlobal('fetch', async () => new Response('{}'))
    await trackedFetch(LIVE)
    expect(header()).toBe('live')
  })
})
