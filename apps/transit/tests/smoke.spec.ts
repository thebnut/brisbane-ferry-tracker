import { gzipSync } from 'node:zlib'
import { expect, type Page, test } from '@playwright/test'
import { stableInline } from './first-load.ts'
import { pinUpcoming } from './upcoming.ts'

const watchErrors = (page: Page) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    // Map tiles can fail offline. (Empty geohash cells are empty tiles, not 404s, since smoke test X2.)
    if (m.type() === 'error' && !/openfreemap|tiles|Failed to load resource/i.test(m.text()))
      errors.push(m.text())
  })
  return errors
}

const CBD = '/nearby?lat=-27.4717&lon=153.0206'

test('My Transit (/saved): transit emblem, Ask box, Mode Tabs with My Transit first', async ({
  page,
  isMobile,
}) => {
  const errors = watchErrors(page)
  await page.goto('/saved')
  await expect(page.getByRole('link', { name: 'BrisbaneTransit, home' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Ask' })).toBeVisible()
  await expect(page.getByText('Nothing in My Transit yet')).toBeVisible()
  const tabs = page.getByRole('navigation', { name: 'Modes' }).filter({ visible: true })
  const labels = (await tabs.getByRole('link').allInnerTexts()).map((t) => t.trim())
  // Phone and desktop share one order; desktop's header (THE-118 PR 2) adds Alerts on the right, before LIVE and the gear.
  expect(labels).toEqual(['My Transit', 'Nearby', 'Ferry', 'Train', 'Bus'])
  if (!isMobile) {
    const box = async (l: ReturnType<typeof tabs.getByRole>) =>
      (await l.boundingBox()) as { x: number; width: number }
    const header = page.locator('header')
    const bus = await box(tabs.getByRole('link', { name: 'Bus', exact: true }))
    const alerts = await box(header.getByRole('link', { name: 'Alerts', exact: true }))
    const gear = await box(header.getByRole('button', { name: 'Settings' }))
    expect(alerts.x).toBeGreaterThan(bus.x + bus.width + 100)
    expect(gear.x).toBeGreaterThan(alerts.x + alerts.width)
  }
  expect(errors).toEqual([])
})

test('the landing page (/): indexable head, a way into every tab, no tab marked current', async ({
  page,
}) => {
  const errors = watchErrors(page)
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Live Brisbane ferry, train and bus departures',
  )
  // The page's own: a non-production deploy (this one) adds its deploy-wide noindex, marked apart.
  await expect(page.locator('head meta[name="robots"]:not([data-deploy-noindex])')).toHaveCount(0)
  await expect(page.locator('head link[rel="canonical"]')).toHaveAttribute('href', /\/$/)
  const sections = page.getByRole('navigation', { name: 'BrisbaneTransit sections' })
  for (const [name, href] of [
    ['Ferry', '/ferry/'],
    ['Train', '/train/'],
    ['Bus', '/bus/'],
    ['Nearby', '/nearby'],
    ['My Transit', '/saved'],
  ] as const)
    await expect(sections.getByRole('link', { name: new RegExp(`^${name}`) })).toHaveAttribute('href', href)
  const tabs = page.getByRole('navigation', { name: 'Modes' }).filter({ visible: true })
  await expect(tabs.locator('[aria-current="page"]')).toHaveCount(0)
  // Nothing saved on this device: no My Transit entry at the top.
  await expect(page.locator('[data-saved-entry]')).toHaveCount(0)
  await tabs.getByRole('link', { name: 'My Transit' }).click()
  await expect(page).toHaveURL(/\/saved$/)
  await expect(page.getByText('Nothing in My Transit yet')).toBeVisible()
  expect(errors).toEqual([])
})

test('the landing page: a device with saved stops gets a clear way to My Transit', async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      'bft-bus-saved',
      JSON.stringify([{ id: '10802', name: 'Cultural Centre, platform 1' }]),
    ),
  )
  await page.goto('/')
  const entry = page.locator('[data-saved-entry]')
  await expect(entry).toHaveText(/My Transit: your saved stops/)
  await entry.click()
  await expect(page).toHaveURL(/\/saved$/)
})

