/**
 * The ferry journey planner's logic (lib/journey.ts), the landmarks it searches (@bft/core/landmarks, as the ferry
 * sheet words them) and the change-at connection (ChangePlan): From first then To, one change at most for the
 * cross-river ferries, a closed terminal left out of Popular and of the nearest default, the last destination kept on
 * the device.
 */
import { readFileSync } from 'node:fs'
import type { Departure } from '@bft/core/contract'
import { LANDMARKS, matchLandmarks } from '@bft/core/landmarks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { connection } from '../app/components/ChangePlan.tsx'
import { landmarkResult } from '../app/components/PlannerSheets.tsx'
import { visibleRows } from '../app/lib/departures.ts'
import {
  CLOSED,
  closedNote,
  closestTerminals,
  isDirect,
  LAST_TO_KEY,
  nearestStart,
  planTrip,
  popularTerminals,
  readLastTo,
  writeLastTo,
} from '../app/lib/journey.ts'
import { TERMINALS, terminalBySlug } from '../app/lib/terminals.ts'

const id = (slug: string) => {
  const t = terminalBySlug(slug)
  if (!t) throw new Error(`no terminal ${slug}`)
  return t.id
}
/** 19 Nov 2026, noon AEST (closures are not dated, so any day will do). */
const DAY = Date.UTC(2026, 10, 19, 2)
/** 20 Dec 2026, noon AEST. */
const LATER = Date.UTC(2026, 11, 20, 2)

describe('planTrip', () => {
  it('a direct ferry', () => {
    expect(planTrip(id('new-farm-park'), id('howard-smith-wharves'), DAY)).toEqual({ kind: 'direct' })
    expect(isDirect(id('south-bank'), id('uq-st-lucia'))).toBe(true)
  })

  it('the cross-river ferries: one change, at the terminal both legs reach', () => {
    const dockside = planTrip(id('dockside'), id('howard-smith-wharves'), DAY)
    expect(dockside.kind === 'change' && dockside.via.slug).toBe('sydney-street')
    const holman = planTrip(id('holman-street'), id('south-bank'), DAY)
    expect(holman.kind === 'change' && holman.via.slug).toBe('riverside')
    const museum = planTrip(id('maritime-museum'), id('new-farm-park'), DAY)
    expect(museum.kind === 'change' && museum.via.slug).toBe('qut-gardens-point')
    // And the other way.
    const toHolman = planTrip(id('uq-st-lucia'), id('holman-street'), DAY)
    expect(toHolman.kind === 'change' && toHolman.via.slug).toBe('riverside')
  })

  it('two cross-river ferries apart: no one-change trip', () => {
    expect(planTrip(id('dockside'), id('holman-street'), DAY)).toEqual({ kind: 'none' })
  })

  it('the same terminal, or an unknown one', () => {
    expect(planTrip(id('riverside'), id('riverside'), DAY)).toEqual({ kind: 'same' })
    expect(planTrip('nope', id('riverside'), DAY)).toEqual({ kind: 'none' })
  })

  it('every pair of terminals is direct, one change, the same, or (only between cross-river ferries) none', () => {
    const cross = new Set(['dockside', 'holman-street', 'maritime-museum'])
    for (const a of TERMINALS)
      for (const b of TERMINALS) {
        const p = planTrip(a.id, b.id, LATER)
        if (p.kind === 'none')
          expect(cross.has(a.slug) && cross.has(b.slug), `${a.slug} → ${b.slug}`).toBe(true)
        if (p.kind === 'change') {
          expect(isDirect(a.id, p.via.id)).toBe(true)
          expect(isDirect(p.via.id, b.id)).toBe(true)
        }
      }
  })
})

