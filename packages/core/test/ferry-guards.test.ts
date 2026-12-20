/**
 * The ferry live-estimate guards (F-01, 7 Dec 2026), each in isolation: the 20-minute ferry cap in predictStop, the
 * GPS passed-stop guard and the no-early-before-departure clamp (rt/ferry.ts). Terminal coordinates are TransLink's.
 */
import { describe, expect, it } from 'vitest'
import {
  addedTripStops,
  type Departure,
  FERRY_GPS_MAX_AGE_S,
  FERRY_MAX_DELAY_S,
  gtfsToEpoch,
  guardFerryTrip,
  MAX_UNSTATED_DELAY_S,
  maxUnstatedDelayS,
  mergeDepartures,
  type PatternStop,
  passedBefore,
  predictStop,
  type RtSnapshot,
  type RtStopUpdate,
  type RtTrip,
  terminalAt,
  type Vehicle,
  vesselsFor,
} from '../src/index.ts'
import { stopDay } from './helpers.ts'

const COORDS = new Map<string, readonly [number, number]>([
  ['321666', [-27.475897, 153.022276]], // South Bank
  ['319637', [-27.478495, 153.026226]], // QUT Gardens Point
  ['317590', [-27.466871, 153.031315]], // Riverside
  ['317580', [-27.465638, 153.033444]], // Holman Street (cross-river, 251 m from Riverside, not on the pattern)
  ['321208', [-27.463126, 153.03765]], // Howard Smith Wharves
  ['317589', [-27.474811, 153.042216]], // Sydney Street
  ['317582', [-27.477332, 153.043527]], // Mowbray Park
  ['317588', [-27.471669, 153.052479]], // New Farm Park
])

const T0 = 1_796_623_200 // 16:00 AEST, 7 Dec 2026
const min = (m: number) => T0 + m * 60
/** South Bank 16:00 → QUT 16:04 → Riverside 16:13 → HSW 16:18 → Sydney St 16:25 → Mowbray 16:28 → New Farm 16:32. */
const PATTERN: PatternStop[] = [
  ['321666', 0],
  ['319637', 4],
  ['317590', 13],
  ['321208', 18],
  ['317589', 25],
  ['317582', 28],
  ['317588', 32],
].map(([stopId, m], i) => ({
  seq: i + 1,
  stopId: stopId as string,
  arr: min(m as number),
  dep: min(m as number),
}))

const KEY = 'T@20261207'
const trip = (updates: RtStopUpdate[], extra: Partial<RtTrip> = {}): RtTrip => ({
  key: KEY,
  rel: 'SCHEDULED',
  ts: 0,
  vehicleId: 'V1',
  updates,
  ...extra,
})
const at = (stopId: string, ts: number, extra: Partial<Vehicle> = {}): Vehicle => {
  const [lat, lon] = COORDS.get(stopId) as readonly [number, number]
  return { id: 'V1', mode: 'ferry', tripKey: KEY, lat, lon, ts, ...extra }
}
/** A +46 min phantom stated at every stop. */
const PHANTOM: RtStopUpdate[] = PATTERN.map((s) => ({
  seq: s.seq,
  rel: 'SCHEDULED',
  depDelay: 2760,
  arrDelay: 2760,
}))

const predictAt = (t: RtTrip, seq: number, mode: 'ferry' | undefined = 'ferry') => {
  const s = PATTERN[seq - 1] as PatternStop
  return predictStop(t, seq, s.arr, s.dep, 'live', 'dep', mode)
}

