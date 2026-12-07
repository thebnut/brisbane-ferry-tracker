// @vitest-environment node
/**
 * The mounted mode pages' search snippets inside BrisbaneTransit: titles and descriptions that fit (about 60 and 160
 * characters; Central's description was 366 and a bus stop's title 91), the site's own name in og:site_name and
 * JSON-LD, its 1200×630 share card, and the popular links on the landing page pointing at real places.
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { routeMetaTags, stopEntriesFromIndexText, stopMetaTags } from '@bft/bus/app/lib/seo.ts'
import { meta as busAboutMeta } from '@bft/bus/app/routes/about.tsx'
import { meta as busAlertsMeta } from '@bft/bus/app/routes/alerts.tsx'
import { meta as busMapMeta } from '@bft/bus/app/routes/map.tsx'
import { meta as busNearbyMeta } from '@bft/bus/app/routes/nearby.tsx'
import {
  HOME_META as FERRY_HOME_META,
  homeJsonLd as ferryHomeJsonLd,
  pageMeta as ferryPageMeta,
  terminalMeta,
} from '@bft/ferry/app/lib/seo.ts'
import { TERMINALS } from '@bft/ferry/app/lib/terminals.ts'
import { meta as ferryMapMeta } from '@bft/ferry/app/routes/map.tsx'
import { STATIONS, stationByKey } from '@bft/train/app/lib/network.ts'
import { stationMeta, pageMeta as trainPageMeta } from '@bft/train/app/lib/seo.ts'
import { meta as trainAlertsMeta } from '@bft/train/app/routes/alerts.tsx'
import { meta as trainMapMeta } from '@bft/train/app/routes/map.tsx'
import { describe, expect, it } from 'vitest'

const TITLE_MAX = 60
const DESCRIPTION_MAX = 160
const TRANSIT_SITE_NAME = 'Brisbane Transit'

import { POPULAR_STATIONS, POPULAR_STOPS, POPULAR_TERMINALS } from '../app/lib/popular.ts'
import { HOME_TITLE } from '../app/routes/home.tsx'

const SITE = 'https://brisbanetransit.com'

describe('snippet lengths', () => {
  it('every ferry terminal: title ≤ 60, description ≤ 160, the terminal named in both', () => {
    for (const t of TERMINALS) {
      const m = terminalMeta(t, `${SITE}/ferry`)
      expect(m.title.length, m.title).toBeLessThanOrEqual(TITLE_MAX)
      expect(m.description.length, m.description).toBeLessThanOrEqual(DESCRIPTION_MAX)
      expect(m.title).toContain(`${t.name} ferry terminal`)
      expect(m.description).toContain(t.name)
    }
    const southBank = TERMINALS.find((t) => t.slug === 'south-bank')
    if (!southBank) throw new Error('no South Bank terminal')
    expect(terminalMeta(southBank, `${SITE}/ferry`).title).toBe(
      'South Bank ferry terminal: CityCat times | Brisbane Transit',
    )
  })

  it('every train station and a few trips: title ≤ 60, description ≤ 160 (Central was 366)', () => {
    for (const s of STATIONS) {
      const m = stationMeta(s, `${SITE}/train`)
      expect(m.title.length, m.title).toBeLessThanOrEqual(TITLE_MAX)
      expect(m.description.length, m.description).toBeLessThanOrEqual(DESCRIPTION_MAX)
      expect(m.title).toContain(s.name)
    }
    const central = stationByKey('central')
    if (!central) throw new Error('no Central station')
    expect(stationMeta(central, `${SITE}/train`).description).toMatch(/Lines: .+ and \d+ more\./)
    const pair = stationMeta(central, `${SITE}/train`, stationByKey('springfield-central'))
    expect(pair.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX)
    expect(pair.url).toBe(`${SITE}/train/station/central`)
  })

  it('bus stops: the name, stop number and site name always; only ": next buses" gives way to length', () => {
    const long = stopMetaTags(
      '1',
      'Herschel Street Stop 1 near North Quay',
      ['470', '475', '476'],
      `${SITE}/bus`,
    )
    // Past 60 characters rather than lose the number (duplicate titles) or the site name (stop 1 was 91 before).
    expect(long.title).toBe('Herschel Street Stop 1 near North Quay (stop 000001) | Brisbane Transit')
    expect(long.description).toContain('stop 000001')
    const short = stopMetaTags('10000', 'Balcara Ave near Allira Cr', ['335'], `${SITE}/bus`)
    expect(short.title).toBe('Balcara Ave near Allira Cr (stop 010000) | Brisbane Transit')
    expect(short.title.length).toBeLessThanOrEqual(TITLE_MAX)
    expect(stopMetaTags('10802', 'Cultural Centre', [], `${SITE}/bus`).title).toBe(
      'Cultural Centre (stop 010802): next buses | Brisbane Transit',
    )
    const many = stopMetaTags(
      '10',
      'Ann Street Stop 11 at King George Square',
      Array.from({ length: 16 }, (_, i) => String(400 + i)),
      `${SITE}/bus`,
    )
    expect(many.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX)
    expect(many.description).toContain('and more')
  })
})

describe('bus routes', () => {
  it('a title that fits keeps the most; the last fallback is the shortest (Codex r3)', () => {
    expect(routeMetaTags('66', 'RBWH to UQ Lakes', `${SITE}/bus`).title).toBe(
      'Bus route 66 RBWH to UQ Lakes | Brisbane Transit',
    )
    expect(routeMetaTags('199', undefined, `${SITE}/bus`).title).toBe('Bus route 199 | Brisbane Transit')
    // A long route name goes before the site name does.
    expect(routeMetaTags('66', 'X'.repeat(40), `${SITE}/bus`).title).toBe('Bus route 66 | Brisbane Transit')
    const long = routeMetaTags('X'.repeat(51), undefined, `${SITE}/bus`).title
    expect(long).toBe(`Bus route ${'X'.repeat(51)} | Brisbane Transit`)
  })
})

/**
 * Bus stop titles are unique and end with the site name. Names repeat across stops (one each side of the road), so
 * the stop number is what tells them apart. Always over the fixture's stops (it has four such pairs) and pairs taken
 * from the real index; over all ~12,400 stops when the built index is present (`pnpm --filter @bft/bus data`, as
 * apps/bus/test/search.test.ts).
 */
