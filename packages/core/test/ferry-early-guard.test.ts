/**
 * The ferry early-estimate floor in guardFerryTrip (BNE-3), built on the 20 Dec 2026 06:00 AEST evidence from QA run
 * 2026-12-20-0600-weekly-deep (test/fixtures/f01-20261220-0600.json): both F1 boats were STOPPED_AT their first
 * terminal after the scheduled first-stop departure, and Riverside showed them 12-13 min early.
 *
 * The fixture holds the board result and the vessel positions, not the raw trip updates. The RtTrip below is
 * reconstructed from them: the feed's delay at Riverside (estimate minus timetable on the board) stated at an
 * upstream stop and left to propagate, the way predictStop reads it. The static pattern is the same trip in
 * schedule-data/latest.json (stop ids and times, shifted to 20 Dec; Riverside is seq 8 at 06:38 and seq 10 at 06:45,
 * as on the board). Terminal coordinates are TransLink's (the edge test fixture's stops.txt).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  FERRY_EARLY_TOLERANCE_S,
  FERRY_GPS_MAX_AGE_S,
  guardFerryTrip,
  type PatternStop,
  passedBefore,
  predictStop,
  type RtStopUpdate,
  type RtTrip,
  terminalAt,
  type Vehicle,
} from '../src/index.ts'

interface Fixture {
  nowS: number
  board: Array<{ tripInstance: string; stopSequence: number; schedDep: number; estDep: number }>
  vehicles: Array<Vehicle & { label: string }>
  patterns: Record<string, Array<[number, string, number]>>
  terminals: Record<string, [number, number, string]>
}
const FX = JSON.parse(
  readFileSync(new URL('./fixtures/f01-20261220-0600.json', import.meta.url), 'utf8'),
) as Fixture

const COORDS = new Map<string, readonly [number, number]>(
  Object.entries(FX.terminals).map(([id, [lat, lon]]) => [id, [lat, lon] as const]),
)
const NOW = FX.nowS // rtSourceTimestamp of the 06:00 sample, 06:00:50 AEST
const KURILPA = '37622103-BCC 26_27-42971@20261220' // F1 UQ St Lucia → Northshore Hamilton, Riverside seq 8
const MIANJIN = '37622156-BCC 26_27-42971@20261220' // F1 Northshore Hamilton → UQ St Lucia, Riverside seq 10
const RIVERSIDE = '317590'
const TOL = 120

const patternOf = (key: string): PatternStop[] =>
  (FX.patterns[key] as Array<[number, string, number]>).map(([seq, stopId, t]) => ({
    seq,
    stopId,
    arr: t,
    dep: t,
  }))
const seqOf = (p: PatternStop[], stopId: string) => (p.find((s) => s.stopId === stopId) as PatternStop).seq
const vessel = (key: string): Vehicle => FX.vehicles.find((v) => v.tripKey === key) as Vehicle
const boardRow = (key: string) => FX.board.find((r) => r.tripInstance === key) as Fixture['board'][number]
/** The vessel parked at a terminal, `ageS` seconds before NOW. */
const parkedAt = (key: string, stopId: string, ageS = 5): Vehicle => {
  const [lat, lon] = COORDS.get(stopId) as readonly [number, number]
  return { ...vessel(key), lat, lon, ts: NOW - ageS }
}
const trip = (key: string, updates: RtStopUpdate[]): RtTrip => ({
  key,
  rel: 'SCHEDULED',
  ts: NOW,
  vehicleId: vessel(key).id,
  updates,
})
/** The feed's delay at Riverside on the board, stated at one upstream stop and propagated from there. */
const feedDelay = (key: string) => boardRow(key).estDep - boardRow(key).schedDep
const stated = (seq: number, delay: number): RtStopUpdate => ({
  seq,
  rel: 'SCHEDULED',
  arrDelay: delay,
  depDelay: delay,
})
const shown = (t: RtTrip, p: PatternStop[], seq: number) => {
  const s = p.find((x) => x.seq === seq) as PatternStop
  return predictStop(t, seq, s.arr, s.dep, 'live', 'dep', 'ferry')
}
const guard = (t: RtTrip, p: PatternStop[], vs: Vehicle[], nowS = NOW) =>
  guardFerryTrip(t, p, vs, COORDS, nowS)