test('each mode tab shows its app’s pages under the one BrisbaneTransit header', async ({ page }) => {
  const errors = watchErrors(page)
  await page.goto('/saved')
  const tabs = page.getByRole('navigation', { name: 'Modes' }).filter({ visible: true })
  for (const [tab, lockup, path] of [
    ['Bus', 'BrisbaneBus Departure Boards, home', '/bus/'],
    ['Train', 'BrisbaneTrain Departure Boards, home', '/train/'],
    ['Ferry', 'BrisbaneFerry Departure Boards, home', '/ferry/'],
  ] as const) {
    await tabs.getByRole('link', { name: tab }).click()
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    // THE-118 PR 2: the app's own lockup is gone; the transit emblem leads the one header on a mode home.
    await expect(page.locator('header')).toHaveCount(1)
    await expect(page.getByRole('link', { name: 'BrisbaneTransit, home' })).toBeVisible()
    await expect(page.getByRole('link', { name: lockup })).toHaveCount(0)
    await expect(tabs.getByRole('link', { name: tab })).toHaveAttribute('aria-current', 'page')
  }
  expect(errors).toEqual([])
})

test("bus stop page: server-rendered rows, links stay inside the Bus tab, canonical is this site's page (P6)", async ({
  request,
}) => {
  const res = await request.get('/bus/stop/10802')
  expect(res.status()).toBe(200)
  const html = await res.text()
  expect(html.match(/data-testid="departure"/g)?.length ?? 0).toBeGreaterThanOrEqual(10)
  expect(html).toContain(
    'rel="canonical" href="https://bft-transit.brisbanetransit.workers.dev/bus/stop/10802"',
  )
  expect(html).toContain('href="/bus/route/')
  expect(html).not.toMatch(/href="\/route\//)
  // No section bar inside BrisbaneTransit (THE-118 PR 3): the Mode Tabs are the only nav.
  expect(html).not.toContain('aria-label="Bus sections"')
})

test('train board inside the Train tab opens a service and comes back', async ({ page }) => {
  const errors = watchErrors(page)
  await page.goto('/train/station/roma-street?to=indooroopilly')
  await expect(page.locator('header')).toHaveCount(1)
  await expect(page.getByRole('link', { name: 'BrisbaneTrain Departure Boards, home' })).toHaveCount(0)
  const first = page.locator('a[href^="/train/trip/"]').first()
  await first.click()
  await expect(page).toHaveURL(/\/train\/trip\//)
  await expect(page.locator('[data-trip-summary]')).toBeVisible()
  // The way back: the trip page's link to the board, or beside the board on desktop (THE-118 PR 7) its ✕.
  await expect(
    page
      .getByRole('link', { name: /Roma Street/ })
      .or(page.getByRole('button', { name: 'Close trip details' }))
      .first(),
  ).toBeVisible()
  expect(errors).toEqual([])
})

test('Around you: all three modes grouped with pin shapes, sorted in < 100 ms', async ({ page, context }) => {
  const errors = watchErrors(page)
  // A departure due within the hour at any time of day (the rows are fetched in the browser).
  await pinUpcoming(context)
  await page.goto(CBD)
  const timing = page.locator('[data-nearby-ms]')
  await expect(timing).toBeVisible()
  const ms = Number(await timing.getAttribute('data-nearby-ms'))
  test.info().annotations.push({ type: 'nearby-ms', description: String(ms) })
  expect(ms).toBeLessThan(100)
  for (const m of ['Ferry', 'Train', 'Bus'])
    await expect(page.getByRole('heading', { name: m, exact: true })).toBeVisible()
  await expect(page.locator('main [data-pin="ferry"]').first()).toBeVisible()
  await expect(page.locator('main [data-pin="train"]').first()).toBeVisible()
  await expect(page.locator('main [data-pin="bus"]').first()).toBeVisible()
  // Next departures load for the stops.
  await expect(page.locator('main [data-stop] >> text=/in \\d+ mins?|Departing/').first()).toBeVisible()
  // Mode chip filter.
  await page.getByRole('button', { name: /^Train/ }).click()
  await expect(page.getByRole('heading', { name: 'Bus', exact: true })).toHaveCount(0)
  expect(errors).toEqual([])
})

test('Around you without location: explains first, then "Use a stop" works', async ({ page }) => {
  await page.goto('/nearby')
  await expect(page.getByRole('button', { name: 'Use my location' })).toBeVisible()
  await page.getByRole('button', { name: 'Use a stop' }).click()
  await page.getByRole('searchbox', { name: /Stop, station or terminal/ }).fill('Central')
  await page
    .getByRole('button', { name: /Central station/ })
    .first()
    .click()
  await expect(page.getByRole('heading', { name: /Around Central station/ })).toBeVisible()
  await expect(page.locator('[data-nearby-ms]')).toBeVisible()
})

test('Around you with location permission granted locates straight away', async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL,
    permissions: ['geolocation'],
    geolocation: { latitude: -27.4717, longitude: 153.0206 },
  })
  const page = await context.newPage()
  await page.goto('/nearby')
  await expect(page.locator('[data-nearby-ms]')).toBeVisible()
  await context.close()
})