describe('Bulimba, reopened on 14 Dec 2026 (BNE-1)', () => {
  it('has no closure note', () => {
    expect(closedNote(id('bulimba'), DAY)).toBeNull()
    expect(closedNote(id('bulimba'), LATER)).toBeNull()
  })

  it('is in Popular again', () => {
    expect(popularTerminals(LATER).map((t) => t.slug)).toEqual([
      'south-bank',
      'howard-smith-wharves',
      'northshore-hamilton',
      'new-farm-park',
      'uq-st-lucia',
      'bulimba',
    ])
  })

  it('is the nearest start from its own wharf', () => {
    const bulimba = terminalBySlug('bulimba')
    if (!bulimba) throw new Error('no Bulimba')
    expect(nearestStart(bulimba.lat, bulimba.lng, null, DAY)?.slug).toBe('bulimba')
    expect(closestTerminals(bulimba.lat, bulimba.lng, DAY).map((c) => c.terminal.slug)).toContain('bulimba')
  })
})

describe('a closed terminal (a CLOSED entry, as Bulimba had from 9 Nov to 13 Dec 2026)', () => {
  let closedId: string
  beforeEach(() => {
    closedId = id('bulimba')
    CLOSED[closedId] = { note: 'Closed for works' }
  })
  afterEach(() => {
    delete CLOSED[closedId]
  })

  it('has a note, whatever the date: it reopens only when the entry is taken out', () => {
    expect(closedNote(closedId, DAY)).toBe('Closed for works')
    expect(closedNote(closedId, LATER)).toBe('Closed for works')
    expect(closedNote(id('riverside'), DAY)).toBeNull()
  })

  it('is left out of Popular', () => {
    expect(popularTerminals(LATER).map((t) => t.slug)).not.toContain('bulimba')
  })

  it('is never the nearest start, nor a change point', () => {
    const bulimba = terminalBySlug('bulimba')
    if (!bulimba) throw new Error('no Bulimba')
    expect(nearestStart(bulimba.lat, bulimba.lng, null, DAY)?.slug).not.toBe('bulimba')
    expect(closestTerminals(bulimba.lat, bulimba.lng, DAY).map((c) => c.terminal.slug)).not.toContain(
      'bulimba',
    )
    for (const a of TERMINALS)
      for (const b of TERMINALS) {
        const p = planTrip(a.id, b.id, DAY)
        if (p.kind === 'change') expect(p.via.slug).not.toBe('bulimba')
      }
  })
})

describe('nearestStart', () => {
  // Streets Beach, South Bank Parklands.
  const HERE = { lat: -27.4776, lon: 153.0228 }
  it('the nearest open terminal', () => {
    expect(nearestStart(HERE.lat, HERE.lon, null, DAY)?.slug).toBe('south-bank')
  })
  it('with a destination: the closest of the three with a direct ferry there, never the destination itself', () => {
    expect(nearestStart(HERE.lat, HERE.lon, id('south-bank'), DAY)?.slug).not.toBe('south-bank')
    // Near Kangaroo Point's cross-river stop, for Riverside: Holman Street runs straight there.
    const holman = terminalBySlug('holman-street')
    if (!holman) throw new Error('no Holman Street')
    const start = nearestStart(holman.lat, holman.lng, id('new-farm-park'), DAY)
    expect(start && isDirect(start.id, id('new-farm-park'))).toBe(true)
  })
})

describe('the last destination', () => {
  const store = new Map<string, string>()
  beforeEach(() => {
    store.clear()
    globalThis.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    } as Storage
  })
  afterEach(() => {
    // @ts-expect-error: the node environment has none.
    delete globalThis.localStorage
  })

  it('is kept on the device as a slug, and read back as its terminal', () => {
    expect(readLastTo()).toBeNull()
    writeLastTo('howard-smith-wharves')
    expect(store.get(LAST_TO_KEY)).toBe('howard-smith-wharves')
    expect(readLastTo()?.name).toBe('Howard Smith Wharves')
    writeLastTo(null)
    expect(readLastTo()).toBeNull()
  })

  it('an unknown slug reads as none; storage that throws is ignored', () => {
    store.set(LAST_TO_KEY, 'atlantis')
    expect(readLastTo()).toBeNull()
    globalThis.localStorage.getItem = () => {
      throw new Error('denied')
    }
    expect(readLastTo()).toBeNull()
  })
})

