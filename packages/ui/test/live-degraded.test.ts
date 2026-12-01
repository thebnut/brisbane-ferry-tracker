// @vitest-environment jsdom
/**
 * deviceOffline vs liveDegraded (29 Nov 2026): a desktop that was online showed OFFLINE after one slow or failed
 * request. OFFLINE now needs the device to be offline: the browser says so, or network-level failures in a row over
 * OFFLINE_CONFIRM_MS and a failed probe. Everything else that stops live data is DELAYED ('delayed'), and still never
 * LIVE (isOnline stays false until a /v1 answer reaches the network).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  connectivity,
  isDeviceOffline,
  isOnline,
  LIVE_REQUEST_TIMEOUT_MS,
  liveReason,
  MARKS_DATA,
  OFFLINE_CONFIRM_MS,
  onReconnect,
  reportOffline,
  reportOnline,
  SHOWN_REFETCH_MS,
  SW_CACHE_HEADER,
  setNetworkProbe,
  shownState,
  stampNavigation,
  trackedFetch,
  VIA_NETWORK,
} from '../src/connectivity.ts'

const LIVE = '/v1/ferry/stops/319743/departures'
const failing = () => Promise.reject(new TypeError('Failed to fetch'))
/** A fetch that never answers, until its signal aborts it (as the browser does). */
const hanging = (_: unknown, init?: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
  )

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  reportOnline()
  setNetworkProbe(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('online, but live data failing or slow: DELAYED, never OFFLINE', () => {
  it('a /v1 call unanswered after the timeout: delayed (timeout), not offline', async () => {
    vi.stubGlobal('fetch', hanging)
    const call = trackedFetch(LIVE).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(LIVE_REQUEST_TIMEOUT_MS)
    expect(await call).toBeInstanceOf(TypeError)
    expect(connectivity()).toBe('delayed')
    expect(liveReason()).toBe('timeout')
    expect(isDeviceOffline()).toBe(false)
    // Still never LIVE: the live claims read isOnline.
    expect(isOnline()).toBe(false)
    expect(document.documentElement.getAttribute('data-live-reason')).toBe('timeout')
  })

  it("the service worker's cached copy while the browser is online: delayed (sw-cache)", async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { headers: { [SW_CACHE_HEADER]: 'sw' } }))
    await trackedFetch(LIVE)
    expect(connectivity()).toBe('delayed')
    expect(liveReason()).toBe('sw-cache')
    expect(isOnline()).toBe(false)
  })

  it('a single fetch TypeError (ERR_NETWORK_CHANGED after a sleep): delayed (fetch-error)', async () => {
    vi.stubGlobal('fetch', failing)
    await expect(trackedFetch(LIVE)).rejects.toThrow(TypeError)
    expect(connectivity()).toBe('delayed')
    expect(liveReason()).toBe('fetch-error')
    // Even well after it, one failure never makes the device offline.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(isDeviceOffline()).toBe(false)
  })

  it('an HTTP error from the network says the network works: online (the board says SCHEDULED)', async () => {
    reportOffline()
    vi.stubGlobal('fetch', async () => new Response('{"error":"boom"}', { status: 503 }))
    await trackedFetch(LIVE)
    expect(connectivity()).toBe('online')
  })

  it('a failed static file (stop index, geo tile) is never delayed or offline on its own', async () => {
    vi.stubGlobal('fetch', failing)
    await expect(trackedFetch('/data/ferry/stops.json')).rejects.toThrow(TypeError)
    expect(connectivity()).toBe('online')
    expect(isOnline()).toBe(true)
  })

  it('a cancelled request counts for nothing', async () => {
    vi.stubGlobal('fetch', hanging)
    const abort = new AbortController()
    const call = trackedFetch(LIVE, { signal: abort.signal }).catch(() => {})
    abort.abort()
    await call
    expect(connectivity()).toBe('online')
  })

  it("network failures in a row, but the probe gets through: delayed, never offline (the API's down, not the device)", async () => {
    const probe = vi.fn(async () => {})
    setNetworkProbe(probe)
    vi.stubGlobal('fetch', failing)
    await trackedFetch(LIVE).catch(() => {})
    await vi.advanceTimersByTimeAsync(OFFLINE_CONFIRM_MS)
    await trackedFetch(LIVE).catch(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(connectivity()).toBe('delayed')
  })

  it('several boards failing in the same instant send no probe', async () => {
    const probe = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    setNetworkProbe(probe)
    vi.stubGlobal('fetch', failing)
    await Promise.all([1, 2, 3].map(() => trackedFetch(LIVE).catch(() => {})))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(probe).not.toHaveBeenCalled()
    expect(connectivity()).toBe('delayed')
  })

  it('a probe that times out proves nothing: still delayed', async () => {
    setNetworkProbe(
      (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        ),
    )
    reportOffline()
    await vi.advanceTimersByTimeAsync(OFFLINE_CONFIRM_MS)
    reportOffline()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connectivity()).toBe('delayed')
  })
})

