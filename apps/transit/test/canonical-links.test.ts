// @vitest-environment node
/**
 * Internal links are already canonical: a link the Worker would 301 (workers/security.ts canonicalPagePath, e.g. "/ferry"
 * to "/ferry/") costs a hop and splits the page in analytics. Covers the nav constants and each mounted app's home link,
 * which this project builds with the BrisbaneTransit prefixes (modes.config.ts).
 */
import { at as busAt } from '@bft/bus/app/lib/base.ts'
import { at as ferryAt } from '@bft/ferry/app/lib/base.ts'
import { at as trainAt } from '@bft/train/app/lib/base.ts'
import { describe, expect, it } from 'vitest'
import { DESKTOP_TABS, parentOf, TABS } from '../app/components/ModeBar.tsx'
import { stopPageHref } from '../app/lib/hrefs.ts'
import { MODE_BASES, MODE_HOMES } from '../app/lib/modes.ts'
import { NAV as BUS_NAV } from '../app/modes/bus-nav.tsx'
import { NAV as TRAIN_NAV } from '../app/modes/train-nav.tsx'
import { SECTIONS } from '../app/routes/home.tsx'
import { canonicalPagePath } from '../workers/security.ts'

const pathOf = (href: string) => new URL(href, 'https://brisbanetransit.com').pathname

describe('internal links are canonical (no 301 on click)', () => {
  const links: [string, string][] = [
    ...TABS.map((t): [string, string] => [`mode tab ${t.key}`, t.href]),
    ...DESKTOP_TABS.map((t): [string, string] => [`desktop pill ${t.key}`, t.href]),
    ...SECTIONS.map((s): [string, string] => [`home section ${s.title}`, s.href]),
    ...BUS_NAV.map((n): [string, string] => [`bus nav ${n.key}`, n.href]),
    ...TRAIN_NAV.map((n): [string, string] => [`train nav ${n.key}`, n.href]),
    ...Object.entries(MODE_HOMES).map(([m, h]): [string, string] => [`MODE_HOMES.${m}`, h]),
    ['ferry home', ferryAt('/')],
    ['train home', trainAt('/')],
    ['bus home', busAt('/')],
    ['ferry map', ferryAt('/map')],
    ['back link from a station', parentOf('/train/station/central')?.href ?? ''],
    ['back link from a stop', parentOf('/bus/stop/10802')?.href ?? ''],
    ['back link from a terminal', parentOf('/ferry/terminal/bulimba')?.href ?? ''],
    ['unknown ferry terminal', stopPageHref('ferry', 'no-such-terminal')],
  ]

  it.each(links)('%s (%s)', (_, href) => {
    expect(href).toMatch(/^\//)
    expect(canonicalPagePath(pathOf(href))).toBe(pathOf(href))
  })

  it('the mode hubs keep their trailing slash; their sub-pages have none', () => {
    for (const m of ['ferry', 'train', 'bus'] as const) {
      expect(MODE_HOMES[m]).toBe(`${MODE_BASES[m]}/`)
      expect(canonicalPagePath(MODE_BASES[m])).toBe(MODE_HOMES[m])
    }
    expect(ferryAt('/')).toBe('/ferry/')
    expect(trainAt('/stations')).toBe('/train/stations')
    expect(busAt('/stop/10802')).toBe('/bus/stop/10802')
  })
})