describe('landmarks', () => {
  const stations = new Set(
    (
      JSON.parse(readFileSync(new URL('../../train/app/data/network.json', import.meta.url), 'utf8')) as {
        stations: Array<{ k: string; n: string }>
      }
    ).stations.map((s) => `${s.k}:${s.n}`),
  )

  it('every ferry terminal and train station named is a real one', () => {
    for (const l of LANDMARKS) {
      for (const slug of l.ferry) expect(terminalBySlug(slug), `${l.id}: ${slug}`).not.toBeNull()
      for (const s of l.train) expect(stations.has(`${s.key}:${s.name}`), `${l.id}: ${s.key}`).toBe(true)
    }
  })

  it.each([
    ['eat street', 'Get off at Northshore Hamilton for Eat Street', 'northshore-hamilton'],
    ['felons', 'Get off at Howard Smith Wharves for Felons Brewing', 'howard-smith-wharves'],
    ['botanic', 'Get off at QUT Gardens Point for the City Botanic Gardens', 'qut-gardens-point'],
    ['brisbane sign', 'Get off at South Bank for South Bank Parklands', 'south-bank'],
    ['powerhouse', 'Get off at New Farm Park for New Farm Park and the Powerhouse', 'new-farm-park'],
    [
      'story bridge',
      'Get off at Howard Smith Wharves for the Story Bridge (or Holman Street)',
      'howard-smith-wharves',
    ],
    ['UQ', 'Get off at UQ St Lucia for UQ', 'uq-st-lucia'],
  ])('"%s" resolves to the terminal to get off at', (query, text, slug) => {
    const r = landmarkResult(matchLandmarks(query)[0] as (typeof LANDMARKS)[number])
    expect(r.text.startsWith(text)).toBe(true)
    expect(r.pick).toBe(id(slug))
  })

  it('Suncorp Stadium and the Gabba are not ferry stops: they say so and point to the train (and bus)', () => {
    const suncorp = landmarkResult(matchLandmarks('suncorp')[0] as (typeof LANDMARKS)[number])
    expect(suncorp.pick).toBeUndefined()
    expect(suncorp.text).toMatch(/^Not near a ferry terminal\. Take the train to Milton or Roma Street/)
    const gabba = landmarkResult(matchLandmarks('gabba')[0] as (typeof LANDMARKS)[number])
    expect(gabba.pick).toBeUndefined()
    expect(gabba.text).toMatch(/Woolloongabba busway station/)
    expect(gabba.text).toMatch(/train to Buranda or Boggo Road/)
  })

  it('nothing for a blank query; every word must match', () => {
    expect(matchLandmarks('  ')).toEqual([])
    expect(matchLandmarks('eat zoo')).toEqual([])
  })
})

