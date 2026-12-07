/**
 * F-01 fix round 1 (Codex r1). Through the hub's buildSnapshot and core's mergeDepartures, as the Worker runs them:
 * - #2: a vehicle position whose trip descriptor failed matching (another run's start_time, an unknown trip_id) has
 *   no tripKey, but it named some other trip: the ferry passed-stop guard must never borrow it by vehicle id for a
 *   trip that shares the vehicle id. Only a position with no trip descriptor at all may be tied by vehicle id.
 * - #3: a DUPLICATED ferry trip whose stop time the cap rejected is a scheduled row with no estimate, not LIVE.
 * F-01 fix round 2 (Codex r2 #4): a DUPLICATED ferry trip gets the no-early guard against its shifted timetable.
 * F-01 fix round 3 (Codex r3 #2): so does one whose updates name stops by stop_id only, and the 20-min cap too.
 */
import { type Departure, mergeDepartures, type RtSnapshot } from '@bft/core'
import { fromBinary } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { type SynthTrip, stopDay, tripIndex } from '../../../packages/core/test/helpers.ts'
import { FeedMessageSchema } from '../src/gen/gtfs-realtime_pb.js'
import { buildSnapshot, ModeIndex } from '../src/rt/build.ts'
import { D0, epoch, feed, tripUpdate } from './fixtures.ts'

// South Bank, Riverside, New Farm Park (TransLink coordinates), as A → B → C.
const TRIPS: SynthTrip[] = [
  {
    id: 'T',
    route: 'F1-18',
    stops: [
      ['A', '16:00:00'],
      ['B', '16:10:00'],
      ['C', '16:20:00'],
    ],
  },
  {
    id: 'T18',
    route: 'F1-18',
    stops: [
      ['A', '18:00:00'],
      ['B', '18:10:00'],
      ['C', '18:20:00'],
    ],
  },
  // A loop that calls at A twice, then D (Hawthorne): A is an ambiguous stop id for its duplicates (r3 #2).
  {
    id: 'L',
    route: 'F1-18',
    stops: [
      ['A', '19:00:00'],
      ['B', '19:10:00'],
      ['A', '19:20:00'],
      ['D', '19:30:00'],
    ],
  },
]
const LL = {
  A: [-27.475897, 153.022276],
  B: [-27.466871, 153.031315],
  C: [-27.471669, 153.052479],
  D: [-27.464088, 153.059208],
}
const NOW = epoch(D0, '16:05:00')
const AT_C = { latitude: LL.C[0] as number, longitude: LL.C[1] as number }

type Vp = Parameters<typeof feed>[1][number]
const vp = (trip: Record<string, unknown> | undefined): Vp => ({
  id: 'vp',
  vehicle: {
    ...(trip ? { trip } : {}),
    vehicle: { id: 'V' },
    position: AT_C,
    timestamp: BigInt(NOW),
  },
})

function build(
  vehicles: Vp[],
  guards = true,
  tus = [
    tripUpdate(
      'tu',
      { tripId: 'T', startDate: D0, routeId: 'F1-18' },
      [
        { seq: 1, depDelay: 600 },
        { seq: 2, depDelay: 600 },
        { seq: 3, depDelay: 600 },
      ],
      'V',
    ),
  ],
  now = NOW,
): RtSnapshot {
  const day = tripIndex(D0, TRIPS)
  day.ll = day.stops.flatMap((s) => LL[s as keyof typeof LL])
  const decode = (es: Parameters<typeof feed>[1]) => fromBinary(FeedMessageSchema, feed(now, es))
  return buildSnapshot({
    seq: 1,
    nowMs: now * 1000,
    indexes: { ferry: new ModeIndex('ferry', [day]) },
    tripUpdates: [{ mode: 'ferry', feed: decode(tus) }],
    vehiclePositions: [{ mode: 'ferry', feed: decode(vehicles) }],
    alerts: [],
    ferryGuards: guards,
  }).snapshot
}

const board = (snap: RtSnapshot): Departure[] =>
  mergeDepartures([stopDay(D0, 'A', TRIPS)], snap, { nowS: NOW, rtState: 'live', mode: 'ferry' }).filter(
    (d) => d.tripInstance.startsWith('T@'),
  )

