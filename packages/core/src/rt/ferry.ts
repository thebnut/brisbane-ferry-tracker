/**
 * Ferry live-estimate guards (F-01, 7 Dec 2026). TransLink's SEQ ferry GTFS-RT attaches some vessels to the wrong
 * trip, and our API copied that faithfully, so riders saw phantom rows ("16:08, 46 min late" for a CityCat that had
 * already left on time). The RT hub applies these to every matched ferry trip when it builds the snapshot, so the
 * departures board, the trip page and every other reader see the same result. Both only ever downgrade a live
 * estimate (to scheduled) or clamp it to the timetable: no trip or stop is removed, and explicit cancellations
 * (trip CANCELED / DELETED, stop SKIPPED) are kept exactly as the feed gave them.
 *
 * 1. Already passed (GPS). A fresh position for the vessel serving the trip that is decisively at one of the trip's
 *    later terminals means it has passed every stop before that one: those stops show the timetable, not the feed's
 *    estimate. The feed's own stop_id / current_stop_sequence are not trusted for this (they were wrong in the
 *    evidence); only lat/lon against the static terminal coordinates.
 *    Deliberate decision (F-01 fix round 2, open to Brett's overrule): such a stop keeps no rejected estimate, so its
 *    row leaves the board at its timetable time like any departed trip (39404298 in the 7 Dec evidence). The vessel
 *    has been seen past it, so that is not an uncancelled-trip drop; capped rows without that proof are kept as
 *    'unknown' instead (mergeDepartures, Departure.keepUntil).
 * 2. No early times before departure. Before the trip's scheduled departure from its first stop, no stop shows an
 *    estimate earlier than its timetable: vessels hold at the origin until the timetabled departure, so propagated
 *    earliness is impossible. Late estimates stay as they are.
 *
 * The third guard, the 20-minute cap (FERRY_MAX_DELAY_S), is applied where estimates are read (predictStop).
 */
import type { RtStopUpdate, RtTrip, Vehicle } from '../contract/index.ts'
import { haversine } from '../geo/index.ts'

/** A vessel position older than this (against the hub's clock) says nothing about where the vessel is now. */
export const FERRY_GPS_MAX_AGE_S = 180
/** A vessel this close to a terminal (metres) is at it, provided no other terminal is nearly as close. */
export const FERRY_GPS_RADIUS_M = 400
/**
 * The nearest terminal decides only when the next-nearest is at least this many times as far. Terminals can be 251 m
 * apart (Holman Street and Riverside), so a vessel between two of them decides nothing.
 */
export const FERRY_GPS_AMBIGUITY = 2

/** One stop of the trip's static pattern, times in epoch seconds. */
export interface PatternStop {
  seq: number
  stopId: string
  arr: number
  dep: number
}

/** Terminal coordinates: stop id → [lat, lon]. */
export type StopCoords = ReadonlyMap<string, readonly [number, number]>

/**
 * The terminal a vessel is decisively at: within FERRY_GPS_RADIUS_M of it, and every other terminal at least
 * FERRY_GPS_AMBIGUITY times as far. Null when no terminal qualifies.
 */
export function terminalAt(lat: number, lon: number, coords: StopCoords): string | null {
  let best: string | null = null
  let d1 = Number.POSITIVE_INFINITY
  let d2 = Number.POSITIVE_INFINITY
  for (const [id, [sLat, sLon]] of coords) {
    const d = haversine(lat, lon, sLat, sLon)
    if (d < d1) {
      d2 = d1
      d1 = d
      best = id
    } else if (d < d2) d2 = d
  }
  if (best == null || d1 > FERRY_GPS_RADIUS_M) return null
  return d2 >= FERRY_GPS_AMBIGUITY * d1 ? best : null
}

/**
 * Which vehicles' positions carried no trip assignment at all (no trip descriptor). A position without a tripKey may
 * instead have named a trip that failed matching (another run, an unknown trip_id): that vehicle is on some other
 * trip, so it must never be borrowed by vehicle id. Default: none qualifies.
 */
export type Tripless = (v: Vehicle) => boolean
const NONE_TRIPLESS: Tripless = () => false