describe('the change-at connection', () => {
  const d = (dep: number, arr: number | null, extra: Partial<Departure> = {}) =>
    ({
      tripInstance: `t${dep}`,
      status: 'scheduled',
      schedDep: dep,
      estDep: null,
      schedArrTo: arr,
      estArrTo: null,
      route: { short: 'F1' },
      headsign: 'UQ St Lucia',
      ...extra,
    }) as unknown as Departure

  it('the second leg leaves at least two minutes after the first arrives; the wait is given', () => {
    const c = connection([d(1000, 1300)], [d(1350, 1700), d(1420, 1800)])
    expect(c?.a.schedDep).toBe(1000)
    expect(c?.arr).toBe(1300)
    expect(c?.b?.schedDep).toBe(1420)
    expect(c?.wait).toBe(120)
    expect(c?.arrB).toBe(1800)
  })

  it('every second-leg ferry in the window is tried: a later one that arrives sooner wins', () => {
    const c = connection([d(1000, 1300)], [d(1500, 3000), d(1600, 2000)])
    expect(c?.b?.schedDep).toBe(1600)
    expect(c?.arrB).toBe(2000)
    expect(c?.wait).toBe(300)
  })

  it('at 16:25 a 16:00 ferry kept as "Status unknown" (keepUntil) stays on the board but is no leg of a plan (F-01 r3)', () => {
    const t = (h: number, m: number) => Date.UTC(2026, 9, 18, h - 10, m) / 1000
    const now = t(16, 25) * 1000
    // The server's answer: the 16:00 (feed rejected at +48 min) kept until 16:48, then the 16:30.
    const kept = d(t(16, 0), t(16, 15), { status: 'unknown', keepUntil: t(16, 48) })
    const first = visibleRows([kept, d(t(16, 30), t(16, 45))], null, now)
    const second = visibleRows([d(t(16, 30), t(16, 50)), d(t(17, 0), t(17, 20))], null, now)
    // On the board, still.
    expect(first.map((r) => r.schedDep)).toEqual([t(16, 0), t(16, 30)])
    // Not in the plan: its 16:15 arrival is a timetable time that has gone, so it must not "connect" to the 16:30.
    const c = connection(first, second)
    expect(c).toMatchObject({
      a: { schedDep: t(16, 30) },
      arr: t(16, 45),
      b: { schedDep: t(17, 0) },
      arrB: t(17, 20),
    })
    // Only the kept one is skipped: an ordinary unknown row (a stale cancellation) is handled as before.
    expect(connection([d(t(16, 30), t(16, 45), { status: 'unknown' })], second)?.a.schedDep).toBe(t(16, 30))
    // A first leg with only the kept ferry has no plan at all.
    expect(connection([kept], second)).toBeNull()
  })

  it('a second-leg ferry past the hour-long wait is not a connection', () => {
    const c = connection([d(1000, 1300)], [d(1500, 9000), d(1300 + 3601, 5000)])
    expect(c?.b?.schedDep).toBe(1500)
  })

  it('a cancelled first ferry is skipped; live estimates count', () => {
    const c = connection(
      [
        d(900, 1200, { status: 'cancelled' }),
        d(1000, 1300, { estDep: 1060, estArrTo: 1360, status: 'live' }),
      ],
      [d(1420, 1800), d(1500, 1900)],
    )
    expect(c?.a.schedDep).toBe(1000)
    expect(c?.arr).toBe(1360)
    expect(c?.b?.schedDep).toBe(1500)
  })

  it('a later first ferry that arrives sooner (an express, a delay) catches a connection the first misses (Codex r1)', () => {
    // The 1000 arrives at 1600, too late for the 1650; the 1100 overtakes it, arriving at 1400.
    const c = connection([d(1000, 1600), d(1100, 1400)], [d(1650, 2000), d(3000, 3300)])
    expect(c?.a.schedDep).toBe(1100)
    expect(c?.b?.schedDep).toBe(1650)
    expect(c?.arrB).toBe(2000)
  })

  it('of several connections, the one that gets there first', () => {
    const c = connection([d(1000, 1300), d(1200, 1500)], [d(1500, 2600), d(1700, 2100)])
    expect(c?.a.schedDep).toBe(1200)
    expect(c?.b?.schedDep).toBe(1700)
  })

  it('no connection within an hour (the last ferry, overnight): the first leg only, never tomorrow morning (Codex r1)', () => {
    // The 11:30 pm ferry arrives at 11:40 pm; the next on the second leg is at 6 am.
    const c = connection([d(84_600, 85_200)], [d(108_000, 108_600)])
    expect(c?.a.schedDep).toBe(84_600)
    expect(c?.b).toBeNull()
  })

  it('no first leg: nothing', () => {
    expect(connection([], [d(1200, 1500)])).toBeNull()
  })
})