describe('BNE-3 evidence: boats still at their first terminal after the scheduled departure', () => {
  it('the 06:00 positions resolve to the first terminals, decisively', () => {
    expect(terminalAt(vessel(KURILPA).lat, vessel(KURILPA).lon, COORDS)).toBe('319665') // UQ St Lucia
    expect(terminalAt(vessel(MIANJIN).lat, vessel(MIANJIN).lon, COORDS)).toBe('318002') // Northshore Hamilton
    expect(passedBefore(patternOf(KURILPA), [vessel(KURILPA)], COORDS, NOW)).toBe(1)
    expect(passedBefore(patternOf(MIANJIN), [vessel(MIANJIN)], COORDS, NOW)).toBe(1)
  })

  for (const [name, key, riversideSeq, board] of [
    ['Kurilpa II at UQ St Lucia', KURILPA, 8, '06:38'],
    ['Mianjin II at Northshore Hamilton', MIANJIN, 10, '06:45'],
  ] as const) {
    it(`${name}: no stop is earlier than its timetable, Riverside shows ${board}`, () => {
      const p = patternOf(key)
      const row = boardRow(key)
      expect(row.stopSequence).toBe(riversideSeq)
      expect(row.schedDep).toBe((p.find((x) => x.seq === riversideSeq) as PatternStop).dep) // 06:38 / 06:45 AEST
      expect(row.estDep - row.schedDep).toBeLessThan(-600) // the feed was 11+ min early
      // The scheduled first-stop departure (06:00) is behind us, so the old clock rule no longer applies.
      expect(NOW).toBeGreaterThan((p[0] as PatternStop).dep)
      // The feed states the early delay at the next stop and lets it propagate (a reconstruction, see above).
      const t = trip(key, [stated(2, feedDelay(key))])
      expect(shown(t, p, riversideSeq).estDep).toBe(row.estDep) // as the feed gave it: the bug

      const g = guard(t, p, [vessel(key)])
      for (const s of p) {
        const est = shown(g, p, s.seq).estDep
        if (est != null) expect(est).toBeGreaterThanOrEqual(s.dep)
      }
      expect(shown(g, p, riversideSeq)).toMatchObject({ status: 'live', estDep: row.schedDep })
    })
  }

  it('the same boat, a minute later and still parked: the track from 06:02 stays on the timetable', () => {
    // f01-track.json at 06:02:02 still has both STOPPED_AT the origin terminals (positions 06:00:55 / 06:00:56).
    const p = patternOf(KURILPA)
    const t = trip(KURILPA, [stated(2, feedDelay(KURILPA))])
    const later = NOW + 72
    const g = guard(t, p, [{ ...vessel(KURILPA), ts: later - 7 }], later)
    expect(shown(g, p, 8).estDep).toBe(boardRow(KURILPA).schedDep)
  })
})