describe('ferry delay cap (predictStop)', () => {
  const sched = 10_000
  const stated = (delay: number) => trip([{ seq: 1, rel: 'SCHEDULED', depDelay: delay, arrDelay: delay }])

  it('is 20 min for ferry and 1 h otherwise', () => {
    expect(FERRY_MAX_DELAY_S).toBe(1200)
    expect(maxUnstatedDelayS('ferry')).toBe(1200)
    for (const m of ['bus', 'train', 'tram', undefined] as const)
      expect(maxUnstatedDelayS(m)).toBe(MAX_UNSTATED_DELAY_S)
  })
  it('keeps a ferry delay up to 20 min live, either way', () => {
    expect(predictStop(stated(1200), 1, sched, sched, 'live', 'dep', 'ferry')).toMatchObject({
      status: 'live',
    })
    expect(predictStop(stated(-1200), 1, sched, sched, 'live', 'dep', 'ferry')).toMatchObject({
      status: 'live',
    })
  })
  it('shows a ferry more than 20 min off as scheduled, even when the feed states it at the stop', () => {
    for (const d of [1201, 2780, -1201])
      expect(predictStop(stated(d), 1, sched, sched, 'live', 'dep', 'ferry')).toEqual({
        estArr: null,
        estDep: null,
        status: 'scheduled',
        rawDep: sched + d, // kept for board retention only, never displayed
      })
    // The destination ('arr') side too.
    expect(predictStop(stated(1500), 1, sched, sched, 'live', 'arr', 'ferry').status).toBe('scheduled')
  })
  it('caps a propagated ferry delay at 20 min', () => {
    const t = trip([{ seq: 1, rel: 'SCHEDULED', depDelay: 1300 }])
    expect(predictStop(t, 3, sched, sched, 'live', 'dep', 'ferry').status).toBe('scheduled')
    expect(
      predictStop(
        trip([{ seq: 1, rel: 'SCHEDULED', depDelay: 600 }]),
        3,
        sched,
        sched,
        'live',
        'dep',
        'ferry',
      ),
    ).toMatchObject({ status: 'live', estDep: sched + 600 })
  })
  it('leaves bus and train on the 1-hour unstated rule', () => {
    for (const mode of ['bus', 'train', undefined] as const) {
      // Stated 46 min: live (unchanged).
      expect(predictStop(stated(2780), 1, sched, sched, 'live', 'dep', mode)).toMatchObject({
        status: 'live',
        estDep: sched + 2780,
      })
      // Propagated 46 min: live; 61 min: scheduled (unchanged).
      expect(
        predictStop(
          trip([{ seq: 1, rel: 'SCHEDULED', depDelay: 2780 }]),
          3,
          sched,
          sched,
          'live',
          'dep',
          mode,
        ),
      ).toMatchObject({ status: 'live' })
      // Exactly the base result: no rejected time recorded (rawDep is ferry only, F-01 fix round 2).
      expect(
        predictStop(
          trip([{ seq: 1, rel: 'SCHEDULED', depDelay: 3660 }]),
          3,
          sched,
          sched,
          'live',
          'dep',
          mode,
        ),
      ).toEqual({ estArr: null, estDep: null, status: 'scheduled' })
      expect(
        predictStop(
          trip([{ seq: 1, rel: 'SCHEDULED', arrDelay: 79 * 60, depDelay: 0 }]),
          1,
          sched,
          sched,
          'live',
          'dep',
          mode,
        ),
      ).toEqual({ estArr: null, estDep: null, status: 'scheduled' })
    }
  })
  it('stale: a capped ferry keeps only its rejected time (rawDep), never an estimate; others exactly as before', () => {
    const none = { estArr: null, estDep: null, status: 'scheduled' }
    expect(predictStop(stated(2880), 1, sched, sched, 'stale', 'dep', 'ferry')).toEqual({
      ...none,
      rawDep: sched + 2880,
    })
    expect(
      predictStop(
        trip([{ seq: 1, rel: 'SCHEDULED', depDelay: 2880 }]),
        3,
        sched,
        sched,
        'stale',
        'dep',
        'ferry',
      ),
    ).toEqual({ ...none, rawDep: sched + 2880 })
    // Within the cap a stale ferry is plain scheduled, as before.
    expect(predictStop(stated(600), 1, sched, sched, 'stale', 'dep', 'ferry')).toEqual(none)
    for (const mode of ['bus', 'train', 'tram', undefined] as const) {
      expect(predictStop(stated(2880), 1, sched, sched, 'stale', 'dep', mode)).toEqual(none)
      expect(predictStop(stated(79 * 60), 1, sched, sched, 'stale', 'dep', mode)).toEqual(none)
    }
  })
  it('still cancels and skips explicitly', () => {
    expect(predictStop(trip([], { rel: 'CANCELED' }), 1, sched, sched, 'live', 'dep', 'ferry').status).toBe(
      'cancelled',
    )
    const t = trip([
      { seq: 1, rel: 'SCHEDULED', depDelay: 2780 },
      { seq: 2, rel: 'SKIPPED' },
    ])
    expect(predictStop(t, 2, sched, sched, 'live', 'dep', 'ferry').status).toBe('skipped')
  })
})

