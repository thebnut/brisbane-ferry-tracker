/**
 * The R6-B1 warm-offline hold suite every app runs: a board loaded online, then held offline for over a minute, must
 * stay an honest offline board the whole time (the offline banner, its timetable rows, no LIVE, no "Live times
 * delayed", never "no saved timetable" while it has rows), and LIVE must return once the network does. With the
 * device still online (a flaky link, lie-fi) the banner is "Live data delayed" instead, and never OFFLINE. A watcher in
 * the page checks every frame and records each violation, so a flip that lasts a moment is caught too.
 */
import { type BrowserContext, expect, type Page, test } from '@playwright/test'
import { goOffline, visibleLiveClaims, waitForServiceWorker } from './offline.ts'

/**
 * The in-page watcher (`stopWatching` returns what it saw). It can start from a page's first frame (an init script,
 * for a reload): LIVE, "Live times delayed" and the other wrong states count from then on, while the banner and rows
 * checks start once the app has rendered its offline banner (a cached page's HTML paints before the app judges it).
 */
function watcher([rows, kind]: [string, 'offline' | 'delayed']) {
  const seen = new Set<string>()
  const w = window as unknown as { __offlineViolations: string[]; __offlineWatch: boolean }
  w.__offlineViolations = []
  w.__offlineWatch = true
  let armed = false
  const note = (what: string) => {
    if (seen.has(what) || seen.size > 40) return
    seen.add(what)
    w.__offlineViolations.push(`${Math.round(performance.now())} ms: ${what}`)
  }
  const visible = (sel: string) =>
    [...document.querySelectorAll<HTMLElement>(sel)].filter((el) => el.checkVisibility())
  const tick = () => {
    if (!w.__offlineWatch) return
    if (document.body) {
      const banner = visible(`[data-banner=${kind}]`).length > 0
      armed ||= banner
      if (armed && !banner) note(`no ${kind} banner`)
      // The device online (lie-fi, a flaky link): never OFFLINE; offline: never "delayed" (29 Nov 2026).
      for (const el of visible(`[data-banner=${kind === 'offline' ? 'delayed' : 'offline'}]`))
        note(`banner ${el.dataset.banner}`)
      if (kind === 'delayed')
        for (const el of visible('[data-connection=offline]')) note(`pill ${el.textContent}`)
      // A board still reading its copies on hand shows a loading state (data-loading), never "no saved timetable".
      if (armed && visible(rows).length === 0 && !visible('[data-loading]').length) note('no rows')
      for (const el of visible('[data-banner=stale],[data-banner=unavailable],[data-banner=reloading]'))
        note(`banner ${el.dataset.banner}`)
      // A live row only counts once the app has rendered: before that a cached page's HTML paints as saved, with its
      // LIVE and GPS claims hidden by the live guard (R2-T7), which the first selector checks.
      for (const el of visible(
        armed
          ? '[data-live-claim],[data-badge=live],[data-badge=gps],[data-status=live]'
          : '[data-live-claim]',
      ))
        note(`live claim ${el.outerHTML.slice(0, 80)}`)
      for (const el of visible('span'))
        if (el.childElementCount === 0 && el.textContent?.trim() === 'LIVE') note('LIVE label')
      const text = document.body.innerText
      for (const bad of [
        'no saved timetable',
        'Live times delayed',
        'No buses due',
        'No trains',
        'No more trains',
        'No ferries',
      ])
        if (text.includes(bad)) note(`text "${bad}"`)
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

const stopWatching = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __offlineViolations: string[]; __offlineWatch: boolean }
    w.__offlineWatch = false
    return w.__offlineViolations
  })

/**
 * Offline as a page can see it on a flaky phone, or with DevTools' "Service Workers → Offline": the service worker's
 * requests fail (it answers from its cache, marked), requests it doesn't handle (alerts, the route manifest) still
 * reach the network, `navigator.onLine` stays true, and `online` fires as the connection flaps. Each of those can
 * clear the connection flag between a cached answer and the board's check (R6-B1). Returns "back online".
 */
async function partialOffline(context: BrowserContext, page: Page): Promise<() => Promise<void>> {
  const handler = (route: import('@playwright/test').Route) =>
    route.request().serviceWorker() ? route.abort('internetdisconnected') : route.fallback()
  await context.route('**/*', handler)
  await flap(page)
  return async () => {
    await page.evaluate(() => clearInterval((window as unknown as { __flap?: number }).__flap))
    await context.unroute('**/*', handler)
    // The connection is back: the browser says so once more (after onReconnect's 1 s refetch throttle).
    await page.waitForTimeout(1_100)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
  }
}

/**
 * Lie-fi (R7-T1): connected to a network that answers nothing. Every request hangs, `navigator.onLine` stays true and
 * no event says otherwise, so only the requests' own timeouts (the page's 8 s; the service worker's 4 s for pages,
 * 10 s for /v1) can tell the page live data isn't coming: DELAYED, never OFFLINE (nothing failed at the network).
 * Back online, the held requests go through and the browser says `online`.
 */
async function lieFi(context: BrowserContext, page: Page): Promise<() => Promise<void>> {
  let holding = true
  const held: import('@playwright/test').Route[] = []
  const handler = (route: import('@playwright/test').Route) => {
    if (holding) held.push(route)
    else void route.fallback().catch(() => {})
  }
  await context.route('**/*', handler)
  return async () => {
    holding = false
    await context.unroute('**/*', handler)
    await Promise.allSettled(held.map((r) => r.fallback()))
    await page.waitForTimeout(1_100)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
  }
}

