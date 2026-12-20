/**
 * F-01 (7 Dec 2026): TransLink's SEQ ferry GTFS-RT attaches some vessels to the wrong trip, and the board showed
 * phantom rows ("16:08, 46 min late" for a CityCat GPS had already placed past Riverside). These run the real feeds
 * captured at 16:25 AEST (fixtures/ferry-trip-match, see its README) through the hub's buildSnapshot and core's
 * mergeDepartures, as the Worker does, with and without the ferry live-estimate guards.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type Departure,
  gtfsTimeToSeconds,
  gtfsToEpoch,
  type Mode,
  mergeDepartures,
  type RtSnapshot,
  type StaticStopDay,
  type TripIndexDay,
} from '@bft/core'
import { fromBinary } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { type SynthTrip, stopDay, tripIndex } from '../../../packages/core/test/helpers.ts'
import { FeedMessageSchema } from '../src/gen/gtfs-realtime_pb.js'
import { buildSnapshot, ModeIndex } from '../src/rt/build.ts'

const DIR = join(import.meta.dirname, 'fixtures', 'ferry-trip-match')
const DATE = '20261207'
const RIVERSIDE = '317590'
const SOUTH_BANK = '321666'

/** Minimal CSV reader (quoted fields may hold commas). */
function csv(name: string): Array<Record<string, string>> {
  const lines = readFileSync(join(DIR, name), 'utf8').trim().split('\n')
  const split = (line: string) => {
    const out: string[] = []
    let cur = ''
    let quoted = false
    for (const ch of line) {
      if (ch === '"') quoted = !quoted
      else if (ch === ',' && !quoted) {
        out.push(cur)
        cur = ''
      } else cur += ch
    }
    out.push(cur)
    return out
  }
  const head = split(lines[0] as string)
  return lines.slice(1).map((l) => {
    const cells = split(l)
    return Object.fromEntries(head.map((h, i) => [h, cells[i] ?? '']))
  })
}

const stops = csv('stops.txt')
const tripRows = csv('trips.txt')
const stopTimes = csv('stop_times.txt')

const TRIPS: SynthTrip[] = tripRows.map((t) => {
  const rows = stopTimes.filter((r) => r.trip_id === t.trip_id)
  return {
    id: t.trip_id as string,
    route: t.route_id as string,
    dir: Number(t.direction_id) as 0 | 1,
    headsign: t.trip_headsign as string,
    stops: rows.map((r) => [r.stop_id, r.arrival_time, r.departure_time] as [string, string, string]),
    seqs: rows.map((r) => Number(r.stop_sequence)),
    pickup: Object.fromEntries(rows.map((r, i) => [i, Number(r.pickup_type) === 1 ? 1 : 0])),
    dropOff: Object.fromEntries(rows.map((r, i) => [i, Number(r.drop_off_type) === 1 ? 1 : 0])),
  }
})

/** The day's trip index with every ferry terminal's coordinates (TripIndexDay.ll), as the pipeline now writes it. */
function index(withCoords = true): ModeIndex {
  const day: TripIndexDay = tripIndex(DATE, TRIPS)
  // Every platform of the day, not only those this trimmed subset visits: the guard weighs all terminals.
  for (const s of stops) if (!day.stops.includes(s.stop_id as string)) day.stops.push(s.stop_id as string)
  if (withCoords) {
    const byId = new Map(stops.map((s) => [s.stop_id, s]))
    day.ll = day.stops.flatMap((id) => [Number(byId.get(id)?.stop_lat), Number(byId.get(id)?.stop_lon)])
  }
  return new ModeIndex('ferry', [day])
}

const tu = fromBinary(FeedMessageSchema, readFileSync(join(DIR, 'TripUpdates.pb')))
const vp = fromBinary(FeedMessageSchema, readFileSync(join(DIR, 'VehiclePositions.pb')))
/** The feed header's own time (16:25:10 AEST): the hub's clock when it built this snapshot. */
const NOW_S = Number(tu.header?.timestamp)

function snapshot(guards: boolean, withCoords = true): RtSnapshot {
  return buildSnapshot({
    seq: 1,
    nowMs: NOW_S * 1000,
    indexes: { ferry: index(withCoords) },
    tripUpdates: [{ mode: 'ferry', feed: tu }],
    vehiclePositions: [{ mode: 'ferry', feed: vp }],
    alerts: [],
    ferryGuards: guards,
  }).snapshot
}

const days = new Map<string, StaticStopDay>()
const dayFor = (stop: string) => {
  let d = days.get(stop)
  if (!d) {
    d = stopDay(DATE, stop, TRIPS)
    days.set(stop, d)
  }
  return d
}