describe('early window: kept only when GPS has the vessel at the stop or the one before', () => {
  const p = patternOf(KURILPA)
  const WEST_END = seqOf(p, '317574') // 2
  const GUYATT = seqOf(p, '317572') // 3
  const QUT = seqOf(p, '319637') // 7, the stop before Riverside
  const RS = seqOf(p, RIVERSIDE) // 8
  const early12 = -735 // the feed's delay at Riverside on the board
  const sched = (seq: number) => (p.find((s) => s.seq === seq) as PatternStop).dep

  it('a boat at West End or Guyatt Park with the feed 12 min early at Riverside: Riverside is floored', () => {
    for (const at of ['317574', '317572']) {
      const t = trip(KURILPA, [stated(seqOf(p, at), early12)])
      const g = guard(t, p, [parkedAt(KURILPA, at)])
      expect(shown(g, p, RS)).toMatchObject({ status: 'live', estDep: sched(RS) - TOL })
    }
  })
  it('the stop it is at and the next one keep their earliness; the one after is floored', () => {
    const t = trip(KURILPA, [stated(WEST_END, early12)])
    const g = guard(t, p, [parkedAt(KURILPA, '317574')])
    expect(shown(g, p, WEST_END).estDep).toBe(sched(WEST_END) + early12)
    expect(shown(g, p, GUYATT).estDep).toBe(sched(GUYATT) + early12) // propagated, one stop ahead
    expect(shown(g, p, GUYATT + 1).estDep).toBe(sched(GUYATT + 1) - TOL)
  })
  it('a boat at the stop before Riverside keeps its earliness there, and no further', () => {
    const t = trip(KURILPA, [stated(QUT, early12)])
    const g = guard(t, p, [parkedAt(KURILPA, '319637')])
    expect(shown(g, p, RS).estDep).toBe(sched(RS) + early12)
    // Past Riverside the propagated earliness is floored (propagated floor, see below).
    expect(shown(g, p, RS + 1).estDep).toBe(sched(RS + 1) - TOL)
  })
  it('a boat in transit (no terminal decided) is floored everywhere early', () => {
    const [aLat, aLon] = COORDS.get('319665') as readonly [number, number]
    const [bLat, bLon] = COORDS.get('317574') as readonly [number, number]
    const midway = { ...vessel(KURILPA), lat: (aLat + bLat) / 2, lon: (aLon + bLon) / 2, ts: NOW - 5 }
    expect(terminalAt(midway.lat, midway.lon, COORDS)).toBeNull()
    const t = trip(KURILPA, [stated(WEST_END, early12)])
    const g = guard(t, p, [midway])
    for (const s of p.slice(1)) expect(shown(g, p, s.seq).estDep).toBe(s.dep - TOL)
  })
  it('a stale or missing position is floored too', () => {
    const t = trip(KURILPA, [stated(WEST_END, early12)])
    const stale = parkedAt(KURILPA, '317574', FERRY_GPS_MAX_AGE_S + 1)
    for (const vs of [[stale], []]) expect(shown(guard(t, p, vs), p, RS).estDep).toBe(sched(RS) - TOL)
  })
  it('a boat several stops back is floored', () => {
    const t = trip(KURILPA, [stated(WEST_END, early12)])
    const g = guard(t, p, [parkedAt(KURILPA, '317574')])
    expect(shown(g, p, RS - 1).estDep).toBe(sched(RS - 1) - TOL)
    expect(shown(g, p, RS).estDep).toBe(sched(RS) - TOL)
  })
  it('stops before the boat keep the passed-stop treatment (NO_DATA, shown as the timetable)', () => {
    const t = trip(KURILPA, [stated(1, early12)])
    const g = guard(t, p, [parkedAt(KURILPA, '317572')])
    expect(shown(g, p, 1).status).toBe('scheduled')
    expect(shown(g, p, WEST_END).status).toBe('scheduled')
    expect(g.updates.find((u) => u.seq === WEST_END)?.rel).toBe('NO_DATA')
  })
})

describe('the floor holds for stated and propagated earliness', () => {
  const p = patternOf(KURILPA)
  const RS = 8
  const sched = (seq: number) => (p.find((s) => s.seq === seq) as PatternStop).dep
  const [aLat, aLon] = COORDS.get('319665') as readonly [number, number]
  const [bLat, bLon] = COORDS.get('317574') as readonly [number, number]
  const inTransit = {
    ...vessel(KURILPA),
    lat: (aLat + bLat) / 2,
    lon: (aLon + bLon) / 2,
    ts: NOW - 5,
  }

  it('stated at Riverside itself', () => {
    const t = trip(KURILPA, [stated(RS, -735)])
    expect(shown(guard(t, p, [inTransit]), p, RS)).toMatchObject({ status: 'live', estDep: sched(RS) - TOL })
  })
  it('propagated to Riverside from an upstream update', () => {
    const t = trip(KURILPA, [stated(2, -735)])
    expect(shown(t, p, RS).estDep).toBe(sched(RS) - 735) // as the feed gave it
    expect(shown(guard(t, p, [inTransit]), p, RS)).toMatchObject({ status: 'live', estDep: sched(RS) - TOL })
  })
  it('the floor carries on downstream: stops after it propagate the floor, not the original delay', () => {
    const t = trip(KURILPA, [stated(2, -735)])
    const g = guard(t, p, [inTransit])
    for (const s of p.slice(1)) expect(shown(g, p, s.seq).estDep).toBe(s.dep - TOL)
  })
  it('a later stated update after the floor still governs its own stops', () => {
    // Early at stop 2 (floored), then on time at stop 5 and late at stop 8: the later ones are untouched.
    const t = trip(KURILPA, [stated(2, -735), stated(5, 0), stated(8, 300)])
    const g = guard(t, p, [inTransit])
    expect(shown(g, p, 3).estDep).toBe(sched(3) - TOL)
    expect(shown(g, p, 6).estDep).toBe(sched(6)) // propagated 0 from stop 5
    expect(shown(g, p, 8).estDep).toBe(sched(8) + 300)
  })
  it('stated absolute times are floored as well as stated delays', () => {
    const t = trip(KURILPA, [
      {
        seq: RS,
        rel: 'SCHEDULED',
        arr: sched(RS) - 600,
        dep: sched(RS) - 600,
        arrDelay: -600,
        depDelay: -600,
      },
    ])
    const g = guard(t, p, [inTransit])
    expect(g.updates[0]).toMatchObject({
      arr: sched(RS) - TOL,
      dep: sched(RS) - TOL,
      arrDelay: -TOL,
      depDelay: -TOL,
    })
  })
  it('the tolerance is 120 s, and exactly 120 s early is left alone', () => {
    expect(FERRY_EARLY_TOLERANCE_S).toBe(120)
    const ok = trip(KURILPA, [stated(RS, -TOL)])
    expect(guard(ok, p, [inTransit])).toBe(ok)
    const over = trip(KURILPA, [stated(RS, -TOL - 1)])
    expect(shown(guard(over, p, [inTransit]), p, RS).estDep).toBe(sched(RS) - TOL)
  })
})

