// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  asOfflineCopy,
  asSeed,
  awaitingSeedAnswer,
  dropDeparted,
  isNetworkAnswer,
  isOnline,
  isRetained,
  keepRetained,
  LIVE_REFRESH_MAX_AGE_MS,
  LIVE_REQUEST_TIMEOUT_MS,
  liveState,
  markCacheHits,
  noteCacheCopy,
  pagePending,
  replacesBoard,
  reportOffline,
  reportOnline,
  SW_CACHE_HEADER,
  seedUpdatedAt,
  serverStamp,
  timetableStatus,
  trackedFetch,
  tripAsTimetable,
} from '../src/connectivity.ts'

const NOW = Date.UTC(2026, 9, 18, 11, 0)

afterEach(() => {
  reportOnline()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** A browser-ish global: `window` present and navigator.onLine as given. */
function browser(onLine = true) {
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('navigator', { onLine })
}

describe('liveState (F3/T5/B3/X4)', () => {
  const res = (over: Record<string, unknown> = {}) => ({
    rtState: 'live',
    rtSourceTimestamp: NOW / 1000 - 20,
    generatedAt: NOW - 5_000,
    ...over,
  })
  it('live only while online and the data itself is fresh', () => {
    expect(liveState(res(), { offline: false, nowMs: NOW })).toBeNull()
    expect(liveState(res(), { offline: true, nowMs: NOW })).toBe('offline')
    expect(liveState(undefined, { offline: false, nowMs: NOW })).toBeNull()
  })
  it('judges age on the response itself, not when it was fetched', () => {
    const old = res({ generatedAt: NOW - LIVE_REFRESH_MAX_AGE_MS - 1 })
    expect(liveState(old, { offline: false, nowMs: NOW })).toBe('stale')
    expect(liveState(res({ rtSourceTimestamp: NOW / 1000 - 301 }), { offline: false, nowMs: NOW })).toBe(
      'stale',
    )
    expect(liveState(res({ rtSourceTimestamp: null }), { offline: false, nowMs: NOW })).toBe('stale')
  })
  it('a device clock minutes off never makes a fresh network answer "delayed" (R13-B1)', () => {
    // The server answered at NOW with a 57 s old source; the device's clock reads +/- 5 min, and the answer arrived
    // 2 s after it was generated.
    for (const skew of [5 * 60_000, -5 * 60_000, 61_000]) {
      const device = NOW + skew
      const body = res({ rtSourceTimestamp: NOW / 1000 - 57, generatedAt: NOW, receivedAt: device + 2_000 })
      expect(liveState(body, { offline: false, nowMs: device + 2_000 })).toBeNull()
      // Still judged as it ages on the device: 61 s after it arrived it is stale ...
      expect(liveState(body, { offline: false, nowMs: device + 2_000 + LIVE_REFRESH_MAX_AGE_MS + 1 })).toBe(
        'stale',
      )
    }
    // ... and a source already 290 s old at the server is stale 11 s after it arrived, whatever the device clock.
    const late = res({ rtSourceTimestamp: NOW / 1000 - 290, generatedAt: NOW, receivedAt: NOW - 300_000 })
    expect(liveState(late, { offline: false, nowMs: NOW - 300_000 + 5_000 })).toBeNull()
    expect(liveState(late, { offline: false, nowMs: NOW - 300_000 + 11_000 })).toBe('stale')
  })
  it('a real stall (R14-RT1) still shows delayed: the server says so, or the source is past 5 min', () => {
    const frozen = res({ rtSourceTimestamp: NOW / 1000 - 446, generatedAt: NOW, receivedAt: NOW })
    expect(liveState(frozen, { offline: false, nowMs: NOW })).toBe('stale')
    expect(liveState(res({ rtState: 'stale', receivedAt: NOW }), { offline: false, nowMs: NOW })).toBe(
      'stale',
    )
  })
  it('noteCacheCopy stamps a browser network answer with its arrival, never a cached copy or a server render', () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const server = noteCacheCopy(new Response('{}'), { generatedAt: 1 })
    expect(server).not.toHaveProperty('receivedAt')
    browser()
    // On the device's monotonic clock (deviceNow: navigation start plus the time since).
    vi.spyOn(performance, 'timeOrigin', 'get').mockReturnValue(NOW - 1_000)
    vi.spyOn(performance, 'now').mockReturnValue(1_000)
    expect(noteCacheCopy(new Response('{}'), { generatedAt: 1 })).toMatchObject({ receivedAt: NOW })
    const cached = noteCacheCopy(new Response('{}', { headers: { [SW_CACHE_HEADER]: 'sw' } }), {
      generatedAt: 1,
    })
    expect(cached).not.toHaveProperty('receivedAt')
    expect(noteCacheCopy(new Response('[]'), null)).toBeNull()
  })
  it("passes the API's own state through", () => {
    expect(liveState(res({ rtState: 'reloading' }), { offline: false, nowMs: NOW })).toBe('reloading')
    expect(liveState(res({ rtState: 'unavailable' }), { offline: false, nowMs: NOW })).toBe('unavailable')
    // bft-api answers `stale` for an expired copy whose source is past health's 120 s: never shown as live.
    expect(liveState(res({ rtState: 'stale' }), { offline: false, nowMs: NOW })).toBe('stale')
  })
})

describe('seedUpdatedAt (R27-RT1)', () => {
  it('keeps a live seed fresh and makes any other seed stale at once', () => {
    expect(seedUpdatedAt(null)).toBeUndefined()
    expect(seedUpdatedAt({ generatedAt: 5_000, rtState: 'live' })).toBe(5_000)
    for (const rtState of ['unavailable', 'stale', 'reloading'])
      expect(seedUpdatedAt({ generatedAt: 5_000, rtState })).toBe(0)
  })
})

describe('awaitingSeedAnswer (R32-RT1)', () => {
  const stale = { generatedAt: 5_000, rtState: 'stale' }
  // A non-live seed as its query holds it before the board's own answer (seedUpdatedAt 0, nothing failed).
  const seed = { data: stale, dataUpdatedAt: 0, errorUpdateCount: 0, failureCount: 0 }
  it('a non-live seed waits for its own refetch: pending, whatever its liveState says short of offline', () => {
    for (const state of ['stale', 'unavailable', 'reloading'] as const)
      expect(awaitingSeedAnswer(seed, state)).toBe(true)
    expect(awaitingSeedAnswer(asSeed(stale), 'stale')).toBe(true)
  })
  it('once its own answer arrives the board is judged as usual: live or not', () => {
    // A live own answer (liveState null) and a non-live one: both have a dataUpdatedAt of their own.
    expect(awaitingSeedAnswer({ ...seed, dataUpdatedAt: 6_000 }, null)).toBe(false)
    expect(awaitingSeedAnswer({ ...seed, dataUpdatedAt: 6_000 }, 'stale')).toBe(false)
    expect(awaitingSeedAnswer({ ...seed, dataUpdatedAt: 6_000 }, 'unavailable')).toBe(false)
  })
  it('a failed request ends the wait at once, even while TanStack retries it', () => {
    expect(awaitingSeedAnswer({ ...seed, failureCount: 1 }, 'stale')).toBe(false)
    expect(awaitingSeedAnswer({ ...seed, errorUpdateCount: 1 }, 'stale')).toBe(false)
  })
  it('an offline board never waits: offline browser, a service-worker copy, a cached page (R2-T7, R6-B1)', () => {
    expect(awaitingSeedAnswer(seed, 'offline')).toBe(false)
    // A cached page's seed, live or not: liveState says offline (unconfirmedBefore).
    const cached = liveState(
      { ...stale, rtSourceTimestamp: null },
      { offline: false, nowMs: 10_000, unconfirmedBefore: 5_000 },
    )
    expect(cached).toBe('offline')
    expect(awaitingSeedAnswer(seed, cached)).toBe(false)
  })
  it('a live seed and a board without a seed never wait', () => {
    expect(awaitingSeedAnswer(asSeed({ generatedAt: 5_000, rtState: 'live' }), null)).toBe(false)
    expect(awaitingSeedAnswer(asSeed({ generatedAt: 5_000, rtState: 'live' }), 'stale')).toBe(false)
    expect(awaitingSeedAnswer({ ...seed, data: undefined }, 'stale')).toBe(false)
  })
})

describe('pagePending (R32-RT1, Codex r1)', () => {
  const stale = { generatedAt: 5_000, rtState: 'stale' }
  const q = {
    data: undefined as unknown,
    dataUpdatedAt: 0,
    errorUpdateCount: 0,
    failureCount: 0,
    isError: false,
  }
  const seed = { q: { ...q, data: stale }, state: 'stale' as const }
  const loading = { q, state: null }
  const live = { q: { ...q, data: stale, dataUpdatedAt: 6_000 }, state: null }
  const staleAnswer = { q: { ...q, data: stale, dataUpdatedAt: 6_000 }, state: 'stale' as const }
  const failed = { q: { ...q, isError: true, failureCount: 2, errorUpdateCount: 1 }, state: null }
  const retrying = { q: { ...q, failureCount: 1 }, state: null }
  it('pending while a board waits and every other is waiting or live', () => {
    expect(pagePending([seed])).toBe(true)
    expect(pagePending([loading])).toBe(true)
    expect(pagePending([seed, loading])).toBe(true)
    expect(pagePending([seed, live])).toBe(true)
  })
  it("a waiting board never hides another's failure: an HTTP error, a retry, or an own answer that isn't live", () => {
    // An HTTP error leaves the connection flag online, and liveState(undefined) is null: still a failure.
    expect(pagePending([seed, failed])).toBe(false)
    expect(pagePending([seed, retrying])).toBe(false)
    expect(pagePending([loading, staleAnswer])).toBe(false)
    expect(pagePending([seed, staleAnswer])).toBe(false)
    expect(pagePending([failed])).toBe(false)
    // A board still showing live data from before its latest request failed, or while that request is retried (Codex r2).
    expect(
      pagePending([seed, { ...live, q: { ...live.q, isError: true, failureCount: 2, errorUpdateCount: 1 } }]),
    ).toBe(false)
    expect(pagePending([seed, { ...live, q: { ...live.q, failureCount: 1 } }])).toBe(false)
  })
  it('not pending once every board has answered, or for a page without boards', () => {
    expect(pagePending([live])).toBe(false)
    expect(pagePending([staleAnswer])).toBe(false)
    expect(pagePending([])).toBe(false)
  })
})

describe('dropDeparted', () => {
  const rows = [NOW / 1000 - 90, NOW / 1000 - 30, NOW / 1000 + 60]
  it('keeps a minute of "Departing" while live, nothing past when not', () => {
    expect(dropDeparted(rows, (s) => s, NOW, true)).toEqual(rows.slice(1))
    expect(dropDeparted(rows, (s) => s, NOW, false)).toEqual(rows.slice(2))
  })
})

describe('keepRetained (F-01 fix round 2)', () => {
  const t = NOW / 1000
  const row = (dep: number, o: { status?: string; keepUntil?: number } = {}) => ({
    id: dep,
    status: o.status ?? 'scheduled',
    estDep: null as number | null,
    estArrTo: null as number | null,
    schedDep: dep,
    ...(o.keepUntil != null ? { keepUntil: o.keepUntil } : {}),
  })
  const at = (r: { estDep: number | null; schedDep: number }) => r.estDep ?? r.schedDep

  it('without keepUntil (every bus, train and tram row) filters exactly as dropDeparted', () => {
    const rows = [row(t - 90), row(t - 30), row(t + 60), { ...row(t - 600), status: 'live', estDep: t - 90 }]
    for (const live of [true, false])
      expect(keepRetained(rows, at, NOW, live)).toEqual(dropDeparted(rows, at, NOW, live))
  })
  it('keeps a row past its time while keepUntil is ahead, as "Status unknown" with no estimate', () => {
    const kept = row(t - 25 * 60, { keepUntil: t + 23 * 60 })
    for (const live of [true, false])
      expect(keepRetained([kept], at, NOW, live)).toEqual([
        { ...kept, status: 'unknown', estDep: null, estArrTo: null },
      ])
    // Still ahead of its own time: untouched.
    const ahead = row(t + 60, { keepUntil: t + 48 * 60 })
    expect(keepRetained([ahead], at, NOW, true)).toEqual([ahead])
  })
  it('isRetained: only a row kept past its time (unknown with keepUntil) has no time to plan with', () => {
    expect(isRetained({ status: 'unknown', keepUntil: t })).toBe(true)
    expect(isRetained({ status: 'unknown' })).toBe(false)
    expect(isRetained({ status: 'scheduled', keepUntil: t })).toBe(false)
    expect(isRetained({ status: 'live' })).toBe(false)
  })
  it('drops it once keepUntil has passed too, and never keeps a cancelled or skipped row', () => {
    expect(keepRetained([row(t - 25 * 60, { keepUntil: t - 61 })], at, NOW, true)).toEqual([])
    expect(keepRetained([row(t - 25 * 60, { keepUntil: t - 1 })], at, NOW, false)).toEqual([])
    for (const status of ['cancelled', 'skipped'])
      expect(keepRetained([row(t - 600, { status, keepUntil: t + 600 })], at, NOW, true)).toEqual([])
  })
})

describe('trackedFetch', () => {
  it('SSR (no window) is always online', () => {
    expect(isOnline()).toBe(true)
  })
  it('navigator.onLine false is offline', () => {
    browser(false)
    expect(isOnline()).toBe(false)
  })
  it('a failed request marks offline; the next live /v1 response clears it', async () => {
    browser()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')))
    await expect(trackedFetch('/v1/ferry/stops/1/departures')).rejects.toThrow()
    expect(isOnline()).toBe(false)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
    // A static data file (stale-while-revalidate cache) says nothing about being online.
    await trackedFetch('/data/bus/stops.json')
    expect(isOnline()).toBe(false)
    await trackedFetch('/__fixtures/v1/ferry/stops/1/departures')
    expect(isOnline()).toBe(true)
  })
  it('a response the service worker served from its cache counts as offline', async () => {
    browser()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('{}', { headers: { [SW_CACHE_HEADER]: 'sw' } })),
    )
    await trackedFetch('/v1/train/stops/central/departures')
    expect(isOnline()).toBe(false)
  })
  it('an aborted request is not a connection failure', async () => {
    browser()
    const ctrl = new AbortController()
    ctrl.abort()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError')))
    await expect(trackedFetch('/v1/x', { signal: ctrl.signal })).rejects.toThrow()
    expect(isOnline()).toBe(true)
  })
  it('a live request unanswered for LIVE_REQUEST_TIMEOUT_MS marks offline (lie-fi)', async () => {
    vi.useFakeTimers()
    browser()
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})))
    void trackedFetch('/v1/bus/stops/1/departures')
    expect(isOnline()).toBe(true)
    await vi.advanceTimersByTimeAsync(LIVE_REQUEST_TIMEOUT_MS)
    expect(isOnline()).toBe(false)
  })

  /** A fetch that hangs until its signal aborts, like the browser's (R8-F1: bft-api held requests for minutes). */
  const hangingFetch = () =>
    vi.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        }),
    )

  it('R8-F1: a live request that never answers is abandoned at LIVE_REQUEST_TIMEOUT_MS, so its query settles', async () => {
    vi.useFakeTimers()
    browser()
    const fetch = hangingFetch()
    vi.stubGlobal('fetch', fetch)
    const result = trackedFetch('/v1/ferry/stops/317584/departures?to=317590').catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(LIVE_REQUEST_TIMEOUT_MS - 1)
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const error = await result
    // A network failure (isOfflineFailure, getJson's 'network' kind), not the caller's abort.
    expect(error).toBeInstanceOf(TypeError)
    expect(String(error)).toMatch(/^TypeError: Failed to fetch/)
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(isOnline()).toBe(false)
    // The next answer clears it at once.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"ok":1}')))
    const res = await trackedFetch('/v1/ferry/stops/317584/departures?to=317590')
    expect(await res.json()).toEqual({ ok: 1 })
    expect(isOnline()).toBe(true)
  })

  it('R8-F1: the deadline covers the body too (headers arrive, the body never does)', async () => {
    vi.useFakeTimers()
    browser()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string, init?: RequestInit) => {
        const body = new ReadableStream({
          start(c) {
            init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')))
          },
        })
        return new Response(body, { headers: { 'content-type': 'application/json' } })
      }),
    )
    const result = trackedFetch('/v1/train/stops/central/departures').catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(LIVE_REQUEST_TIMEOUT_MS)
    expect(await result).toBeInstanceOf(TypeError)
    expect(isOnline()).toBe(false)
  })

  it("the caller's abort still reaches the request, and isn't a connection failure", async () => {
    vi.useFakeTimers()
    browser()
    const fetch = hangingFetch()
    vi.stubGlobal('fetch', fetch)
    const ctrl = new AbortController()
    const result = trackedFetch('/v1/bus/stops/1/departures', { signal: ctrl.signal }).catch(
      (e: unknown) => e,
    )
    ctrl.abort()
    expect(((await result) as DOMException).name).toBe('AbortError')
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(LIVE_REQUEST_TIMEOUT_MS)
    expect(isOnline()).toBe(true)
  })

  it('keeps status and headers, and a no-body status works', async () => {
    browser()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('{"e":1}', { status: 503, headers: { 'x-a': '1' } })),
    )
    const res = await trackedFetch('/v1/ferry/stops/1/departures')
    expect([res.status, res.headers.get('x-a'), await res.text()]).toEqual([503, '1', '{"e":1}'])
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })))
    expect((await trackedFetch('/v1/ferry/stops/1/departures')).status).toBe(204)
  })
})