describe('terminalAt', () => {
  it('names the terminal a vessel is decisively at', () => {
    expect(terminalAt(-27.471669, 153.052479, COORDS)).toBe('317588')
    // ~140 m off New Farm Park (Mianjin II at 16:25, 7 Dec) is still New Farm Park.
    expect(terminalAt(-27.472889, 153.052031, COORDS)).toBe('317588')
  })
  it('decides nothing beyond the radius', () => {
    expect(terminalAt(-27.4675, 153.0475, COORDS)).toBeNull() // mid-river, ~500 m from anything
  })
  it('decides nothing between two close terminals (Riverside and Holman Street, 251 m apart)', () => {
    expect(terminalAt(-27.466254, 153.03238, COORDS)).toBeNull() // halfway
    expect(terminalAt(-27.466871, 153.031315, COORDS)).toBe('317590')
  })
})

describe('passed-stop guard (GPS)', () => {
  const now = min(30)

  it('treats every stop before the terminal the vessel is at as passed', () => {
    expect(passedBefore(PATTERN, [at('317588', now - 10)], COORDS, now)).toBe(7)
    const g = guardFerryTrip(trip(PHANTOM), PATTERN, [at('317588', now - 10)], COORDS, now)
    for (const seq of [1, 2, 3, 4, 5, 6])
      expect(predictAt(g, seq, undefined)).toMatchObject({ status: 'scheduled', estDep: null })
    // The stop it is at keeps the feed's update (the cap decides that one).
    expect(g.updates.find((u) => u.seq === 7)).toEqual(PHANTOM[6])
  })
  it('a vessel AT the stop (dwelling) has not passed it', () => {
    const t = trip([{ seq: 3, rel: 'SCHEDULED', depDelay: 90 }])
    const g = guardFerryTrip(t, PATTERN, [at('317590', min(14))], COORDS, min(14))
    expect(predictAt(g, 3)).toMatchObject({ status: 'live', estDep: min(13) + 90 })
    expect(predictAt(g, 2).status).toBe('scheduled') // no update there anyway
  })
  it('ignores a stale position', () => {
    const stale = at('317588', now - FERRY_GPS_MAX_AGE_S - 1)
    expect(passedBefore(PATTERN, [stale], COORDS, now)).toBeNull()
    expect(guardFerryTrip(trip(PHANTOM), PATTERN, [stale], COORDS, now).updates).toEqual(PHANTOM)
    // A stale position doesn't veto a fresh one either.
    expect(passedBefore(PATTERN, [stale, at('317588', now)], COORDS, now)).toBe(7)
  })
  it('does nothing for an ambiguous or off-pattern position', () => {
    const between = { ...at('317590', now), lat: -27.466254, lon: 153.03238 }
    const holman = at('317580', now) // a terminal, but not one this trip calls at
    const midRiver = { ...at('317590', now), lat: -27.4675, lon: 153.0475 }
    for (const p of [between, holman, midRiver]) {
      expect(passedBefore(PATTERN, [p], COORDS, now)).toBeNull()
      expect(guardFerryTrip(trip(PHANTOM), PATTERN, [p], COORDS, now).updates).toEqual(PHANTOM)
    }
  })
  it('does nothing when two vessels claiming the trip disagree, or a terminal is on the pattern twice', () => {
    expect(
      passedBefore(PATTERN, [at('317588', now), at('321666', now, { id: 'V2' })], COORDS, now),
    ).toBeNull()
    const loop = [...PATTERN, { seq: 8, stopId: '317590', arr: min(40), dep: min(40) }]
    expect(passedBefore(loop, [at('317590', now)], COORDS, now)).toBeNull()
  })
  it('does nothing without coordinates (a generation built before TripIndexDay.ll)', () => {
    expect(guardFerryTrip(trip(PHANTOM), PATTERN, [at('317588', now)], new Map(), now).updates).toEqual(
      PHANTOM,
    )
  })
  it('uses the vessel whose position names the trip, never one whose position names another trip', () => {
    const t = trip(PHANTOM, { vehicleId: 'V1' })
    expect(vesselsFor(t, [at('317588', now, { tripKey: 'OTHER@20261207' })])).toEqual([])
    // A position that named no trip at all counts when the trip update names that vessel (the caller says which).
    const none = at('317588', now, { tripKey: undefined })
    expect(vesselsFor(t, [none], () => true)).toHaveLength(1)
    expect(vesselsFor(t, [at('317588', now, { tripKey: undefined, id: 'V9' })], () => true)).toEqual([])
    // Without a trip key but with a trip descriptor that failed matching (another run, an unknown trip_id), the
    // vessel is on some other trip: never borrowed by vehicle id (Codex r1 #2). That is also the default.
    expect(vesselsFor(t, [none], () => false)).toEqual([])
    expect(vesselsFor(t, [none])).toEqual([])
    expect(guardFerryTrip(t, PATTERN, [none], COORDS, now).updates).toEqual(PHANTOM)
    expect(
      passedBefore(
        PATTERN,
        vesselsFor(t, [none], () => true),
        COORDS,
        now,
      ),
    ).toBe(7)
    // Another mode's vehicle never counts.
    expect(vesselsFor(t, [at('317588', now, { mode: 'bus' })])).toEqual([])
  })
  it('keeps explicit cancellations: SKIPPED stops stay skipped, cancelled trips are untouched', () => {
    const t = trip([...PHANTOM.slice(0, 1), { seq: 2, rel: 'SKIPPED' }, ...PHANTOM.slice(2)])
    const g = guardFerryTrip(t, PATTERN, [at('317588', now)], COORDS, now)
    expect(predictAt(g, 2).status).toBe('skipped')
    expect(predictAt(g, 3).status).toBe('scheduled')
    const cancelled = trip([], { rel: 'CANCELED' })
    expect(guardFerryTrip(cancelled, PATTERN, [at('317588', now)], COORDS, now)).toBe(cancelled)
    expect(predictAt(cancelled, 3).status).toBe('cancelled')
  })
})