describe('what the floor leaves exactly as the feed gave it', () => {
  const p = patternOf(KURILPA)
  const sched = (seq: number) => (p.find((s) => s.seq === seq) as PatternStop).dep
  const [aLat, aLon] = COORDS.get('319665') as readonly [number, number]
  const [bLat, bLon] = COORDS.get('317574') as readonly [number, number]
  const inTransit = { ...vessel(KURILPA), lat: (aLat + bLat) / 2, lon: (aLon + bLon) / 2, ts: NOW - 5 }

  it('late estimates, in transit and at the origin', () => {
    const late = trip(KURILPA, [stated(2, 300), stated(8, 900)])
    expect(guard(late, p, [inTransit])).toBe(late)
    expect(guard(late, p, [vessel(KURILPA)])).toBe(late)
    expect(guard(late, p, [])).toBe(late)
  })
  it('a trip with nothing to clamp returns the same object (within the tolerance, or none)', () => {
    const t = trip(KURILPA, [stated(2, -90), stated(8, 0)])
    expect(guard(t, p, [inTransit])).toBe(t)
  })
  it('an estimate the 20-minute cap rejects is not promoted to a live estimate', () => {
    const t = trip(KURILPA, [stated(8, -1500)])
    const g = guard(t, p, [inTransit])
    expect(g).toBe(t)
    expect(shown(g, p, 8)).toMatchObject({ status: 'scheduled', estDep: null })
    const propagated = trip(KURILPA, [stated(2, -1500)])
    expect(guard(propagated, p, [inTransit])).toBe(propagated)
    expect(shown(propagated, p, 8).status).toBe('scheduled')
  })
  it('SKIPPED stops stay skipped, and the stops around them are floored', () => {
    const t = trip(KURILPA, [stated(2, -735), { seq: 5, rel: 'SKIPPED' }])
    const g = guard(t, p, [inTransit])
    expect(shown(g, p, 5).status).toBe('skipped')
    expect(shown(g, p, 4).estDep).toBe(sched(4) - TOL)
    expect(shown(g, p, 6).estDep).toBe(sched(6) - TOL)
  })
  it('CANCELED and DELETED trips', () => {
    for (const rel of ['CANCELED', 'DELETED'] as const) {
      const t = { ...trip(KURILPA, [stated(2, -735)]), rel }
      expect(guard(t, p, [vessel(KURILPA)])).toBe(t)
    }
  })
  it('a boat parked at its first terminal is floored to the timetable even at the next stop', () => {
    // Stop 2 is "the stop after the one it is at", which would be kept in the window: the origin rule wins.
    const t = trip(KURILPA, [stated(2, -120)])
    const g = guard(t, p, [vessel(KURILPA)])
    expect(shown(g, p, 2).estDep).toBe(sched(2))
    expect(shown(g, p, 8).estDep).toBe(sched(8))
  })
  it('a GPS-fresh boat at its first terminal with a late departure keeps the late estimate', () => {
    const t = trip(KURILPA, [stated(1, 240), stated(2, 300)])
    expect(guard(t, p, [vessel(KURILPA)])).toBe(t)
  })
  it('another vessel, or one on another trip, is not the boat (no position for this trip)', () => {
    const other = { ...vessel(KURILPA), tripKey: MIANJIN }
    const t = trip(KURILPA, [stated(2, -735)])
    expect(shown(guard(t, p, [other]), p, 8).estDep).toBe(sched(8) - TOL)
  })
})