describe('markCacheHits (service worker plugin)', () => {
  it('still works after workbox-build serialises it into sw.js (newlines joined with spaces)', async () => {
    const source = String(markCacheHits.cachedResponseWillBeUsed).replace(/\s*\n\s*/g, ' ')
    const fn = new Function(`return (${source})`)() as typeof markCacheHits.cachedResponseWillBeUsed
    const marked = await fn({ cachedResponse: new Response('x', { status: 200, headers: { a: '1' } }) })
    expect(marked?.headers.get(SW_CACHE_HEADER)).toBe('sw')
    expect(marked?.headers.get('a')).toBe('1')
    expect(await marked?.text()).toBe('x')
    expect(await fn({})).toBeUndefined()
  })
})

describe("dropping live claims keeps what can't be boarded (Codex review)", () => {
  it('only live becomes scheduled', () => {
    expect(['live', 'scheduled', 'cancelled', 'skipped', 'unknown'].map(timetableStatus)).toEqual([
      'scheduled',
      'scheduled',
      'cancelled',
      'skipped',
      'unknown',
    ])
  })
  it('a trip loses its vehicle and estimates', () => {
    const trip = {
      status: 'live',
      vehicle: { id: 'v' },
      stops: [
        { status: 'live', estArr: 1, estDep: 2 },
        { status: 'skipped', estArr: null, estDep: null },
      ],
    }
    expect(tripAsTimetable(trip)).toEqual({
      status: 'scheduled',
      vehicle: null,
      stops: [
        { status: 'scheduled', estArr: null, estDep: null },
        { status: 'skipped', estArr: null, estDep: null },
      ],
    })
  })
})

