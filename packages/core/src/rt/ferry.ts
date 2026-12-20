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
 * 2. No early times (BNE-3, 20 Dec 2026 evidence). The feed states or propagates a negative delay for a vessel that
 *    has not left its first terminal (Kurilpa II and Mianjin II, STOPPED_AT at 06:01, shown 12-13 min early at
 *    Riverside) and for vessels on time a few stops back. A vessel cannot be early at a stop it is not about to
 *    reach, so earliness is bounded:
 *    a. A vessel decisively at the trip's first terminal by GPS, or a clock before its scheduled departure from that
 *       terminal: no stop shows an estimate earlier than its timetable.
 *    b. Otherwise an estimate more than FERRY_EARLY_TOLERANCE_S early at a stop is kept only when GPS puts the vessel
 *       at the stop before it or at it. Every other stop is floored at its timetable minus the tolerance, whether the
 *       feed stated the estimate there or it propagated from an upstream update (the floor inserts an explicit update
 *       where a propagated delay would otherwise carry earliness past the window).
 *    Late estimates stay as they are. Under (b) so do early estimates the 20-minute cap already rejects (they show the
 *    timetable, never an estimate, and flooring would promote them to live). Under (a) such an estimate is raised to
 *    the timetable and shows as live, on time.
 *
 * The third guard, the 20-minute cap (FERRY_MAX_DELAY_S), is applied where estimates are read (predictStop).
 */
import type { RtStopUpdate, RtTrip, Vehicle } from '../contract/index.ts'
import { haversine } from '../geo/index.ts'
import { FERRY_MAX_DELAY_S } from './state.ts'

/** A vessel position older than this (against the hub's clock) says nothing about where the vessel is now. */
export const FERRY_GPS_MAX_AGE_S = 180
/** A vessel this close to a terminal (metres) is at it, provided no other terminal is nearly as close. */
export const FERRY_GPS_RADIUS_M = 400
/**
 * The nearest terminal decides only when the next-nearest is at least this many times as far. Terminals can be 251 m
 * apart (Holman Street and Riverside), so a vessel between two of them decides nothing.
 */
export const FERRY_GPS_AMBIGUITY = 2
/**
 * How far ahead of its timetable (seconds) a ferry estimate may show when GPS has not put the vessel at the stop or
 * the one before it. The top of the 1-2 minute band a boat running a little ahead between two stops can honestly be.
 */
export const FERRY_EARLY_TOLERANCE_S = 120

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
 * Floor the early estimates of `updates` against `pattern`: an offset below -tolS becomes -tolS, except at a stop
 * `keep` names (the vessel is there or at the stop before) and, when `exemptCapped`, an offset the 20-minute cap
 * already rejects. Explicit updates are floored field by field. A stop with no update of its own that would show
 * a propagated early delay gets an explicit update at the floor, which then governs the stops after it. The update
 * that governs a stop is found as predictStop finds it, among all the trip's updates and not only those on the
 * pattern, so an update between stops (or before the first) is floored where it lands and a NO_DATA update ends
 * propagation wherever it sits, so the floor never makes an estimate across a NO_DATA update or where no SCHEDULED
 * update with a delay governs. With tolS 0 (the vessel is at its first terminal, or has not yet left it) an early
 * estimate the cap rejects is raised to the timetable, so it then shows as live and on time. Returns `updates`
 * itself when nothing needed lowering.
 */
function floorEarly(
  updates: readonly RtStopUpdate[],
  pattern: readonly PatternStop[],
  tolS: number,
  keep: (seq: number) => boolean,
  exemptCapped: boolean,
): readonly RtStopUpdate[] {
  const lift = (seq: number, off: number): number =>
    off < -tolS && !keep(seq) && !(exemptCapped && off < -FERRY_MAX_DELAY_S) ? -tolS : off
  // One walk over the pattern in order, taking every update the trip carries on the way, so `governing` is what
  // predictStop's governingUpdate finds for the stop: the last non-SKIPPED update at or before it, whether or not
  // its sequence is on the pattern. A NO_DATA update governs too, and so ends propagation wherever it sits.
  const sorted = [...updates].sort((a, b) => a.seq - b.seq)
  const out: RtStopUpdate[] = []
  let changed = false
  let governing: RtStopUpdate | undefined
  let next = 0
  for (const s of pattern) {
    let explicit = false
    while (next < sorted.length && (sorted[next] as RtStopUpdate).seq <= s.seq) {
      const u = sorted[next++] as RtStopUpdate
      let kept = u
      // An update on a stop of the pattern is floored in place. One between stops is never read for itself, only
      // through what it propagates, so it is left as the feed gave it and floored where it lands.
      if (u.seq === s.seq) {
        explicit = true
        if (u.rel === 'SCHEDULED') {
          const c = { ...u }
          if (c.arr != null) c.arr = s.arr + lift(s.seq, c.arr - s.arr)
          if (c.arrDelay != null) c.arrDelay = lift(s.seq, c.arrDelay)
          if (c.dep != null) c.dep = s.dep + lift(s.seq, c.dep - s.dep)
          if (c.depDelay != null) c.depDelay = lift(s.seq, c.depDelay)
          if (c.arr !== u.arr || c.arrDelay !== u.arrDelay || c.dep !== u.dep || c.depDelay !== u.depDelay) {
            changed = true
            kept = c
          }
        }
      }
      out.push(kept)
      if (kept.rel !== 'SKIPPED') governing = kept
    }
    if (explicit) continue
    // No update of its own: predictStop propagates the governing update's departure delay (else its arrival delay).
    if (governing?.rel !== 'SCHEDULED') continue
    const delay = governing.depDelay ?? governing.arrDelay
    if (delay == null) continue
    const lifted = lift(s.seq, delay)
    if (lifted === delay) continue
    const floor: RtStopUpdate = {
      seq: s.seq,
      stopId: s.stopId,
      rel: 'SCHEDULED',
      arrDelay: lifted,
      depDelay: lifted,
    }
    changed = true
    out.push(floor)
    governing = floor
  }
  if (!changed) return updates
  // Updates past the last stop of the pattern govern nothing on it and are carried over untouched.
  return [...out, ...sorted.slice(next)]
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
  let updates: readonly RtStopUpdate[] = trip.updates
  if (reached != null && reached > origin.seq) {
    // Every stop before `reached` shows the timetable: a NO_DATA update stops both its own estimate and any upstream
    // delay propagating into it. A SKIPPED stop is still not stopping there.
    const skipped = new Set(trip.updates.filter((u) => u.rel === 'SKIPPED').map((u) => u.seq))
    const kept: RtStopUpdate[] = trip.updates.filter((u) => u.seq >= reached || u.rel === 'SKIPPED')
    for (const s of pattern)
      if (s.seq < reached && !skipped.has(s.seq)) kept.push({ seq: s.seq, rel: 'NO_DATA' })
    kept.sort((a, b) => a.seq - b.seq)
    updates = kept
  }

  // At the first terminal (by GPS), or before the timetabled departure from it with no GPS saying otherwise: the
  // vessel is not early anywhere. Elsewhere: early only where GPS has it at the stop or the one before.
  const atOrigin = reached === origin.seq || (reached == null && nowS < origin.dep)
  const floored = atOrigin
    ? floorEarly(updates, pattern, 0, () => false, false)
    : floorEarly(
        updates,
        pattern,
        FERRY_EARLY_TOLERANCE_S,
        (seq) => reached != null && reached >= seq - 1,
        true,
      )
  return floored === trip.updates ? trip : { ...trip, updates: [...floored] }
}