describe('updates on sequences the pattern lacks govern as predictStop reads them', () => {
  const full = patternOf(KURILPA)
  // A synthetic three-stop pattern, as the reviewer reproduced it: arr = dep = 10000 + seq * 300.
  const tiny: PatternStop[] = [1, 2, 3].map((seq) => ({
    seq,
    stopId: `S${seq}`,
    arr: 10_000 + seq * 300,
    dep: 10_000 + seq * 300,
  }))
  const tinyTrip = (updates: RtStopUpdate[]) => trip(KURILPA, updates)
  const seq0: RtStopUpdate = { seq: 0, rel: 'SCHEDULED', depDelay: -600 }

  it('an update before the first stop that is early is floored after departure (nowS 12000)', () => {
    const t = tinyTrip([seq0])
    expect(shown(t, tiny, 3).estDep).toBe(10_300 + 600 - 600) // as the feed gave it: 10 min early
    const g = guard(t, tiny, [], 12_000)
    expect(shown(g, tiny, 3)).toMatchObject({ status: 'live', estDep: 10_900 - TOL })
    for (const s of tiny) expect(shown(g, tiny, s.seq).estDep).toBe(s.dep - TOL)
  })
  it('and to the timetable before the first stop departs (nowS 10000)', () => {
    const g = guard(tinyTrip([seq0]), tiny, [], 10_000)
    for (const s of tiny) expect(shown(g, tiny, s.seq).estDep).toBe(s.dep)
  })
  it('and to the timetable for a boat at its first terminal, whatever the clock says', () => {
    const t = trip(KURILPA, [seq0])
    const g = guard(t, full, [vessel(KURILPA)])
    for (const s of full) expect(shown(g, full, s.seq).estDep).toBe(s.dep)
  })
  it('a late update before the first stop is left alone (same object)', () => {
    const t = tinyTrip([{ seq: 0, rel: 'SCHEDULED', depDelay: 300 }])
    expect(guard(t, tiny, [], 12_000)).toBe(t)
  })
  it('an early update between two pattern stops governs the next stop, which is floored', () => {
    // Pattern 1, 2, 4, 5 with an update at 3 (a stop the pattern lacks): predictStop reads it for stops 4 and 5.
    const sparse = full.filter((s) => s.seq !== 3)
    const t = trip(KURILPA, [{ seq: 3, rel: 'SCHEDULED', depDelay: -600 }])
    expect(shown(t, sparse, 4).estDep).toBe((sparse[2] as PatternStop).dep - 600)
    const g = guard(t, sparse, [], NOW)
    for (const s of sparse.filter((x) => x.seq >= 4)) expect(shown(g, sparse, s.seq).estDep).toBe(s.dep - TOL)
  })
  it('NO_DATA on a sequence the pattern lacks still ends propagation: no estimate is made where there was none', () => {
    const sparse = full.filter((s) => s.seq !== 3) // sequences 1, 2, 4, 5, ...
    const t = trip(KURILPA, [stated(2, -600), { seq: 3, rel: 'NO_DATA' }])
    const at2 = parkedAt(KURILPA, '317574') // the stop of sequence 2
    expect(shown(t, sparse, 4)).toMatchObject({ status: 'scheduled', estDep: null }) // as the feed gave it
    const g = guard(t, sparse, [at2])
    for (const s of sparse.filter((x) => x.seq >= 4))
      expect(shown(g, sparse, s.seq)).toMatchObject({ status: 'scheduled', estDep: null })
    expect(g.updates.some((u) => u.seq >= 4)).toBe(false)
    // The stop the boat is at keeps its earliness (the window), so only the guard's own insert is in question.
    expect(shown(g, sparse, 2).estDep).toBe((sparse[1] as PatternStop).dep - 600)
  })
  it('a SKIPPED update between stops stays transparent: the delay before it still propagates and is floored', () => {
    const sparse = full.filter((s) => s.seq !== 3)
    const t = trip(KURILPA, [stated(2, -600), { seq: 3, rel: 'SKIPPED' }])
    const g = guard(t, sparse, [], NOW)
    for (const s of sparse.filter((x) => x.seq >= 2)) expect(shown(g, sparse, s.seq).estDep).toBe(s.dep - TOL)
  })
})