test('merged alerts filter by mode chips', async ({ page }) => {
  await page.goto('/alerts')
  await expect(page.getByRole('heading', { name: 'Service alerts' })).toBeVisible()
  const cards = page.locator('article[data-mode]')
  const all = await cards.count()
  expect(all).toBeGreaterThan(1)
  await page.getByRole('button', { name: /^Train/ }).click()
  const train = await cards.count()
  expect(train).toBeLessThan(all)
  for (const m of await cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-mode'))))
    expect(['train', 'all']).toContain(m)
})

test('Ask box answers with shared departure cards and explains an AI limit', async ({ page }) => {
  await page.goto('/saved?fixtures=1')
  const ask = page.getByRole('textbox', { name: 'Ask' })
  await ask.fill('next train from Bowen Hills to the airport')
  await ask.press('Enter')
  await expect(page.getByText(/From Bowen Hills station/)).toBeVisible()
  await expect(page.locator('[data-highlighted]').first()).toContainText('7:58 pm')
  await ask.fill('next bus from nowhere #reason:budget_exhausted')
  await ask.press('Enter')
  await expect(page.locator('[data-ask-notice]')).toContainText("month's budget")
})

test('My Transit mixes every mode and works offline as "Offline · scheduled"', async ({ page, context }) => {
  // Saved cards fetch after hydration, so every card's first service is pinned 10 minutes out (any hour).
  await pinUpcoming(context)
  await page.addInitScript(() => {
    localStorage.setItem(
      'bft-bus-saved',
      JSON.stringify([{ id: '10802', name: 'Cultural Centre station, platform 1' }]),
    )
    localStorage.setItem(
      'bft-train-favourites',
      JSON.stringify([{ from: 'roma-street', to: 'indooroopilly' }]),
    )
    // A remembered pair: it becomes the ferry favourite (THE-118).
    localStorage.setItem('brisbane-ferry-remember-selection', 'true')
    localStorage.setItem(
      'brisbane-ferry-selected-stops',
      JSON.stringify({
        outbound: { id: '317584', name: 'Bulimba' },
        inbound: { id: '317590', name: 'Riverside' },
      }),
    )
  })
  await page.goto('/saved')
  await expect(page.getByText('3 saved · all modes')).toBeVisible()
  const cards = page.locator('main a').filter({ hasText: /→|platform 1/ })
  for (const name of [
    /Ferry.*Bulimba → Riverside/,
    /Train.*Roma Street → Indooroopilly/,
    /Bus.*Cultural Centre station, platform 1/,
  ])
    await expect(page.getByRole('link', { name })).toBeVisible()
  await expect(cards.getByText('LIVE').first()).toBeVisible()
  await expect(page.getByText(/in \d+ mins?/).first()).toBeVisible()
  await context.setOffline(true)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(page.getByText(/You're offline|Offline/).first()).toBeVisible()
  await expect(page.getByRole('link', { name: /Cultural Centre station, platform 1/ })).toBeVisible()
  // Timetable only: no LIVE badge, but still departure times.
  await expect(cards.getByText('LIVE')).toHaveCount(0)
  await expect(cards.getByText(/\d:\d\d (am|pm)/).first()).toBeVisible()
  await context.setOffline(false)
})

/**
 * Budgets: the transit pages ≤ 150 KB gz. A mode page is the standalone app's own page (measured standalone, 18 Oct:
 * ferry home 139.8, train home 149.2, bus home 143.6, bus stop 144.5 KB) plus the Mode Tabs shell, held to
 * standalone + 10 KB.
 */
const BUDGET_KB: Record<string, number> = {
  // +0.05 (25 Oct 2026, P-3167c11-O1/H1): the home reports its header claim per card like the mode homes, failures
  // included (+80 B gz in its route chunk; develop measured worst 153,554 B, this 153,634 B). External JS unchanged.
  // The landing page (release 24): no live data, so well under the transit pages' budget.
  '/': 150,
  // My Transit, the home page before release 24: its budget moved with it. +0.05 (2 Nov 2026, release 24): the route
  // manifest carries one more route (develop measured worst 153,636 B, this 153,676 B). External JS unchanged.
  // +0.15 (19 Nov 2026, OFFLINE pill fix): saved cards say why they failed (a stop the timetable no longer has, read
  // from the 404's body, or live times unavailable) and the header has a SCHEDULED state (develop c182cb7 measured
  // worst 153,675 B, this 153,834 B). External JS unchanged.
  // +0.1 (20 Nov 2026, journey planner): the route manifest every page carries lists ferry home's new modules, and the
  // shared board header has its "Every ferry leaving here" line (develop a92682f measured worst 153,834 B, this
  // 153,913 B). External JS unchanged.
  // +1 (29 Nov 2026, DELAYED state): every page carries the split connection signals (device offline vs live data
  // delayed, the confirming probe, the reason on <html>) and the DELAYED pill, status line and banner (this branch
  // measured worst 154,855 B). External JS unchanged.
  '/saved': 150 + 0.05 + 0.05 + 0.15 + 0.1 + 1,
  // +0.35 (29 Nov 2026, DELAYED state): every page carries the split connection signals (device offline vs live data
  // delayed, the confirming probe, the reason on <html>) and the DELAYED pill, status line and banner (this branch
  // measured worst 153,855 B). External JS unchanged.
  '/nearby': 150 + 0.35,
  // +0.05 (19 Nov 2026, OFFLINE pill fix): the same shared code as /ferry's note (develop c182cb7 measured worst
  // 153,463 B, this 153,596 B: 4 B under, too close for the hour-to-hour spread).
  // +0.05 (20 Nov 2026, journey planner): the same as /saved's (develop a92682f measured worst 153,596 B, this
  // 153,670 B).
  // +0.95 (29 Nov 2026, DELAYED state): every page carries the split connection signals (device offline vs live data
  // delayed, the confirming probe, the reason on <html>) and the DELAYED pill, status line and banner (this branch
  // measured worst 154,571 B). External JS unchanged.
  '/alerts': 150 + 0.05 + 0.05 + 0.95,
  // +0.05 (19 Oct 2026): measured worst 153,416 B at 08:00 AEST (fixtures pinned, nonce and renderedAt normalised). Worst-case SSR loader data,
  // external JS unchanged; the old value only passed at quieter hours.
  // +0.15 (19 Nov 2026, OFFLINE pill fix): the shared chunk carries the saved cards' failure lines (a 404's body read
  // for "unknown stop") and the SCHEDULED state (develop c182cb7 measured worst 153,402 B, this 153,561 B). External JS
  // unchanged.
  // +2.7 (20 Nov 2026, journey planner): the "Where are you going?" card (From, To, swap, Popular, the answer) is in
  // the server HTML so the page doesn't move as it hydrates, with the bundled-terminal planning (direct, one change,
  // nearest start). Its sheets, the landmarks and the change-at times load on demand. It replaced the "Find a terminal"
  // search (develop a92682f measured worst 153,561 B, this 156,240 B). External JS unchanged.
  // +0.25 (20 Nov 2026, Train's journey planner): the planner card is shared with the Train home, so it is its own
  // chunk (this branch's ferry PR measured worst 156,300 B, this 156,546 B).
  // +0.9 (29 Nov 2026, DELAYED state): every page carries the split connection signals (device offline vs live data
  // delayed, the confirming probe, the reason on <html>) and the DELAYED pill, status line and banner (this branch
  // measured worst 157,415 B). External JS unchanged.
  '/ferry': 139.8 + 10 + 0.05 + 0.15 + 2.7 + 0.25 + 0.9,
  // +1.75 (20 Nov 2026, journey planner): the "Where are you going?" card in the server HTML (From, To, swap, Popular,
  // the answer with "Change at …") and the station planning over the bundled stopping patterns, replacing the "Find a
  // station" search. Its sheets and the landmarks load on demand (the ferry PR measured worst 161,853 B, this
  // 164,663 B). External JS unchanged.
  // +0.85 (29 Nov 2026, DELAYED state): every page carries the split connection signals (device offline vs live data
  // delayed, the confirming probe, the reason on <html>) and the DELAYED pill, status line and banner (this branch
  // measured worst 165,556 B). External JS unchanged.
  '/train': 149.2 + 10 + 1.75 + 0.85,
  // +3 (#70, R7): the bus boards' elements moved to their own chunk (@bft/ui/bus), which takes about 3 KB gz off
  // every other page but costs the Bus pages about 1 KB in separate compression, plus R7's shared offline code.
  // +0.25 (29 Nov 2026, DELAYED state): every page carries the split connection signals (device offline vs live data
  // delayed, the confirming probe, the reason on <html>) and the DELAYED pill, status line and banner (this branch
  // measured worst 160,512 B). External JS unchanged.
  '/bus': 143.6 + 13 + 0.25,
  // +0.1 (19 Oct 2026): measured worst 161,345 B at 22:00 AEST (fixtures pinned, nonce and renderedAt normalised). Worst-case SSR loader data,
  // external JS unchanged; the old value only passed at quieter hours.
  // +0.25 (29 Nov 2026, DELAYED state): every page carries the split connection signals (device offline vs live data
  // delayed, the confirming probe, the reason on <html>) and the DELAYED pill, status line and banner (this branch
  // measured worst 161,526 B). External JS unchanged.
  '/bus/stop/10802': 144.5 + 13 + 0.1 + 0.25,
}

/**
 * The inline part of first load (SSR loader data) depends on the clock: more departures at peak. So the pages are
 * measured with the fixtures pinned (`?fixtureNow=`, fixture mode only) at every hour of one fixed service day, and
 * each page must fit its budget at its worst hour, not at whatever time the suite happens to run. What remains is
 * at most ~4 B: React Router's stream reuses one value for the root's and the page's renderedAt when both loaders read
 * the clock in the same millisecond, which changes the encoding slightly.
 */
const DAY_START_MS = Date.UTC(2026, 9, 19, 14) // 00:00 AEST, Tuesday 20 October 2026
const HOURS = Array.from({ length: 24 }, (_, h) => DAY_START_MS + h * 3_600_000)
test('first-load JS within budget on every top-level page; MapLibre is never on it', async ({ request }) => {
  // First load = the scripts the server HTML itself references (entry, modulepreloads, inline); chunks a page imports
  // lazily after hydration (maps, the ferry stop selector, the Ask answer) are not on it. Hashed assets are measured
  // once each.
  const assetBytes = new Map<string, number>()
  for (const [path, kb] of Object.entries(BUDGET_KB)) {
    let worst = { bytes: 0, at: 0 }
    for (const at of HOURS) {
      const res = await request.get(`${path}?fixtureNow=${at}`)
      expect(res.status(), path).toBe(200)
      const html = await res.text()
      const urls = [
        ...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1] as string)),
      ]
      expect(
        urls.some((u) => /maplibre|MapView/i.test(u)),
        path,
      ).toBe(false)
      const nonce = /'nonce-([^']+)'/.exec(res.headers()['content-security-policy'] ?? '')?.[1]
      let bytes = gzipSync(stableInline(html, nonce, at)).length
      for (const u of urls) {
        if (!assetBytes.has(u)) assetBytes.set(u, gzipSync(await (await request.get(u)).body()).length)
        bytes += assetBytes.get(u) as number
      }
      if (bytes > worst.bytes) worst = { bytes, at }
    }
    const hour = new Date(worst.at + 10 * 3_600_000).getUTCHours()
    test.info().annotations.push({
      type: `first-load ${path}`,
      description: `${(worst.bytes / 1024).toFixed(2)} KB gz (${worst.bytes} B) at its worst hour, ${hour}:00 AEST`,
    })
    expect(worst.bytes, `${path} at ${hour}:00 AEST`).toBeLessThan(kb * 1024)
  }
})
