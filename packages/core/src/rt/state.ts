/**
 * The RT stop-event state machine (transit-architecture.md §3.3, Codex finding 3).
 *
 * Rules:
 * - A delay propagates downstream only until the next explicit update, and never through NO_DATA.
 * - SKIPPED stops render as "not stopping here" and are transparent for propagation.
 * - CANCELED trips stay cancelled until their scheduled end; when RT is stale a cancellation shows "unknown",
 *   never a silent return to scheduled.
 * - When RT is stale (older than STALE_AFTER_S), ordinary rows fall back to scheduled (a ferry the cap rejected keeps
 *   only its rejected time, rawDep, so a board still retains it).
 * - An estimate more than maxUnstatedDelayS(mode) off the timetable is untrusted (shown as scheduled, never LIVE).
 *   Bus and train: unless the feed states that time at that stop (MAX_UNSTATED_DELAY_S); a propagated delay, or a
 *   departure pushed back by the arrival clamp, of that size is far more likely a wrong vehicle/block assignment
 *   than a real service an hour late. Ferry: FERRY_MAX_DELAY_S, whether stated or not (see there).
 */
import type { DepartureStatus, Mode, RtState, RtStopUpdate, RtTrip } from '../contract/index.ts'

export const STALE_AFTER_S = 300
/** Largest delay (either way) we show without the feed stating it at the stop itself (bus, train, tram). */
export const MAX_UNSTATED_DELAY_S = 3600
/**
 * Largest ferry estimate (early or late) we show at all, stated by the feed or not. TransLink's ferry feed attaches
 * some vessels to the wrong trip and states the wrong run's times at every stop (F-01, 7 Dec 2026): every phantom in
 * that evidence was 44-50 min off. CityCat headway is 15 min, so more than 20 min is beyond a full headway plus margin,
 * while genuine heavy delays up to 20 min stay live. A mis-assignment of one headway is left to the GPS passed-stop
 * guard (rt/ferry.ts).
 */
export const FERRY_MAX_DELAY_S = 1200

/** The largest delay shown for `mode` (see MAX_UNSTATED_DELAY_S and FERRY_MAX_DELAY_S). */
export function maxUnstatedDelayS(mode?: Mode): number {
  return mode === 'ferry' ? FERRY_MAX_DELAY_S : MAX_UNSTATED_DELAY_S
}

export interface StopPrediction {
  estArr: number | null
  estDep: number | null
  status: DepartureStatus
  /**
   * Ferry only: set when the ferry cap rejected the feed's estimate (the row shows scheduled): that rejected
   * departure, never displayed. A board keeps the row while it is still ahead, so a capped ferry is never dropped at
   * its timetable time while the feed still has it coming (mergeDepartures shows it as 'unknown' then, and passes it
   * on as Departure.keepUntil). Bus, train and tram never set it: their capped rows behave exactly as before.
   */
  rawDep?: number
}

/** rtState for a snapshot, given its source age and whether its static generation matches ours. */
export function rtStateFor(
  sourceTimestamp: number | null,
  nowS: number,
  generationMatches: boolean,
): RtState {
  if (sourceTimestamp == null) return 'unavailable'
  if (!generationMatches) return 'reloading'
  return nowS - sourceTimestamp > STALE_AFTER_S ? 'stale' : 'live'
}

/** The update that governs `seq`: the last non-SKIPPED update at or before it. */
function governingUpdate(updates: RtStopUpdate[], seq: number): RtStopUpdate | undefined {
  let best: RtStopUpdate | undefined
  for (const u of updates) {
    if (u.seq > seq) break
    if (u.rel === 'SKIPPED') continue
    best = u
  }
  return best
}

/**
 * Predict arrival and departure at one stop occurrence of a trip.
 * `updates` must be sorted by seq and carry delays (the hub normalises absolute times to delays).
 * `use` says which time the caller shows: 'dep' (a boarding row, the default) trusts an hour-plus delay only when the
 * feed states this stop's departure; 'arr' (a destination, a trip's last stop) trusts this stop's own arrival.
 * `mode` 'ferry' applies FERRY_MAX_DELAY_S to the time shown, stated or not; other modes (or none) keep the rules
 * above unchanged.
 */
export function predictStop(
  trip: RtTrip | undefined,
  seq: number,
  schedArr: number,
  schedDep: number,
  rtState: RtState,
  use: 'dep' | 'arr' = 'dep',
  mode?: Mode,
): StopPrediction {
  const scheduled: StopPrediction = { estArr: null, estDep: null, status: 'scheduled' }
  if (!trip || rtState === 'unavailable' || rtState === 'reloading') return scheduled
  if (trip.rel === 'CANCELED' || trip.rel === 'DELETED') {
    return { estArr: null, estDep: null, status: rtState === 'stale' ? 'unknown' : 'cancelled' }
  }
  if (rtState === 'stale') {
    // Stale: no live estimate is shown. A ferry the cap rejected still keeps its retention time (rawDep), so a stale
    // refresh never drops a row a live one kept (F-01 fix round 3); bus, train and tram return as before.
    if (mode !== 'ferry') return scheduled
    const rawDep = predictStop(trip, seq, schedArr, schedDep, 'live', use, mode).rawDep
    return rawDep != null ? { ...scheduled, rawDep } : scheduled
  }

  const exact = trip.updates.find((u) => u.seq === seq)
  if (exact?.rel === 'SKIPPED') return { estArr: null, estDep: null, status: 'skipped' }

  const u = governingUpdate(trip.updates, seq)
  if (!u || u.rel === 'NO_DATA') return scheduled

  if (u.seq === seq) {
    const arrDelay = u.arrDelay ?? u.depDelay
    const depDelay = u.depDelay ?? u.arrDelay
    if (arrDelay == null && depDelay == null) return scheduled
    const estArr = u.arr ?? schedArr + (arrDelay ?? 0)
    const stated = u.dep ?? schedDep + (depDelay ?? 0)
    // A vehicle can't leave before it arrives: clamp the departure to at least the predicted arrival.
    const estDep = Math.max(stated, estArr)
    // A departure is stated only by the feed's own departure at this stop, not derived from the arrival (or pushed
    // past the stated one by the clamp). The arrival always comes from this stop's own update.
    const depStated = (u.dep != null || u.depDelay != null) && estDep === stated
    if (mode === 'ferry') {
      const off = use === 'dep' ? estDep - schedDep : estArr - schedArr
      if (Math.abs(off) > FERRY_MAX_DELAY_S) return { ...scheduled, rawDep: estDep }
    } else if (use === 'dep' && !depStated && Math.abs(estDep - schedDep) > MAX_UNSTATED_DELAY_S)
      return scheduled
    return { estArr, estDep, status: 'live' }
  }
  // Propagate the upstream stop's departure delay (falling back to its arrival delay).
  const delay = u.depDelay ?? u.arrDelay
  if (delay == null) return scheduled
  if (Math.abs(delay) > maxUnstatedDelayS(mode))
    return mode === 'ferry' ? { ...scheduled, rawDep: schedDep + delay } : scheduled
  return { estArr: schedArr + delay, estDep: schedDep + delay, status: 'live' }
}

/** Should the hub keep this record? Cancellations persist until `until` even if the feed drops them. */
export function isRecordLive(trip: RtTrip, nowS: number, seenThisCycle: boolean): boolean {
  if (seenThisCycle) return true
  if ((trip.rel === 'CANCELED' || trip.rel === 'DELETED') && trip.until != null) return nowS <= trip.until
  return false
}