/**
 * The board at `stop`. `graceS` defaults to the whole afternoon, so departed rows stay listed and the comparison is
 * about what the guards do, not about the board's own "already gone" cut-off.
 */
function board(stop: string, snap: RtSnapshot, mode: Mode | undefined, graceS = 4 * 3600): Departure[] {
  return mergeDepartures([dayFor(stop)], snap, {
    nowS: NOW_S,
    rtState: 'live',
    graceS,
    ...(mode ? { mode } : {}),
  })
}

const row = (deps: Departure[], tripPrefix: string) =>
  deps.find((d) => d.tripInstance.startsWith(`${tripPrefix}-`)) as Departure
const at = (hms: string) => gtfsTimeToSeconds(hms) as number

const guarded = snapshot(true)
const raw = snapshot(false)
// Before: the raw feed with the old rules (no mode, so the 1-hour unstated cap only). After: guards plus ferry cap.
const before = { riv: board(RIVERSIDE, raw, undefined), sb: board(SOUTH_BANK, raw, undefined) }
const after = { riv: board(RIVERSIDE, guarded, 'ferry'), sb: board(SOUTH_BANK, guarded, 'ferry') }

describe('F-01 real feed, 16:25 AEST 7 Dec 2026', () => {
  it('reproduces the phantoms without the guards (the captured API output)', () => {
    // riv2.json showed 39404298 at Riverside as LIVE 16:54:20 (+46 min) and 39404180 as LIVE +48 min.
    expect(row(before.riv, '39404298')).toMatchObject({ status: 'live' })
    expect((row(before.riv, '39404298').estDep as number) - row(before.riv, '39404298').schedDep).toBe(2780)
    expect(row(before.riv, '39404180')).toMatchObject({ status: 'live' })
    expect((row(before.riv, '39404259').estDep as number) - row(before.riv, '39404259').schedDep).toBe(-784)
  })

  it('39404298 (Mianjin II at New Farm Park): scheduled, no estimate, at Riverside and South Bank', () => {
    for (const deps of [after.riv, after.sb]) {
      const r = row(deps, '39404298')
      expect(r).toBeDefined()
      expect(r).toMatchObject({ status: 'scheduled', estDep: null })
    }
  })

  it('39404298 is passed by GPS alone: without the cap its passed stops still show no estimate', () => {
    // Board with no mode (old 1-hour cap), on the guarded snapshot: only the GPS guard can have removed it.
    expect(row(board(RIVERSIDE, guarded, undefined), '39404298')).toMatchObject({
      status: 'scheduled',
      estDep: null,
    })
    expect(row(board(SOUTH_BANK, guarded, undefined), '39404298')).toMatchObject({ status: 'scheduled' })
    // The stops it hasn't reached keep the feed's update (the cap, not the GPS guard, decides those).
    const trip = guarded.trips[`${TRIPS.find((t) => t.id.startsWith('39404298-'))?.id}@${DATE}`]
    expect(trip?.updates.filter((u) => u.rel === 'NO_DATA').map((u) => u.seq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ])
    expect(trip?.updates.find((u) => u.seq === 12)?.depDelay).toBe(2410)
  })

  it('39404180 (claimed by Kuluwin at Milton and Mahreel at Hawthorne): scheduled at Riverside by the cap', () => {
    expect(row(after.riv, '39404180')).toMatchObject({ status: 'scheduled', estDep: null })
    // The two positions disagree, so the GPS guard decides nothing: the record is the feed's.
    const key = `${TRIPS.find((t) => t.id.startsWith('39404180-'))?.id}@${DATE}`
    expect(guarded.trips[key]).toEqual(raw.trips[key])
  })

  it('39404259 (starts 16:45, predicted 13 min early): never earlier than the timetable', () => {
    const r = row(after.riv, '39404259')
    expect(r.status).toBe('live')
    expect(r.estDep).toBe(r.schedDep)
    expect(r.schedDep).toBeGreaterThan(NOW_S)
  })

  it('normal trips stay LIVE with the feed estimate, and none shows more than 2 min early without GPS to vouch for it', () => {
    for (const id of ['39404232', '39404228']) {
      const a = row(after.riv, id)
      const b = row(before.riv, id)
      expect(a.status).toBe('live')
      if (id === '39404232') expect(a.estDep).toBe(b.estDep)
    }
    expect(row(after.riv, '39404232').estDep).toBe(row(after.riv, '39404232').schedDep + 103)
    // BNE-3: the feed had this one 149 s early at Riverside and no fresh position puts the vessel at Riverside or the
    // stop before it, so the estimate is now floored at 120 s early (the feed's own value stays in `before`).
    expect(row(before.riv, '39404228').estDep).toBe(row(before.riv, '39404228').schedDep - 149)
    expect(row(after.riv, '39404228').estDep).toBe(row(after.riv, '39404228').schedDep - 120)
    expect(row(after.sb, '39404228')).toMatchObject({ status: 'live' })
  })

  it('drops no trip at the production 30 s grace: capped rows stay as unknown, only a GPS-proven departure leaves', () => {
    // Brett's rule: never drop a trip from the board without an explicit cancellation (Codex r1 #1).
    const r30 = {
      before: board(RIVERSIDE, raw, undefined, 30),
      after: board(RIVERSIDE, guarded, 'ferry', 30),
    }
    // 39404180 (+48 min) and 39404181 (F11, +22 min) are capped, their timetables (16:00, 16:04) already gone, but
    // the feed still has them coming: they stay, with no estimate, as "Status unknown".
    for (const id of ['39404180', '39404181'])
      expect(row(r30.after, id)).toMatchObject({ status: 'unknown', estDep: null, estArrTo: null })
    // And they carry keepUntil, so the boards keep them too (apps/ferry visibleRows, F-01 fix round 2).
    expect(row(r30.after, '39404180').keepUntil).toBeGreaterThan(row(r30.after, '39404180').schedDep)
    // 39404298 may leave: its vessel is at New Farm Park, past Riverside and South Bank. Deliberate decision (F-01 fix
    // round 2, open to Brett's overrule): a trip GPS proves has passed the stop leaves at its timetable time like any
    // departed trip; that is not an uncancelled-trip drop. Capped rows keep their Departure.keepUntil (below).
    for (const stop of [RIVERSIDE, SOUTH_BANK]) {
      const b = board(stop, raw, undefined, 30)
      const a = board(stop, guarded, 'ferry', 30)
      const key = (d: Departure) => `${d.tripInstance}#${d.stopSequence}`
      const kept = new Set(a.map(key))
      const gone = b.filter((d) => !kept.has(key(d))).map((d) => d.tripInstance.slice(0, 8))
      expect(gone).toEqual(['39404298'])
      // And nothing appears that wasn't there.
      const was = new Set(b.map(key))
      expect(a.every((d) => was.has(key(d)))).toBe(true)
    }
    expect(row(board(SOUTH_BANK, guarded, 'ferry', 30), '39404180')).toMatchObject({ status: 'unknown' })
    // The departed row leaves only because GPS proved it: on the snapshot without coordinates it stays as unknown.
    expect(row(board(RIVERSIDE, snapshot(true, false), 'ferry', 30), '39404298')).toMatchObject({
      status: 'unknown',
      estDep: null,
    })
  })

  it('the guards keep every trip instance at Riverside and South Bank (whole afternoon)', () => {
    for (const k of ['riv', 'sb'] as const) {
      const keys = (ds: Departure[]) => ds.map((d) => `${d.tripInstance}#${d.stopSequence}`).sort()
      expect(keys(after[k])).toEqual(keys(before[k]))
      expect(after[k].length).toBeGreaterThan(20)
    }
  })

  it('no estimate anywhere more than 20 min off, and none early before its trip has left', () => {
    for (const deps of [after.riv, after.sb])
      for (const d of deps) {
        if (d.estDep == null) continue
        expect(Math.abs(d.estDep - d.schedDep)).toBeLessThanOrEqual(1200)
      }
    // Trips still at (or not yet at) their first stop: start epoch after now.
    const start = new Map(
      TRIPS.map((t) => [
        `${t.id}@${DATE}`,
        gtfsToEpoch(DATE, at((t.stops[0] as [string, string, string])[2])),
      ]),
    )
    let checked = 0
    for (const deps of [after.riv, after.sb])
      for (const d of deps) {
        if (d.estDep == null || (start.get(d.tripInstance) as number) <= NOW_S) continue
        checked++
        expect(d.estDep).toBeGreaterThanOrEqual(d.schedDep)
      }
    expect(checked).toBeGreaterThan(3)
  })

  it('without published coordinates (an older generation) the GPS guard is inert, the cap still applies', () => {
    const noCoords = snapshot(true, false)
    const r = row(board(RIVERSIDE, noCoords, undefined), '39404298')
    expect(r.status).toBe('live') // old rules, no GPS guard
    expect(row(board(RIVERSIDE, noCoords, 'ferry'), '39404298')).toMatchObject({ status: 'scheduled' })
  })

  it('bus and train boards are unaffected (no mode passed means the old rules)', () => {
    // The same raw snapshot read without the ferry mode keeps the phantom: the cap is ferry-only.
    expect(row(board(RIVERSIDE, raw, 'train'), '39404298').status).toBe('live')
    expect(row(board(RIVERSIDE, raw, 'bus'), '39404180').status).toBe('live')
  })
})