/**
 * The positions that speak for `trip`: vehicles whose position names this trip, and a vehicle whose position names no
 * trip at all (`tripless`) that the trip update names. A vehicle whose position names another trip, matched or not,
 * is on that one, not this.
 */
export function vesselsFor(
  trip: RtTrip,
  vehicles: readonly Vehicle[],
  tripless: Tripless = NONE_TRIPLESS,
): Vehicle[] {
  return vehicles.filter(
    (v) =>
      (v.mode == null || v.mode === 'ferry') &&
      (v.tripKey != null
        ? v.tripKey === trip.key
        : trip.vehicleId != null && v.id === trip.vehicleId && tripless(v)),
  )
}

/**
 * The stop sequence the vessel serving this trip has reached, by GPS: every stop before it has been passed. Null
 * when nothing can be decided: no fresh position, a position not decisively at a terminal, a terminal not on the
 * pattern or on it more than once, or several fresh positions that disagree.
 */
export function passedBefore(
  pattern: readonly PatternStop[],
  positions: readonly Pick<Vehicle, 'lat' | 'lon' | 'ts'>[],
  coords: StopCoords,
  nowS: number,
): number | null {
  if (coords.size === 0) return null
  let reached: number | null = null
  let any = false
  for (const p of positions) {
    if (nowS - p.ts > FERRY_GPS_MAX_AGE_S) continue // stale: ignored, not a vote
    any = true
    const at = terminalAt(p.lat, p.lon, coords)
    if (at == null) return null
    const visits = pattern.filter((s) => s.stopId === at)
    if (visits.length !== 1) return null
    const seq = (visits[0] as PatternStop).seq
    if (reached != null && reached !== seq) return null
    reached = seq
  }
  return any ? reached : null
}

/**
 * Apply the passed-stop and no-early guards to one matched ferry trip. Returns the record unchanged (same object)
 * when neither applies. `pattern` is the trip's static stops in stop_sequence order; `tripless` as in vesselsFor.
 */
export function guardFerryTrip(
  trip: RtTrip,
  pattern: readonly PatternStop[],
  vehicles: readonly Vehicle[],
  coords: StopCoords,
  nowS: number,
  tripless: Tripless = NONE_TRIPLESS,
): RtTrip {
  if (trip.rel !== 'SCHEDULED' && trip.rel !== 'REPLACEMENT') return trip
  if (trip.added || pattern.length === 0 || trip.updates.length === 0) return trip
  const origin = pattern[0] as PatternStop

  const reached = passedBefore(pattern, vesselsFor(trip, vehicles, tripless), coords, nowS)
  if (reached != null && reached > origin.seq) {
    // Every stop before `reached` shows the timetable: a NO_DATA update stops both its own estimate and any upstream
    // delay propagating into it. A SKIPPED stop is still not stopping there.
    const skipped = new Set(trip.updates.filter((u) => u.rel === 'SKIPPED').map((u) => u.seq))
    const updates: RtStopUpdate[] = trip.updates.filter((u) => u.seq >= reached || u.rel === 'SKIPPED')
    for (const s of pattern)
      if (s.seq < reached && !skipped.has(s.seq)) updates.push({ seq: s.seq, rel: 'NO_DATA' })
    updates.sort((a, b) => a.seq - b.seq)
    return { ...trip, updates }
  }

  if (nowS >= origin.dep) return trip
  // Not yet departed from its first stop: clamp early estimates to the timetable.
  const bySeq = new Map(pattern.map((s) => [s.seq, s]))
  let changed = false
  const updates = trip.updates.map((u) => {
    const s = bySeq.get(u.seq)
    if (!s || u.rel !== 'SCHEDULED') return u
    const c = { ...u }
    if (c.arr != null && c.arr < s.arr) c.arr = s.arr
    if (c.arrDelay != null && c.arrDelay < 0) c.arrDelay = 0
    if (c.dep != null && c.dep < s.dep) c.dep = s.dep
    if (c.depDelay != null && c.depDelay < 0) c.depDelay = 0
    if (c.arr === u.arr && c.arrDelay === u.arrDelay && c.dep === u.dep && c.depDelay === u.depDelay) return u
    changed = true
    return c
  })
  return changed ? { ...trip, updates } : trip
}