describe('the device really offline: OFFLINE', () => {
  it('the browser says it is offline', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    expect(connectivity()).toBe('offline')
    expect(liveReason()).toBe('navigator-offline')
    expect(shownState('offline', connectivity())).toBe('offline')
  })

  it('network failures in a row over several seconds, then a failed probe', async () => {
    const probe = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    setNetworkProbe(probe)
    vi.stubGlobal('fetch', failing)
    await trackedFetch(LIVE).catch(() => {})
    expect(connectivity()).toBe('delayed')
    await vi.advanceTimersByTimeAsync(OFFLINE_CONFIRM_MS)
    await trackedFetch(LIVE).catch(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(connectivity()).toBe('offline')
    expect(liveReason()).toBe('confirmed-offline')
  })

  it('recovers at the next /v1 answer from the network', async () => {
    setNetworkProbe(() => Promise.reject(new TypeError('Failed to fetch')))
    reportOffline()
    await vi.advanceTimersByTimeAsync(OFFLINE_CONFIRM_MS)
    reportOffline('sw-cache')
    await vi.advanceTimersByTimeAsync(0)
    expect(connectivity()).toBe('offline')
    vi.stubGlobal('fetch', async () => new Response('{}'))
    await trackedFetch(LIVE)
    expect(connectivity()).toBe('online')
    expect(isOnline()).toBe(true)
    expect(document.documentElement.hasAttribute('data-live-reason')).toBe(false)
  })

  it('confirmed offline, then the network returns with no event while /v1 still times out: back to DELAYED (Codex r1)', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    let up = false
    const probe = vi.fn(() => (up ? Promise.resolve() : Promise.reject(new TypeError('Failed to fetch'))))
    setNetworkProbe(probe)
    reportOffline()
    await vi.advanceTimersByTimeAsync(OFFLINE_CONFIRM_MS)
    reportOffline()
    await vi.advanceTimersByTimeAsync(0)
    expect(connectivity()).toBe('offline')
    // Still down: it keeps asking, backing off (2.5 s, then 5 s).
    await vi.advanceTimersByTimeAsync(2_500)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(connectivity()).toBe('offline')
    // The network is back, /v1 still failing (a timeout): the next probe gets through.
    up = true
    reportOffline('timeout')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(probe).toHaveBeenCalledTimes(3)
    expect(connectivity()).toBe('delayed')
    expect(isOnline()).toBe(false)
    // And it stops asking.
    await vi.advanceTimersByTimeAsync(120_000)
    expect(probe).toHaveBeenCalledTimes(3)
  })

  it("an answer that arrives while the probe is out wins over the probe's failure", async () => {
    let fail: (e: unknown) => void = () => {}
    setNetworkProbe(() => new Promise((_, reject) => (fail = reject)))
    reportOffline()
    await vi.advanceTimersByTimeAsync(OFFLINE_CONFIRM_MS)
    reportOffline()
    reportOnline()
    fail(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(0)
    expect(connectivity()).toBe('online')
  })
})