describe('a board judges its own response, not the connection flag (R6-B1)', () => {
  const body = () => ({ rtState: 'live', rtSourceTimestamp: NOW / 1000, generatedAt: NOW })
  it('a body from the service worker cache is never a network answer, even once the flag says online again', () => {
    browser()
    const cached = noteCacheCopy(new Response('{}', { headers: { [SW_CACHE_HEADER]: 'sw' } }), body())
    reportOffline()
    // Another request (alerts) reaches the network before the board checks.
    reportOnline()
    expect(isOnline()).toBe(true)
    expect(isNetworkAnswer(cached)).toBe(false)
    expect(isNetworkAnswer(noteCacheCopy(new Response('{}'), body()))).toBe(true)
  })
  it('a network body still is not one while the connection is down', () => {
    browser(false)
    expect(isNetworkAnswer(noteCacheCopy(new Response('{}'), body()))).toBe(false)
  })
  it('an offline copy stays offline in liveState whatever the flag says, until replaced', () => {
    const copy = asOfflineCopy(body(), null)
    expect(liveState(copy, { offline: false, nowMs: NOW })).toBe('offline')
    expect(liveState(body(), { offline: false, nowMs: NOW })).toBeNull()
  })
})

describe('replacesBoard compares server times only (release review C2, L4)', () => {
  const at = (generatedAt: number) => ({ generatedAt })
  it('R6-B1: never back to a body older than the server board on screen', () => {
    expect(replacesBoard(at(NOW - 1), at(NOW))).toBe(false)
    expect(replacesBoard(at(NOW), at(NOW))).toBe(true)
    expect(replacesBoard(at(NOW), undefined)).toBe(true)
  })
  it('a board built on the device (device-clock stamp, no server time) never holds an answer back', () => {
    const fast = asOfflineCopy(at(NOW + 5 * 60_000), null)
    expect(serverStamp(fast)).toBeNull()
    expect(replacesBoard(at(NOW), fast)).toBe(true)
  })
  it('an offline copy keeps the server time of the board it replaced, across copies', () => {
    const first = asOfflineCopy(at(NOW + 5 * 60_000), at(NOW - 10_000))
    const second = asOfflineCopy(at(NOW + 6 * 60_000), first)
    expect(serverStamp(second)).toBe(NOW - 10_000)
    expect(replacesBoard(at(NOW - 20_000), second)).toBe(false)
    expect(replacesBoard(at(NOW - 5_000), second)).toBe(true)
  })
  it('a cached copy is never a replacement, whatever its time', () => {
    const cached = noteCacheCopy(new Response('{}', { headers: { [SW_CACHE_HEADER]: 'sw' } }), at(NOW + 1))
    expect(replacesBoard(cached, at(NOW))).toBe(false)
  })
})
