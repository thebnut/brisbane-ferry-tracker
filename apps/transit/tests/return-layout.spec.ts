/**
 * The desktop return-journey layout (29 Nov 2026). With a "To", at 1024 px and wider, the route card is a thin bar
 * across the full width, and below it the outbound and return boards sit side by side, equal widths, matching
 * headings, their tops aligned (within 2 px), both scrolling with the page. An open trip takes the return board's
 * column. Phones keep their layout: the bar, then the outbound board, one column. Fixture rows only: no time of day
 * is asserted.
 */
import { expect, type Locator, type Page, test } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

const onlyIn = (project: string) =>
  test.beforeEach(() =>
    test.skip(test.info().project.name !== project, `the ${project} project runs this size`),
  )

const BOARDS = [
  {
    mode: 'ferry',
    url: '/ferry/terminal/bretts-wharf?to=hawthorne',
    out: 'Bretts Wharf → Hawthorne',
    back: 'Hawthorne → Bretts Wharf',
  },
  {
    mode: 'train',
    url: '/train/station/roma-street?to=indooroopilly',
    out: 'Roma Street → Indooroopilly',
    back: 'Indooroopilly → Roma Street',
  },
] as const

const bar = (page: Page) => page.locator('[data-board-header]')
const outBoard = (page: Page) => page.locator('[data-board-column] > [data-board]')
const backBoard = (page: Page) => page.locator('[data-panel] [data-board]').first()
const box = async (l: Locator) => {
  const b = await l.boundingBox()
  if (!b) throw new Error('not laid out')
  return b
}

async function open(page: Page, url: string) {
  await page.goto(url)
  await expect(outBoard(page).locator('a[href*="/trip/"]').first()).toBeVisible()
}

test.describe('desktop: route bar across the top, the two boards side by side', () => {
  onlyIn('desktop')
  for (const size of [
    { width: 1280, height: 800 },
    { width: 1440, height: 900 },
  ])
    for (const b of BOARDS)
      test(`${b.mode} at ${size.width} px`, async ({ page }) => {
        await page.setViewportSize(size)
        await open(page, b.url)
        await expect(backBoard(page).locator('a[href*="/trip/"]').first()).toBeVisible()
        const [r, o, k] = await Promise.all([box(bar(page)), box(outBoard(page)), box(backBoard(page))])
        // Side by side, tops aligned.
        expect(Math.abs(o.y - k.y)).toBeLessThanOrEqual(2)
        expect(k.x).toBeGreaterThan(o.x + o.width)
        // Equal widths (or close).
        expect(Math.abs(o.width - k.width)).toBeLessThanOrEqual(2)
        // The bar spans both columns, above them, and is thin (two rows at most).
        expect(Math.abs(r.x - o.x)).toBeLessThanOrEqual(2)
        expect(Math.abs(r.x + r.width - (k.x + k.width))).toBeLessThanOrEqual(2)
        expect(r.y + r.height).toBeLessThanOrEqual(o.y)
        expect(r.height).toBeLessThan(140)
        // Matching headings.
        await expect(outBoard(page).getByRole('heading', { name: b.out, exact: true })).toBeVisible()
        await expect(backBoard(page).getByRole('heading', { name: b.back, exact: true })).toBeVisible()
        // Both scroll with the page: still aligned after a scroll.
        await page.mouse.wheel(0, 400)
        await expect
          .poll(async () => Math.abs((await box(outBoard(page))).y - (await box(backBoard(page))).y))
          .toBeLessThanOrEqual(2)
      })

  test('an open trip takes the return board’s column; the bar stays on top', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await open(page, BOARDS[0].url)
    await outBoard(page).locator('a[href*="/trip/"]').first().click()
    const panel = page.locator('[data-panel]')
    await expect(panel.locator('[data-trip-panel]')).toBeVisible()
    await expect(panel).toHaveAttribute('data-open', '')
    const [r, o, p] = await Promise.all([box(bar(page)), box(outBoard(page)), box(panel)])
    expect(p.x).toBeGreaterThan(o.x + o.width)
    expect(r.y + r.height).toBeLessThanOrEqual(p.y)
    expect(Math.abs(r.x + r.width - (p.x + p.width))).toBeLessThanOrEqual(2)
  })

  test('without a "To" the board keeps its column and the map panel', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/ferry/terminal/bretts-wharf')
    await expect(outBoard(page).locator('a[href*="/trip/"]').first()).toBeVisible()
    const [r, o, p] = await Promise.all([
      box(bar(page)),
      box(outBoard(page)),
      box(page.locator('[data-panel]')),
    ])
    // The card sits in the board's column, the panel beside both.
    expect(Math.abs(r.width - o.width)).toBeLessThanOrEqual(2)
    expect(p.x).toBeGreaterThan(r.x + r.width)
  })
})

test.describe('phone (390 px): unchanged, the bar then the outbound board, one column', () => {
  onlyIn('phone')
  for (const b of BOARDS)
    test(b.mode, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 })
      await open(page, b.url)
      const [r, o] = await Promise.all([box(bar(page)), box(outBoard(page))])
      expect(r.y + r.height).toBeLessThanOrEqual(o.y)
      expect(Math.abs(r.width - o.width)).toBeLessThanOrEqual(2)
      await expect(page.locator('[data-panel]')).toBeHidden()
      // DOM order: the bar, then the outbound board, in the board column; its desktop heading stays hidden.
      expect(
        await page.evaluate(() => {
          const col = document.querySelector('[data-board-column]')
          const kids = [...(col?.children ?? [])]
          const h = kids.findIndex((e) => e.matches('[data-board-header]'))
          const o = kids.findIndex((e) => e.matches('[data-board]'))
          return h === 0 && o > h
        }),
      ).toBe(true)
      await expect(outBoard(page).getByRole('heading', { name: b.out, exact: true })).toBeHidden()
      // The route card is the stacked card, not the bar: From above To.
      const [from, to] = await Promise.all([
        box(page.locator('[data-trip-place="from"]')),
        box(page.locator('[data-trip-place="to"]')),
      ])
      expect(to.y).toBeGreaterThan(from.y + from.height - 1)
    })
})