/** The browser keeps firing `online` as the connection flaps (again after a reload). */
const flap = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __flap?: number }
    w.__flap = window.setInterval(() => window.dispatchEvent(new Event('online')), 3)
  })

/**
 * Makes the page cache's copy of `path` look as if it was saved hours ago (Dev's profile kept /stop/10802 from the
 * night before: "Updated 10:51 pm" at 5 am): every epoch time in the HTML, its loader data included, moves back.
 */
const ageCachedPage = (page: Page, pagesCache: string, hours: number) =>
  page.evaluate(
    async ({ pagesCache, hours }) => {
      const cache = await caches.open(pagesCache)
      let aged = 0
      for (const req of await cache.keys()) {
        if (new URL(req.url).pathname !== location.pathname) continue
        const html = (await (await cache.match(req))?.text()) ?? ''
        const older = html
          .replace(/\b17\d{11}\b/g, (m) => String(Number(m) - hours * 3600_000))
          .replace(/\b17\d{8}\b/g, (m) => String(Number(m) - hours * 3600))
        await cache.put(req, new Response(older, { headers: { 'content-type': 'text/html; charset=utf-8' } }))
        aged++
      }
      return aged
    },
    { pagesCache, hours },
  )

export function offlineHoldSuite({
  path,
  rows,
  pagesCache,
  departures,
  pin,
  prepare,
  holdMs = 65_000,
  label = '',
  lieFi: withLieFi = false,
  bannerWithinMs = 20_000,
}: {
  /** Also run the lie-fi variant (requests hang with navigator.onLine true). */
  lieFi?: boolean
  /** How soon the offline banner must show after an offline reload. */
  bannerWithinMs?: number
  /** Names a variant (e.g. "saved"). */
  label?: string
  /** A board page. */
  path: string
  /** Selector of a departure row. */
  rows: string
  pagesCache: string
  /** Matches the board's polled departures requests (pathname). */
  departures: RegExp
  /** Routes the departures so a row is due (and live while online) at any hour: the apps' tests/upcoming.ts. */
  pin: (context: BrowserContext) => Promise<unknown>
  /** Runs before the first load (saved items and the like). */
  prepare?: (page: Page) => Promise<unknown>
  holdMs?: number
}) {
  const kinds = [
    {
      name: 'offline',
      flaky: false,
      banner: 'offline' as const,
      go: (context: BrowserContext) => goOffline(context),
    },
    // The device online (navigator.onLine true, other requests or the probe getting through): DELAYED, never OFFLINE.
    {
      name: 'flaky (service worker cut off, the page still reaching the network)',
      flaky: true,
      banner: 'delayed' as const,
      go: partialOffline,
    },
    ...(withLieFi
      ? [
          {
            name: 'lie-fi (every request hangs, navigator.onLine stays true)',
            flaky: false,
            banner: 'delayed' as const,
            go: lieFi,
          },
        ]
      : []),
  ]
  test.describe(`R6-B1: a board held offline stays an offline timetable board${label ? ` (${label})` : ''}`, () => {
    for (const kind of kinds)
      for (const reload of [false, true])
        test(`${path}: ${kind.name}${reload ? ", reloaded with last night's page copy," : ''} for over a minute, then LIVE returns`, async ({
          page,
          context,
        }) => {
          test.setTimeout(holdMs + 120_000)
          await prepare?.(page)
          await pin(context)
          // A poll through the service worker, so its cache holds a pinned answer (a row due in 10 minutes). Watched
          // from the first load: a poll can land while the service worker settles, and the next is a poll period
          // (15 s) later. The service worker must have answered it (an answer before it took control isn't cached).
          const polled = page.waitForResponse(
            (r) => departures.test(new URL(r.url()).pathname) && r.fromServiceWorker(),
            { timeout: 60_000 },
          )
          polled.catch(() => {})
          await page.goto(path)
          await waitForServiceWorker(page, pagesCache)
          await polled
          await page.waitForTimeout(1_000)
          await context.unrouteAll({ behavior: 'ignoreErrors' })
          await expect(page.locator(rows).first()).toBeVisible()
          expect(await visibleLiveClaims(page)).not.toEqual([])

          if (reload) expect(await ageCachedPage(page, pagesCache, 6)).toBeGreaterThan(0)
          const goOnline = await kind.go(context, page)
          if (reload) {
            // Dev's sequence: LIVE online, DevTools offline, reload (the service worker serves the old page copy),
            // watched from the reloaded page's first frame.
            await page.addInitScript(watcher, [rows, kind.banner] as [string, 'offline' | 'delayed'])
            await page.reload()
            if (kind.flaky) await flap(page)
            await expect(page.locator(`[data-banner=${kind.banner}]`).first()).toBeVisible({
              timeout: bannerWithinMs,
            })
          } else {
            // Under lie-fi nothing fails: the next poll (up to 15 s away) is abandoned at the page's 8 s timeout (the
            // service worker waits 10 s for /v1 since 29 Nov 2026, so its copy no longer comes first at 4 s).
            await expect(page.locator(`[data-banner=${kind.banner}]`).first()).toBeVisible({
              timeout: 30_000,
            })
            await page.evaluate(watcher, [rows, kind.banner] as [string, 'offline' | 'delayed'])
          }
          await page.waitForTimeout(holdMs)
          expect(await stopWatching(page)).toEqual([])

          await goOnline()
          await pin(context)
          await expect(page.locator('[data-banner=offline],[data-banner=delayed]')).toHaveCount(0, {
            timeout: 10_000,
          })
          // The next pinned poll has a live row (the reconnect refetch may still be unpinned).
          await expect.poll(() => visibleLiveClaims(page), { timeout: 20_000 }).not.toEqual([])
        })
  })
}