describe('no early times before departure', () => {
  const early: RtStopUpdate[] = [
    { seq: 1, rel: 'SCHEDULED', dep: min(0), depDelay: 0 },
    { seq: 3, rel: 'SCHEDULED', arr: min(13) - 784, arrDelay: -784, dep: min(13) - 784, depDelay: -784 },
    { seq: 5, rel: 'SCHEDULED', arr: min(25) + 120, arrDelay: 120, dep: min(25) + 120, depDelay: 120 },
  ]
  it('clamps early estimates to the timetable before the trip leaves its first stop; late ones stay', () => {
    const g = guardFerryTrip(trip(early), PATTERN, [], COORDS, min(-20))
    expect(predictAt(g, 3)).toMatchObject({ status: 'live', estDep: min(13), estArr: min(13) })
    expect(predictAt(g, 4)).toMatchObject({ status: 'live', estDep: min(18) }) // propagated: 0, not −784
    expect(predictAt(g, 5)).toMatchObject({ status: 'live', estDep: min(25) + 120 })
    expect(predictAt(g, 1)).toMatchObject({ status: 'live', estDep: min(0) })
  })
  it('once the trip has left, with no GPS to vouch for it, early estimates are floored at 2 min early (BNE-3)', () => {
    // Before BNE-3 this case returned the trip unchanged (a 13 min early estimate stood). Without a fresh position
    // putting the vessel at the stop or the one before, an estimate more than 120 s early is floored; late ones stay.
    const t = trip(early)
    const g = guardFerryTrip(t, PATTERN, [], COORDS, min(1))
    expect(predictAt(t, 3).estDep).toBe(min(13) - 784) // as the feed gave it
    expect(predictAt(g, 3)).toMatchObject({ status: 'live', estDep: min(13) - 120, estArr: min(13) - 120 })
    expect(predictAt(g, 4).estDep).toBe(min(18) - 120) // propagated from the floored update
    expect(predictAt(g, 5).estDep).toBe(min(25) + 120) // late: untouched
  })
  it('a vessel dwelling at the origin before departure is not "past" it: still clamped', () => {
    const g = guardFerryTrip(trip(early), PATTERN, [at('321666', min(-2))], COORDS, min(-2))
    expect(predictAt(g, 3).estDep).toBe(min(13))
  })
  it('a fresh GPS fix past the first stop skips the clamp (the passed-stop guard applies instead)', () => {
    const g = guardFerryTrip(trip(early), PATTERN, [at('321208', min(-2))], COORDS, min(-2))
    expect(predictAt(g, 3).status).toBe('scheduled')
    expect(predictAt(g, 5).estDep).toBe(min(25) + 120)
  })
  it('never touches cancelled trips or skipped stops', () => {
    const t = trip([{ seq: 2, rel: 'SKIPPED' }, ...early.slice(1)])
    const g = guardFerryTrip(t, PATTERN, [], COORDS, min(-20))
    expect(predictAt(g, 2).status).toBe('skipped')
    const c = trip([], { rel: 'DELETED' })
    expect(guardFerryTrip(c, PATTERN, [], COORDS, min(-20))).toBe(c)
  })
})