type IndexStop = { key: string; name: string }
const titlesOf = (stops: IndexStop[]) =>
  stops.map((s) => stopMetaTags(s.key, s.name, [], `${SITE}/bus`).title)
function expectUniqueAndSuffixed(stops: IndexStop[]) {
  const titles = titlesOf(stops)
  const seen = new Map<string, string>()
  for (const [i, title] of titles.entries()) {
    const stop = stops[i] as IndexStop
    expect(title.endsWith(` | ${TRANSIT_SITE_NAME}`), title).toBe(true)
    expect(title, stop.key).toContain(stop.name)
    expect(seen.get(title), `${title} is also stop ${seen.get(title)}'s`).toBeUndefined()
    seen.set(title, stop.key)
  }
  return titles
}

describe('bus stop titles', () => {
  it('fixture stops, including the names shared by two stops: unique, each with the site name', () => {
    const { stops } = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../bus/fixtures/bus-day.json', import.meta.url)), 'utf8'),
    ) as { stops: IndexStop[] }
    const names = stops.map((s) => s.name)
    expect(new Set(names).size).toBeLessThan(names.length)
    expectUniqueAndSuffixed(stops)
  })

  it('real stops that share a name (each side of the road) get different titles', () => {
    // From the 7 Dec 2026 index; before, both of each pair had the same title.
    const pairs: IndexStop[] = [
      { key: '10000', name: 'Balcara Ave near Allira Cr' },
      { key: '10020', name: 'Balcara Ave near Allira Cr' },
      { key: '10013', name: 'Sandgate Rd at Nundah, stop 3' },
      { key: '4188', name: 'Sandgate Rd at Nundah, stop 3' },
    ]
    expect(new Set(expectUniqueAndSuffixed(pairs)).size).toBe(pairs.length)
  })

  const index = fileURLToPath(new URL('../../bus/public/data/bus/stops.json', import.meta.url))
  it.runIf(existsSync(index))('every stop in the built index: unique, each with the site name', () => {
    const stops = stopEntriesFromIndexText(readFileSync(index, 'utf8'))
    expect(stops.length).toBeGreaterThan(10_000)
    const titles = expectUniqueAndSuffixed(stops)
    // Most still fit a search result; every one that can (a name of 27 characters or fewer) does.
    for (const [i, t] of titles.entries())
      if ((stops[i] as IndexStop).name.length <= 27) expect(t.length, t).toBeLessThanOrEqual(TITLE_MAX)
  })
})