describe('vehicle provenance for the passed-stop guard (Codex r1 #2)', () => {
  const key = `T@${D0}`

  it.each([
    [
      'another run (start_time 18:00, an incompatible instance)',
      { tripId: 'T', startDate: D0, startTime: '18:00:00' },
    ],
    ['an unknown trip_id', { tripId: 'NOPE', startDate: D0, routeId: 'F1-18' }],
    ['a route only', { routeId: 'F1-18' }],
  ])('a position naming %s is never tied to this trip by vehicle id', (_, trip) => {
    const snap = build([vp(trip)])
    expect(snap.vehicles[0]?.tripKey).not.toBe(key)
    // The trip keeps the feed's updates, and its delayed boarding row stays LIVE (it was dropped before the fix).
    expect(snap.trips[key]).toEqual(build([vp(trip)], false).trips[key])
    expect(board(snap)).toMatchObject([{ status: 'live', estDep: epoch(D0, '16:10:00') }])
  })

  it('a position with no trip descriptor at all is tied by the vehicle id the trip update names', () => {
    const snap = build([vp(undefined)])
    expect(snap.vehicles[0]?.tripKey).toBeUndefined()
    expect(snap.trips[key]?.updates.map((u) => [u.seq, u.rel])).toEqual([
      [1, 'NO_DATA'],
      [2, 'NO_DATA'],
      [3, 'SCHEDULED'],
    ])
  })

  it('a position that matches this trip is used', () => {
    const snap = build([vp({ tripId: 'T', startDate: D0, startTime: '16:00:00' })])
    expect(snap.vehicles[0]?.tripKey).toBe(key)
    expect(snap.trips[key]?.updates[0]?.rel).toBe('NO_DATA')
  })
})

// A duplicate of T18 started at 16:00 (so its timetable is T's), with the same delay stated at every stop.
const dupTu = (delay: number) => {
  const ent = tripUpdate(
    'dup',
    { tripId: 'T18', startDate: D0, startTime: '18:00:00', routeId: 'F1-18', scheduleRelationship: 6 },
    [
      { seq: 1, stopId: 'A', depDelay: delay },
      { seq: 2, stopId: 'B', depDelay: delay },
      { seq: 3, stopId: 'C', depDelay: delay },
    ],
  )
  ;(ent.tripUpdate as { tripProperties?: unknown }).tripProperties = {
    tripId: 'DUP',
    startDate: D0,
    startTime: '16:00:00',
  }
  return ent
}
const rows = (snap: RtSnapshot, nowS: number, from = 'A') =>
  mergeDepartures([stopDay(D0, from, TRIPS)], snap, {
    nowS,
    rtState: 'live',
    mode: 'ferry',
    toStopIds: new Set(['C']),
  }).filter((d) => d.tripInstance.startsWith('rt:'))

describe('capped DUPLICATED ferry trip (Codex r1 #3)', () => {
  it('is a scheduled row with no estimate, kept as unknown past its timetable while the feed has it coming', () => {
    const snap = build([], true, [dupTu(2880)])
    const stops = snap.trips[`rt:DUP@${D0}`]?.added?.stops
    expect(stops?.[0]).toMatchObject({ dep: epoch(D0, '16:00:00'), raw: epoch(D0, '16:48:00') })
    expect(rows(snap, epoch(D0, '15:55:00'))).toMatchObject([
      { status: 'scheduled', estDep: null, schedDep: epoch(D0, '16:00:00'), estArrTo: null },
    ])
    expect(rows(snap, epoch(D0, '16:20:00'))).toMatchObject([{ status: 'unknown', estDep: null }])
    expect(rows(snap, epoch(D0, '16:49:00'))).toEqual([])
  })

  it('within 20 min it stays LIVE as before', () => {
    const snap = build([], true, [dupTu(600)])
    expect(rows(snap, epoch(D0, '15:55:00'))).toMatchObject([
      { status: 'live', estDep: epoch(D0, '16:10:00') },
    ])
  })
})

describe('no early times on a DUPLICATED ferry before it leaves its first stop (Codex r2 #4)', () => {
  const at1545 = epoch(D0, '15:45:00')

  it('a duplicate timetabled to start 16:00 with a live 15:50 departure shows no earlier than 16:00 at 15:45', () => {
    const snap = build([], true, [dupTu(-600)], at1545)
    expect(snap.trips[`rt:DUP@${D0}`]?.added?.stops.map((s) => [s.arr, s.dep])).toEqual([
      [epoch(D0, '16:00:00'), epoch(D0, '16:00:00')],
      [epoch(D0, '16:10:00'), epoch(D0, '16:10:00')],
      [epoch(D0, '16:20:00'), epoch(D0, '16:20:00')],
    ])
    const [row] = rows(snap, at1545)
    expect(row).toMatchObject({
      status: 'live',
      estDep: epoch(D0, '16:00:00'),
      estArrTo: epoch(D0, '16:20:00'),
    })
    expect(row?.estDep).toBeGreaterThanOrEqual(epoch(D0, '16:00:00'))
    // Without the guard the feed's 15:50 would show.
    expect(rows(build([], false, [dupTu(-600)], at1545), at1545)).toMatchObject([
      { estDep: epoch(D0, '15:50:00') },
    ])
  })

  it('late estimates before departure, and early ones once it has left, are kept as the feed gives them', () => {
    expect(rows(build([], true, [dupTu(300)], at1545), at1545)).toMatchObject([
      { estDep: epoch(D0, '16:05:00') },
    ])
    // At 16:00:10 the duplicate has left its first stop: a 10-min-early B (16:00) is the feed's to give.
    const after = epoch(D0, '16:00:10')
    expect(rows(build([], true, [dupTu(-600)], after), after, 'B')).toMatchObject([
      { status: 'live', estDep: epoch(D0, '16:00:00') },
    ])
  })

  it('an ADDED ferry trip has no timetable to clamp to, so it is left as the feed gives it', () => {
    const added = tripUpdate(
      'add',
      { tripId: 'NEW', startDate: D0, routeId: 'F1-18', scheduleRelationship: 1 },
      [
        { stopId: 'A', depTime: epoch(D0, '15:50:00') },
        { stopId: 'C', arrTime: epoch(D0, '16:10:00') },
      ],
    )
    const snap = build([], true, [added], at1545)
    expect(snap.trips[`rt:NEW@${D0}`]?.added?.stops[0]).toMatchObject({ dep: epoch(D0, '15:50:00') })
  })
})