describe('shownState: what a board says for its LiveState', () => {
  it("'offline' (a timetable copy) only reads OFFLINE while the device is offline", () => {
    expect(shownState('offline', 'offline')).toBe('offline')
    expect(shownState('offline', 'delayed')).toBe('delayed')
    expect(shownState('offline', 'online')).toBe('delayed')
    expect(shownState('stale', 'delayed')).toBe('stale')
    expect(shownState(null, 'offline')).toBeNull()
  })
})

describe('recovery: retries on visibility and focus', () => {
  it('shown again or focused while delayed refetches at once; a healthy page only after a poll without answers', () => {
    const back = vi.fn()
    const off = onReconnect(back)
    reportOffline('timeout')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(back).toHaveBeenCalledTimes(1)
    // A call got through: the other boards ask again (coalesced into the 1 s window).
    reportOnline()
    vi.advanceTimersByTime(2_000)
    expect(back).toHaveBeenCalledTimes(2)
    // Healthy, a fresh answer: focus doesn't refetch.
    window.dispatchEvent(new Event('focus'))
    expect(back).toHaveBeenCalledTimes(2)
    // Back from a sleep, the window focused with no answer for a poll's length: refetch at once.
    vi.advanceTimersByTime(SHOWN_REFETCH_MS)
    window.dispatchEvent(new Event('focus'))
    expect(back).toHaveBeenCalledTimes(3)
    off()
  })
})

describe('a client navigation while the service worker answers late (marksCopies): never offline', () => {
  /** A service worker that answers the marksCopies question after `ms` (or never). */
  function lateWorker(ms: number | null) {
    const worker = {
      postMessage: (_: unknown, [port]: [MessagePort]) => {
        if (ms != null) setTimeout(() => port.postMessage(MARKS_DATA), ms)
      },
    } as unknown as ServiceWorker
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: worker } })
  }
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })

  it('no answer in time: the data is a timetable copy and live data is delayed, then clears when it answers', async () => {
    vi.useRealTimers()
    lateWorker(1_300)
    const back = vi.fn()
    const off = onReconnect(back)
    const live = { generatedAt: 1, rtState: 'live' } as { generatedAt: number; offline?: boolean }
    await stampNavigation(null, async () => ({ route: { type: 'data', result: { via: VIA_NETWORK, live } } }))
    expect(live.offline).toBe(true)
    expect(connectivity()).toBe('delayed')
    expect(liveReason()).toBe('untrusted-nav')
    expect(isDeviceOffline()).toBe(false)
    await vi.waitFor(() => expect(connectivity()).toBe('online'), { timeout: 2_000 })
    // The boards ask again at once (onReconnect), so network answers replace the copies.
    expect(back).toHaveBeenCalled()
    // The copy itself is never re-stamped as live.
    expect(live.offline).toBe(true)
    off()
  })

  it("the worker's late answer never clears a transport failure (Codex r1)", async () => {
    vi.useRealTimers()
    lateWorker(1_200)
    reportOffline('fetch-error')
    const live = { generatedAt: 1, rtState: 'live' } as { generatedAt: number; offline?: boolean }
    await stampNavigation(null, async () => ({ route: { type: 'data', result: { via: VIA_NETWORK, live } } }))
    expect(connectivity()).toBe('delayed')
    expect(live.offline).toBe(true)
    await new Promise((r) => setTimeout(r, 1_500))
    // The worker has answered: the navigation's own doubt is gone, the failed call's isn't. Still never LIVE.
    expect(liveReason()).toBe('fetch-error')
    expect(connectivity()).toBe('delayed')
    expect(isOnline()).toBe(false)
  })
})