describe('capped rows stay on the board (Codex r1 #1, #3: never drop an uncancelled trip)', () => {
  const D = '20261207'
  // A (14:00) → B (14:10). The board at A, production 30 s grace.
  const TRIPS = [
    {
      id: 'C',
      route: 'F1-18',
      stops: [
        ['A', '14:00:00'],
        ['B', '14:10:00'],
      ] as Array<[string, string]>,
    },
  ]
  const day = stopDay(D, 'A', TRIPS)
  const schedA = day.events[0]?.[3] as number
  const sched = gtfsToEpoch(D, schedA)
  const snap = (trips: Record<string, RtTrip>): RtSnapshot => ({
    header: {
      schemaVersion: 1,
      seq: 1,
      staticGeneration: {},
      serviceDates: [D],
      sourceTimestamp: 0,
      fetchedAt: 0,
    },
    trips,
    vehicles: [],
    alerts: [],
  })
  const phantom = (delay: number, rel: RtStopUpdate['rel'] = 'SCHEDULED'): RtTrip => ({
    key: `C@${D}`,
    rel: 'SCHEDULED',
    ts: 0,
    updates: [{ seq: 1, rel, depDelay: delay, arrDelay: delay }],
  })
  const board = (t: RtTrip, nowS: number, mode: 'ferry' | 'train' | 'bus' = 'ferry'): Departure[] =>
    mergeDepartures([day], snap({ [t.key]: t }), { nowS, rtState: 'live', mode })

  it('a capped row shows scheduled while its timetable is ahead', () => {
    // keepUntil (Departure, F-01 fix round 2) tells clients how long to keep it: the rejected +48 min.
    expect(board(phantom(2880), sched - 60)).toMatchObject([
      { status: 'scheduled', estDep: null, schedDep: sched, keepUntil: sched + 2880 },
    ])
  })
  it('past its timetable, it stays as unknown (no estimate) while the rejected estimate is still ahead', () => {
    expect(board(phantom(2880), sched + 25 * 60)).toMatchObject([
      { status: 'unknown', estDep: null, schedDep: sched, keepUntil: sched + 2880 },
    ])
    // Until the rejected time (+48 min) has passed, plus the grace.
    expect(board(phantom(2880), sched + 2880 + 30)).toHaveLength(1)
    expect(board(phantom(2880), sched + 2880 + 31)).toEqual([])
  })
  it('an early rejected estimate never keeps it, and never makes it leave before its timetable', () => {
    expect(board(phantom(-1500), sched + 20)).toMatchObject([{ status: 'scheduled' }])
    expect(board(phantom(-1500), sched + 20)[0]).not.toHaveProperty('keepUntil')
    expect(board(phantom(-1500), sched + 31)).toEqual([])
  })
  it('bus and train keep their old behaviour: a row the 1-hour cap rejected leaves at its timetable time', () => {
    const t: RtTrip = {
      ...phantom(0),
      updates: [{ seq: 1, rel: 'SCHEDULED', arrDelay: 79 * 60, depDelay: 0 }],
    }
    for (const mode of ['train', 'bus'] as const) {
      // Before its time: scheduled, no estimate, no keepUntil (as on origin/develop).
      const [before] = board(t, sched - 60, mode)
      expect(before).toMatchObject({ status: 'scheduled', estDep: null })
      expect(before).not.toHaveProperty('keepUntil')
      // Past its time plus the grace: gone, as before (no retention outside ferry).
      expect(board(t, sched + 31, mode)).toEqual([])
      expect(board(t, sched + 600, mode)).toEqual([])
    }
  })
  it('a stale refresh keeps it too, as unknown with keepUntil and no estimate (F-01 fix round 3)', () => {
    const stale = mergeDepartures([day], snap({ [`C@${D}`]: phantom(2880) }), {
      nowS: sched + 25 * 60,
      rtState: 'stale',
      mode: 'ferry',
    })
    expect(stale).toMatchObject([
      { status: 'unknown', estDep: null, estArrTo: null, keepUntil: sched + 2880 },
    ])
    // A train on a stale feed leaves at its timetable as before.
    const t: RtTrip = {
      ...phantom(0),
      updates: [{ seq: 1, rel: 'SCHEDULED', arrDelay: 79 * 60, depDelay: 0 }],
    }
    expect(
      mergeDepartures([day], snap({ [t.key]: t }), { nowS: sched + 31, rtState: 'stale', mode: 'train' }),
    ).toEqual([])
  })
  it('a stop the GPS guard found passed (NO_DATA) leaves at its timetable, as before', () => {
    expect(board(phantom(0, 'NO_DATA'), sched + 31)).toEqual([])
  })
  it('a live row is untouched', () => {
    expect(board(phantom(300), sched + 200)).toMatchObject([{ status: 'live', estDep: sched + 300 }])
    expect(board(phantom(300), sched + 331)).toEqual([])
  })

  describe('DUPLICATED trips whose time a cap rejected', () => {
    const dup = (raw: number | undefined, extra: Partial<{ dep: number }> = {}): RtTrip => ({
      key: `rt:D2@${D}`,
      rel: 'DUPLICATED',
      ts: 0,
      updates: [],
      added: {
        route: { id: 'F1-18', short: 'F1' },
        headsign: 'B',
        directionId: 0,
        stops: [
          { stopId: 'A', seq: 1, arr: sched, dep: extra.dep ?? sched, ...(raw != null ? { raw } : {}) },
          {
            stopId: 'B',
            seq: 2,
            arr: sched + 600,
            dep: sched + 600,
            ...(raw != null ? { raw: raw + 600 } : {}),
          },
        ],
      },
    })
    const rows = (t: RtTrip, nowS: number, to?: string) =>
      mergeDepartures([day], snap({ [t.key]: t }), {
        nowS,
        rtState: 'live',
        mode: 'ferry',
        ...(to ? { toStopIds: new Set([to]) } : {}),
      }).filter((d) => d.tripInstance === t.key)

    it('show scheduled with no estimate, not LIVE at the timetable', () => {
      expect(rows(dup(sched + 2880), sched - 60, 'B')).toMatchObject([
        { status: 'scheduled', estDep: null, schedDep: sched, estArrTo: null, schedArrTo: sched + 600 },
      ])
      expect(addedTripStops(dup(sched + 2880).added as NonNullable<RtTrip['added']>)[0]).toMatchObject({
        status: 'scheduled',
        schedDep: sched,
        estDep: null,
        estArr: null,
      })
    })
    it('stay past the timetable as unknown while the rejected time is ahead, then leave', () => {
      expect(rows(dup(sched + 2880), sched + 600)).toMatchObject([
        { status: 'unknown', estDep: null, keepUntil: sched + 2880 },
      ])
      expect(rows(dup(sched + 2880), sched + 2880 + 31)).toEqual([])
    })
    it('an uncapped duplicate stays LIVE as before', () => {
      expect(rows(dup(undefined), sched - 60)).toMatchObject([{ status: 'live', estDep: sched }])
      expect(addedTripStops(dup(undefined).added as NonNullable<RtTrip['added']>)[0]?.status).toBe('live')
    })
  })
})