describe('the site name on mounted pages', () => {
  it('og:site_name and JSON-LD say Brisbane Transit, and the WebSite is the landing page', () => {
    const tags = trainPageMeta({
      title: 't',
      description: 'd',
      url: `${SITE}/train/`,
      site: { siteUrl: `${SITE}/train`, indexable: true },
    }) as Record<string, string>[]
    expect(tags.find((t) => t.property === 'og:site_name')?.content).toBe(TRANSIT_SITE_NAME)
    expect(tags.find((t) => t.property === 'og:image')?.content).toBe(`${SITE}/og-image.jpg`)
    expect(tags.find((t) => t.name === 'twitter:card')?.content).toBe('summary_large_image')
    const ld = JSON.stringify(ferryHomeJsonLd(`${SITE}/ferry`))
    expect(ld).toContain(`"@id":"${SITE}/#website"`)
    expect(ld).toContain(`"name":"${TRANSIT_SITE_NAME}"`)
    // The old name stays as an alternate, so old searches still match.
    expect(ld).toContain('Brisbane Ferry Tracker')
  })

  it('a page that is noindex itself has no canonical (train map), as on ferry and bus', () => {
    const tags = trainMapMeta({
      loaderData: { site: { siteUrl: `${SITE}/train`, indexable: true } },
    } as never) as Record<string, string>[] | undefined
    expect(tags?.find((t) => t.name === 'robots')?.content).toBe('noindex')
    expect(tags?.find((t) => t.rel === 'canonical')).toBeUndefined()
  })

  it('a site not yet indexable (preview) keeps canonicals: they name the production URLs', () => {
    const tags = trainPageMeta({
      title: 't',
      description: 'd',
      url: `${SITE}/train/stations`,
      site: { siteUrl: `${SITE}/train`, indexable: false },
    }) as Record<string, string>[]
    expect(tags.find((t) => t.name === 'robots')?.content).toBe('noindex')
    expect(tags.find((t) => t.rel === 'canonical')?.href).toBe(`${SITE}/train/stations`)
  })
})

type Tags = Record<string, string>[]
// biome-ignore lint/suspicious/noExplicitAny: each route's meta takes its own generated arg type.
const titleOf = (meta: (args: any) => unknown, loaderData: unknown) =>
  ((meta({ loaderData }) as Tags | undefined)?.find((t) => 'title' in t)?.title ?? '') as string

describe('Brisbane Transit branding on the mounted pages', () => {
  it('ferry pages share the Brisbane Transit card, not the BrisbaneFerry one', () => {
    const tags = ferryPageMeta({
      ...FERRY_HOME_META,
      url: `${SITE}/ferry/`,
      siteUrl: `${SITE}/ferry`,
    }) as Tags
    expect(tags.find((t) => t.property === 'og:image')?.content).toBe(`${SITE}/og-image.jpg`)
    expect(tags.find((t) => t.name === 'twitter:image')?.content).toBe(`${SITE}/og-image.jpg`)
    expect(tags.find((t) => t.property === 'og:image:alt')?.content).toBe(
      'Brisbane Transit: live ferry, train and bus departures',
    )
    expect(JSON.stringify(ferryHomeJsonLd(`${SITE}/ferry`))).toContain(`"image":"${SITE}/og-image.jpg"`)
  })

  it('the ferry hub has a current description, fitted to a snippet', () => {
    expect(FERRY_HOME_META.description).not.toMatch(/City Cat|quickest way/)
    expect(FERRY_HOME_META.description).toContain('Brisbane River ferry terminal')
    expect(FERRY_HOME_META.description.length).toBeLessThanOrEqual(DESCRIPTION_MAX)
  })

  it('the home page says Brisbane Transit, two words', () => {
    expect(HOME_TITLE.startsWith(`${TRANSIT_SITE_NAME}: `)).toBe(true)
  })

  it('the mode pages carry the site name, never an old one (BrisbaneBus, BrisbaneTrain, BrisbaneTransit)', () => {
    const site = (mode: string) => ({
      siteUrl: `${SITE}/${mode}`,
      site: { siteUrl: `${SITE}/${mode}`, indexable: true },
    })
    const titles = [
      titleOf(busAboutMeta, site('bus')),
      titleOf(busAlertsMeta, site('bus')),
      titleOf(busMapMeta, site('bus')),
      titleOf(busNearbyMeta, site('bus')),
      titleOf(trainAlertsMeta, site('train')),
      titleOf(trainMapMeta, site('train')),
      titleOf(ferryMapMeta, site('ferry')),
      stopMetaTags('10802', 'Cultural Centre, platform 1', [], `${SITE}/bus`).title,
      routeMetaTags('66', 'RBWH to UQ Lakes', `${SITE}/bus`).title,
    ]
    for (const t of titles) {
      expect(t.endsWith(` | ${TRANSIT_SITE_NAME}`), t).toBe(true)
      expect(t).not.toMatch(/Brisbane(Bus|Train|Ferry|Transit)/)
    }
    expect(titleOf(busAboutMeta, site('bus'))).toBe('About the bus boards and their data | Brisbane Transit')
  })
})

describe('popular places on the landing page', () => {
  it('every one is a real terminal, station or stop', () => {
    for (const [slug, name] of POPULAR_TERMINALS)
      expect(TERMINALS.find((t) => t.slug === slug)?.name, slug).toBe(name)
    for (const [key, name] of POPULAR_STATIONS) expect(stationByKey(key)?.name, key).toBe(name)
    for (const [id] of POPULAR_STOPS) expect(id).toMatch(/^\d+$/)
  })
})