describe('a DUPLICATED ferry whose updates name stops by stop_id only (Codex r3 #2)', () => {
  // A duplicate of `original` started at 16:00, its updates carrying stop_id and absolute times, no stop_sequence.
  type Stu = Parameters<typeof tripUpdate>[2]
  const dupById = (stus: Stu, original = 'T18', origStart = '18:00:00') => {
    const ent = tripUpdate(
      'dup',
      { tripId: original, startDate: D0, startTime: origStart, routeId: 'F1-18', scheduleRelationship: 6 },
      stus,
    )
    ;(ent.tripUpdate as { tripProperties?: unknown }).tripProperties = {
      tripId: 'DUP',
      startDate: D0,
      startTime: '16:00:00',
    }
    return ent
  }
  const at = (hms: string) => epoch(D0, hms)
  const times = (snap: RtSnapshot) =>
    snap.trips[`rt:DUP@${D0}`]?.added?.stops.map((x) => [x.stopId, x.dep, x.raw])
  const at1545 = at('15:45:00')

  it('before it leaves its first stop, a stop-id-only 15:50 shows no earlier than its 16:00 timetable', () => {
    const stus = [
      { stopId: 'A', depTime: at('15:50:00') },
      { stopId: 'B', arrTime: at('16:00:00'), depTime: at('16:00:00') },
      { stopId: 'C', arrTime: at('16:10:00') },
    ]
    expect(times(build([], true, [dupById(stus)], at1545))).toEqual([
      ['A', at('16:00:00'), undefined],
      ['B', at('16:10:00'), undefined],
      ['C', at('16:20:00'), undefined],
    ])
    expect(rows(build([], true, [dupById(stus)], at1545), at1545)).toMatchObject([
      { status: 'live', estDep: at('16:00:00') },
    ])
    // Without the guards the feed's 15:50 shows.
    expect(rows(build([], false, [dupById(stus)], at1545), at1545)).toMatchObject([
      { estDep: at('15:50:00') },
    ])
  })

  it('a stop-id-only time 48 min off its timetable is capped: scheduled with no estimate, kept via raw', () => {
    const stus = [
      { stopId: 'A', depTime: at('16:48:00') },
      { stopId: 'B', arrTime: at('16:58:00'), depTime: at('16:58:00') },
      { stopId: 'C', arrTime: at('17:08:00') },
    ]
    const snap = build([], true, [dupById(stus)])
    expect(times(snap)).toEqual([
      ['A', at('16:00:00'), at('16:48:00')],
      ['B', at('16:10:00'), at('16:58:00')],
      ['C', at('16:20:00'), at('17:08:00')],
    ])
    expect(rows(snap, at('15:55:00'))).toMatchObject([
      { status: 'scheduled', estDep: null, estArrTo: null, keepUntil: at('16:48:00') },
    ])
  })

  it('a stop id the original visits twice, or not at all, names no timetable stop: left as the feed gives it', () => {
    // L calls at A twice: ambiguous.
    const loop = dupById(
      [
        { stopId: 'A', depTime: at('15:50:00') },
        { stopId: 'B', arrTime: at('16:10:00'), depTime: at('16:10:00') },
      ],
      'L',
      '19:00:00',
    )
    expect(times(build([], true, [loop], at1545))?.[0]).toEqual(['A', at('15:50:00'), undefined])
    // T18 never calls at D: unknown.
    const off = dupById([
      { stopId: 'D', depTime: at('15:50:00') },
      { stopId: 'C', arrTime: at('16:20:00') },
    ])
    expect(times(build([], true, [off], at1545))?.[0]).toEqual(['D', at('15:50:00'), undefined])
  })
})
