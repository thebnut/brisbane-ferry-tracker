/**
 * Build one RtSnapshot from decoded GTFS-RT feeds (transit-architecture.md §3.3, ADR-0003).
 *
 * Pure apart from the inputs, so the Durable Object, the Phase 0 CPU spike and the tests all run the same code.
 * - Matches TripUpdates to trip instances with the tiered TripMatcher from @bft/core (ambiguous stays unmatched).
 * - Normalises absolute stop times to delays against the matched static trip.
 * - Applies the state machine's record rules: cancellations persist until their scheduled end; ADDED / DUPLICATED
 *   trips are kept only when every stop resolves to a known static stop with a usable time, else counted and dropped.
 * - Applies the ferry live-estimate guards (@bft/core rt/ferry.ts) to matched ferry trips: stops a vessel has already
 *   passed by GPS, and early estimates before a trip leaves its first stop, fall back to the timetable. A DUPLICATED
 *   ferry gets the no-early guard against its shifted timetable (resolveAdded).
 */
import {
  type Alert,
  FERRY_MAX_DELAY_S,
  gtfsTimeToSeconds,
  gtfsToEpoch,
  guardFerryTrip,
  isRecordLive,
  type MatchStats,
  type Mode,
  maxUnstatedDelayS,
  type RouteRef,
  type RtDescriptor,
  type RtSnapshot,
  type RtStopObservation,
  type RtStopUpdate,
  type RtTrip,
  routeKey,
  SCHEMA_VERSION,
  type StopCoords,
  type TripIndexDay,
  TripMatcher,
  type TripRel,
  type Vehicle,
} from '@bft/core'
import {
  Alert_Cause,
  Alert_Effect,
  Alert_SeverityLevel,
  type FeedMessage,
  type Alert as PbAlert,
  TripUpdate_StopTimeUpdate_ScheduleRelationship as PbStopRel,
  TripDescriptor_ScheduleRelationship as PbTripRel,
  type TranslatedString,
  type TripDescriptor,
  type TripUpdate,
  type TripUpdate_StopTimeEvent,
  type TripUpdate_StopTimeUpdate,
  VehiclePosition_OccupancyStatus,
  VehiclePosition_VehicleStopStatus,
} from '../gen/gtfs-realtime_pb.js'
import { modeForRouteType } from './feeds.ts'

type IndexedTrip = NonNullable<ReturnType<TripMatcher['trip']>>

/** proto2 presence: protobuf-es keeps defaults on the prototype, so a set field is an own property. */
const has = (o: object | undefined, k: string): boolean => o != null && Object.hasOwn(o, k)
const num = (v: bigint | number): number => Number(v)

/** Everything the hub knows about one mode's static data: matcher plus lookups for ADDED trips. */
export class ModeIndex {
  readonly matcher: TripMatcher
  readonly routes = new Map<string, RouteRef>()
  readonly routesByKey = new Map<string, RouteRef>()
  readonly stopIds = new Set<string>()
  /** Terminal coordinates from TripIndexDay.ll (ferry only), for the passed-stop guard. Empty when not published. */
  readonly coords = new Map<string, readonly [number, number]>()
  generation: string
  readonly serviceDates: string[] = []

  constructor(
    readonly mode: Mode,
    days: TripIndexDay[],
  ) {
    this.matcher = new TripMatcher(mode, [])
    this.generation = days[0]?.generation ?? ''
    for (const day of days) this.addDay(day)
  }

  /** Index one more service day (the hub adds one per alarm cycle to stay inside the CPU budget). */
  addDay(day: TripIndexDay): void {
    this.generation ||= day.generation
    this.serviceDates.push(day.serviceDate)
    this.matcher.addDay(day)
    for (const r of day.routes) {
      this.routes.set(r.id, r)
      this.routesByKey.set(routeKey(r.id), r)
    }
    for (const s of day.stops) this.stopIds.add(s)
    const ll = day.ll
    if (ll && ll.length === day.stops.length * 2) {
      for (const [i, s] of day.stops.entries()) {
        const lat = ll[2 * i] as number
        const lon = ll[2 * i + 1] as number
        if (lat !== 0 || lon !== 0) this.coords.set(s, [lat, lon])
      }
    }
  }

  route(routeId: string | undefined): RouteRef | undefined {
    if (!routeId) return undefined
    return this.routes.get(routeId) ?? this.routesByKey.get(routeKey(routeId))
  }
}

export interface BuildInput {
  seq: number
  nowMs: number
  /** Loaded static data per polled mode. A mode without an index is published without trip matches. */
  indexes: Partial<Record<Mode, ModeIndex>>
  /** TripUpdates feeds: per-mode feeds carry their mode, a combined feed has none. */
  tripUpdates: Array<{ mode?: Mode; feed: FeedMessage }>
  vehiclePositions: Array<{ mode?: Mode; feed: FeedMessage }>
  /** Pre-built alerts (alerts refresh every 60 s, not every cycle). */
  alerts: Alert[]
  previous?: RtSnapshot | null
  /**
   * Indexed modes whose trip indexes haven't loaded yet (after a restart). Live cancellations from `previous` that
   * no loaded index can check are retained while any mode is still unloaded.
   */
  unloadedModes?: Mode[]
  /** The ferry live-estimate guards (default on). Off only to compare against the raw feed in tests. */
  ferryGuards?: boolean
}

const emptyStats = (): MatchStats => ({
  total: 0,
  matched: 0,
  ambiguous: 0,
  unmatched: 0,
  byTier: {},
  addedDropped: 0,
})

function tripRel(r: PbTripRel | undefined): TripRel {
  switch (r) {
    case PbTripRel.CANCELED:
      return 'CANCELED'
    case PbTripRel.DELETED:
      return 'DELETED'
    case PbTripRel.ADDED:
    case PbTripRel.NEW:
    case PbTripRel.UNSCHEDULED:
      return 'ADDED'
    case PbTripRel.DUPLICATED:
      return 'DUPLICATED'
    case PbTripRel.REPLACEMENT:
      return 'REPLACEMENT'
    default:
      return 'SCHEDULED'
  }
}

function descriptor(d: TripDescriptor | undefined): RtDescriptor {
  if (!d) return {}
  return {
    tripId: d.tripId || undefined,
    startDate: d.startDate || undefined,
    startTime: d.startTime || undefined,
    routeId: d.routeId || undefined,
    directionId: has(d, 'directionId') ? d.directionId : undefined,
  }
}

const evTime = (e: TripUpdate_StopTimeEvent | undefined): number | undefined =>
  e && has(e, 'time') && e.time !== 0n ? num(e.time) : undefined
const evDelay = (e: TripUpdate_StopTimeEvent | undefined): number | undefined =>
  e && has(e, 'delay') ? e.delay : undefined

/**
 * Matcher observations. A REPLACEMENT trip's stop_sequence is TransLink's own numbering (R20-T1: renumbered from 1
 * where the replacement joins the static pattern), so it is left out whenever the stop_id says where the stop is.
 */
function observations(stus: TripUpdate_StopTimeUpdate[], replacement = false): RtStopObservation[] {
  return stus.map((u) => ({
    seq: has(u, 'stopSequence') && !(replacement && u.stopId) ? u.stopSequence : undefined,
    stopId: u.stopId || undefined,
    arr: evTime(u.arrival),
    dep: evTime(u.departure),
  }))
}

/** The static stop_sequences after `after` at which the trip visits `stopId` (loops repeat stops), in order. */
function visits(trip: IndexedTrip, stopId: string, after: number): number[] {
  const out: number[] = []
  for (const [seq, st] of trip.stops) if (seq > after && st.stopId === stopId) out.push(seq)
  return out
}

/** Per-trip sequence counters for MatchStats (seqMismatch, seqDropped). */
export interface SeqStats {
  /** The feed's stop_sequence disagreed with its stop_id at least once on this trip. */
  mismatch: boolean
  /** Updates that resolved to no static stop occurrence and were left out. */
  dropped: number
}

/**
 * Resolve each stop-time update to a static stop_sequence (R20-T1). The stop_id is the authority: TransLink
 * renumbers REPLACEMENT trips (and some SCHEDULED bus trips are offset by a stop), so a feed sequence is used as-is
 * only on a non-REPLACEMENT trip and only where it names the same stop.
 * - A stop the trip visits once (after the last resolved stop) resolves there. A loop's repeated stop resolves only
 *   when the next update leaves exactly one visit before it; otherwise it is ambiguous and dropped.
 * - An update with no stop_id, or whose stop_id isn't on the trip at all (an unindexed platform), keeps its feed
 *   sequence only when the nearest resolved updates either side sit at their own feed sequence and it falls between
 *   them; with no resolved neighbour, a non-REPLACEMENT update keeps it as before. A stop_id that is on the trip but
 *   can't be placed is a contradiction and is dropped.
 * - Each dropped update leaves a NO_DATA barrier at the first static stop without an update after the last resolved
 *   one before it (before the next non-SKIPPED update), so an earlier delay never propagates over a stop the feed
 *   spoke about but we couldn't place.
 */
function resolveSeqs(
  stus: TripUpdate_StopTimeUpdate[],
  trip: IndexedTrip,
  replacement: boolean,
  stats?: SeqStats,
): { seqs: Array<number | undefined>; barriers: number[] } {
  const feed = stus.map((u) => (has(u, 'stopSequence') ? u.stopSequence : undefined))
  const out: Array<number | undefined> = new Array(stus.length)
  let last = Number.NEGATIVE_INFINITY
  for (const [i, u] of stus.entries()) {
    if (!u.stopId || !trip.stopIds.has(u.stopId)) continue
    const f = feed[i]
    let seq: number | undefined
    if (!replacement && f != null && f > last && trip.stops.get(f)?.stopId === u.stopId) seq = f
    else {
      let cands = visits(trip, u.stopId, last)
      if (cands.length > 1) {
        // A repeated stop: the next update on the trip must still come after the visit.
        const nextStop = stus.slice(i + 1).find((x) => x.stopId && trip.stopIds.has(x.stopId))?.stopId
        const bound = nextStop ? Math.max(...visits(trip, nextStop, cands[0] as number), -1) : -1
        cands = cands.filter((c) => c < bound)
      }
      if (cands.length === 1) seq = cands[0]
    }
    if (seq == null) continue
    if (f != null && seq !== f && stats) stats.mismatch = true
    out[i] = seq
    last = seq
  }
  const aligned = (j: number) => out[j] != null && out[j] === feed[j]
  for (const [i, f] of feed.entries()) {
    const sid = stus[i]?.stopId
    if (out[i] != null || f == null || (sid && trip.stopIds.has(sid))) continue
    let prev = i - 1
    while (prev >= 0 && out[prev] == null) prev--
    let next = i + 1
    while (next < stus.length && out[next] == null) next++
    const hasPrev = prev >= 0
    const hasNext = next < stus.length
    const keep =
      hasPrev || hasNext
        ? (!hasPrev || (aligned(prev) && f > (out[prev] as number))) &&
          (!hasNext || (aligned(next) && f < (out[next] as number)))
        : !replacement
    if (keep) out[i] = f
  }
  const barriers = new Set<number>()
  const staticSeqs = [...trip.stops.keys()].sort((a, b) => a - b)
  const occupied = new Set(out.filter((x): x is number => x != null))
  for (const [i, u] of stus.entries()) {
    if (out[i] != null || (feed[i] == null && !u.stopId)) continue
    if (stats) stats.dropped++
    let prev = i - 1
    while (prev >= 0 && out[prev] == null) prev--
    if (prev < 0) continue // nothing upstream to propagate from
    // The barrier must sit before the next update that governs: SKIPPED updates are transparent to propagation
    // (governingUpdate passes over them), so it goes on the first stop after `from` that has no update of its own.
    let next = i + 1
    while (
      next < stus.length &&
      (out[next] == null || stus[next]?.scheduleRelationship === PbStopRel.SKIPPED)
    )
      next++
    const from = out[prev] as number
    const to = next < stus.length ? (out[next] as number) : Number.POSITIVE_INFINITY
    const b = staticSeqs.find((x) => x > from && !occupied.has(x))
    if (b != null && b < to) barriers.add(b)
  }
  return { seqs: out, barriers: [...barriers] }
}

function stopRel(r: PbStopRel): RtStopUpdate['rel'] {
  if (r === PbStopRel.SKIPPED) return 'SKIPPED'
  if (r === PbStopRel.NO_DATA || r === PbStopRel.UNSCHEDULED) return 'NO_DATA'
  return 'SCHEDULED'
}

/** Normalise stop-time updates against the matched static trip: resolve seq, derive delays from absolute times. */
export function normaliseUpdates(
  stus: TripUpdate_StopTimeUpdate[],
  trip: IndexedTrip,
  opts: { replacement?: boolean; stats?: SeqStats } = {},
): RtStopUpdate[] {
  const out: RtStopUpdate[] = []
  let origin = Number.POSITIVE_INFINITY
  for (const seq of trip.stops.keys()) if (seq < origin) origin = seq
  const replacement = opts.replacement ?? false
  const { seqs, barriers } = resolveSeqs(stus, trip, replacement, opts.stats)
  for (const b of barriers) out.push({ seq: b, rel: 'NO_DATA' })
  for (const [i, u] of stus.entries()) {
    const seq = seqs[i]
    if (seq == null) continue
    const st = trip.stops.get(seq)
    const rec: RtStopUpdate = { seq, rel: stopRel(u.scheduleRelationship) }
    const sid = u.stopId || st?.stopId
    if (sid) rec.stopId = sid
    if (rec.rel === 'SCHEDULED') {
      const dep = evTime(u.departure)
      const depGiven = dep != null || evDelay(u.departure) != null
      // At the trip's origin TransLink's arrival is the inbound vessel's ETA from its previous run, while the
      // departure is stated separately. Nobody alights there, and clamping the stated departure to that ETA turned
      // a wrong block assignment into "79 min late" (smoke round 9): keep the departure, drop the arrival.
      // A replacement starts where TransLink numbers it 1, which may be partway along the static pattern.
      const atOrigin = seq === origin || (replacement && has(u, 'stopSequence') && u.stopSequence === 1)
      const inbound = atOrigin && depGiven
      const arr = inbound ? undefined : evTime(u.arrival)
      const arrDelay = inbound
        ? undefined
        : (evDelay(u.arrival) ?? (arr != null && st ? arr - st.arrEpoch : undefined))
      const depDelay = evDelay(u.departure) ?? (dep != null && st ? dep - st.depEpoch : undefined)
      if (arr != null) rec.arr = arr
      if (arrDelay != null) rec.arrDelay = arrDelay
      if (dep != null) rec.dep = dep
      if (depDelay != null) rec.depDelay = depDelay
      const unc = u.arrival?.uncertainty || u.departure?.uncertainty
      if (unc) rec.u = unc
    }
    out.push(rec)
  }
  out.sort((a, b) => a.seq - b.seq)
  return out
}

/**
 * ADDED / DUPLICATED trips: every stop must be a known static stop with an absolute time (or, for DUPLICATED, a
 * delay applied to the original trip shifted to the new start time). Returns null when the stop list doesn't resolve.
 * A ferry duplicate also gets the no-early guard (@bft/core rt/ferry.ts) against its shifted timetable when
 * `ferryGuards` is on: before that timetable's departure from the first stop, no stop is earlier than its timetable.
 * An ADDED trip has no timetable to clamp to, so it is left as the feed gave it.
 */
function resolveAdded(
  tu: TripUpdate,
  rel: TripRel,
  idx: ModeIndex,
  desc: RtDescriptor,
  nowS: number,
  ferryGuards: boolean,
): { key: string; added: NonNullable<RtTrip['added']> } | null {
  const stus = tu.stopTimeUpdate
  if (stus.length === 0) return null
  let original: IndexedTrip | undefined
  let originalKey: string | undefined
  let shift = 0
  // DUPLICATED (GTFS-RT spec): the descriptor names the original trip; the duplicate's own trip_id, start_date and
  // start_time are in TripProperties. The duplicate's schedule is the original's, shifted to the new start.
  const props = tu.tripProperties
  const dup =
    rel === 'DUPLICATED'
      ? {
          tripId: props?.tripId || undefined,
          startDate: props?.startDate || desc.startDate,
          startTime: props?.startTime || desc.startTime,
        }
      : null
  if (dup && desc.tripId) {
    const m = idx.matcher.match(
      { tripId: desc.tripId, startDate: desc.startDate, startTime: desc.startTime },
      [],
    )
    if (m.kind === 'matched') {
      originalKey = m.key
      original = idx.matcher.trip(m.key)
      const newStart = parseStart(dup.startTime)
      const first = original ? [...original.stops.values()][0] : undefined
      if (original && first && newStart != null && dup.startDate) {
        shift = gtfsToEpoch(dup.startDate, newStart) - first.depEpoch
      }
    }
  }
  const stops: NonNullable<RtTrip['added']>['stops'] = []
  // The trip's origin: the original's first stop_sequence for a duplicate, else the first update of an ADDED trip
  // (whose updates are its whole stop list).
  const originSeq = original ? Math.min(...original.stops.keys()) : undefined
  // The ferry no-early guard: the duplicate hasn't left its first stop yet (by its shifted timetable).
  const originDep = originSeq != null ? original?.stops.get(originSeq)?.depEpoch : undefined
  const notYetDeparted = ferryGuards && idx.mode === 'ferry' && originDep != null && nowS < originDep + shift
  // A ferry duplicate's update that names its stop by stop_id only: the original's stop_sequence for it, when the
  // original visits that stop exactly once (F-01 fix round 3), so the guards below see its shifted timetable. An
  // ambiguous or unknown stop id names none. Bus and train resolve by stop_sequence only, as before.
  const byStopId = (stopId: string): number | undefined => {
    if (idx.mode !== 'ferry' || !original || !stopId) return undefined
    let found: number | undefined
    for (const [seq, s] of original.stops) {
      if (s.stopId !== stopId) continue
      if (found != null) return undefined
      found = seq
    }
    return found
  }
  for (const [n, u] of stus.entries()) {
    if (u.scheduleRelationship === PbStopRel.SKIPPED) continue
    const seq = has(u, 'stopSequence') ? u.stopSequence : byStopId(u.stopId)
    const stopId =
      u.stopId || (original && has(u, 'stopSequence') ? original.stops.get(u.stopSequence)?.stopId : '')
    if (!stopId || !idx.stopIds.has(stopId)) return null
    let arr = evTime(u.arrival)
    let dep = evTime(u.departure)
    const depStated = dep != null || evDelay(u.departure) != null
    // A duplicate's own timetable at this stop: the original's, shifted to the new start.
    const st = original && seq != null ? original.stops.get(seq) : undefined
    const timetable = st ? { arr: st.arrEpoch + shift, dep: st.depEpoch + shift } : undefined
    if ((arr == null || dep == null) && timetable) {
      arr ??= timetable.arr + (evDelay(u.arrival) ?? evDelay(u.departure) ?? 0)
      dep ??= timetable.dep + (evDelay(u.departure) ?? evDelay(u.arrival) ?? 0)
    }
    // Same origin rule as normaliseUpdates: the origin's arrival is the inbound vehicle, not this trip.
    const atOrigin = originSeq != null ? seq != null && seq === originSeq : n === 0
    if (atOrigin && dep != null) arr = dep
    arr ??= dep
    dep ??= arr
    if (arr == null || dep == null) return null
    if (notYetDeparted && timetable) {
      // Vessels hold at the origin until the timetabled departure, so earliness before then is impossible.
      arr = Math.max(arr, timetable.arr)
      dep = Math.max(dep, timetable.dep)
    }
    let depOut = Math.max(arr, dep)
    // Same trust rule as predictStop: an hour-plus departure delay the feed doesn't state as this stop's departure
    // (taken from the arrival, or pushed there by the clamp) falls back to the duplicate's timetable at this stop.
    // A ferry's departure more than FERRY_MAX_DELAY_S off falls back whether stated or not, and the stop records the
    // rejected departure (`raw`), so readers show it as scheduled and keep the row while that time is ahead. Bus and
    // train fall back exactly as before, with no `raw`.
    const off = timetable ? Math.abs(depOut - timetable.dep) : 0
    let raw: number | undefined
    if (
      timetable &&
      (idx.mode === 'ferry'
        ? off > FERRY_MAX_DELAY_S
        : !(depStated && depOut === dep) && off > maxUnstatedDelayS(idx.mode))
    ) {
      if (idx.mode === 'ferry') raw = depOut
      arr = timetable.arr
      depOut = timetable.dep
    }
    stops.push({
      stopId,
      seq: has(u, 'stopSequence') ? u.stopSequence : stops.length + 1,
      arr,
      dep: depOut,
      ...(raw != null ? { raw } : {}),
    })
  }
  if (stops.length < 2) return null
  // DUPLICATED trips copy route and headsign from the original (read from the compact matcher, no per-trip map).
  const info = originalKey ? idx.matcher.info(originalKey) : undefined
  const meta = info ? { h: info.headsign, r: idx.route(info.routeId) } : undefined
  const route = idx.route(desc.routeId) ?? meta?.r
  if (!route) return null
  const date = (dup ? dup.startDate : desc.startDate) ?? originalKey?.slice(-8)
  if (!date || !/^\d{8}$/.test(date)) return null
  const headsign = (tu.tripProperties?.tripHeadsign || meta?.h) ?? ''
  const dir = desc.directionId === 0 || desc.directionId === 1 ? desc.directionId : -1
  return {
    key: dup
      ? `rt:${dup.tripId ?? `${desc.tripId}+${dup.startTime ?? ''}`}@${date}`
      : `rt:${desc.tripId ?? tu.vehicle?.id ?? 'added'}@${date}`,
    added: { route, headsign, directionId: dir, stops },
  }
}

const parseStart = (t: string | undefined): number | null => {
  const m = t ? /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(t) : null
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null
}

function modeOf(
  feedMode: Mode | undefined,
  routeId: string | undefined,
  byRoute: Map<string, Mode>,
  fallback: Mode[],
): { modes: Mode[]; known: boolean } {
  if (feedMode) return { modes: [feedMode], known: true }
  const m = routeId ? byRoute.get(routeKey(routeId)) : undefined
  return m ? { modes: [m], known: true } : { modes: fallback, known: false }
}

export interface BuildResult {
  snapshot: RtSnapshot
  /** tripId|startDate → matched key, reused for vehicle positions. */
  keyByDescriptor: Map<string, string>
  /** Trip key → the mode it was matched in. Records carried while their mode is unloaded have no entry. */
  tripModes: Map<string, Mode>
}

export function buildSnapshot(input: BuildInput): BuildResult {
  const nowS = Math.floor(input.nowMs / 1000)
  const modes = Object.keys(input.indexes) as Mode[]
  const byRoute = new Map<string, Mode>()
  for (const m of modes) for (const k of input.indexes[m]?.routesByKey.keys() ?? []) byRoute.set(k, m)

  const stats: Partial<Record<Mode, MatchStats>> = {}
  for (const m of modes) stats[m] = emptyStats()
  const trips: Record<string, RtTrip> = {}
  const keyByDescriptor = new Map<string, string>()
  /** The start_time each keyByDescriptor entry was matched with, so a vehicle naming another run isn't attached. */
  const startByDescriptor = new Map<string, string>()
  const tripModes = new Map<string, Mode>()
  let sourceTimestamp = Number.POSITIVE_INFINITY

  for (const { mode: feedMode, feed } of input.tripUpdates) {
    const headerTs = feed.header ? num(feed.header.timestamp) : 0
    if (headerTs > 0) sourceTimestamp = Math.min(sourceTimestamp, headerTs)
    for (const ent of feed.entity) {
      const tu = ent.tripUpdate
      if (!tu || ent.isDeleted) continue
      const desc = descriptor(tu.trip)
      const rel = tripRel(tu.trip?.scheduleRelationship)
      const ts = has(tu, 'timestamp') && tu.timestamp > 0n ? num(tu.timestamp) : headerTs
      const { modes: candidates, known } = modeOf(feedMode, desc.routeId, byRoute, modes)

      if (rel === 'ADDED' || rel === 'DUPLICATED') {
        let done = false
        for (const m of candidates) {
          const idx = input.indexes[m]
          if (!idx) continue
          const r = resolveAdded(tu, rel, idx, desc, nowS, input.ferryGuards !== false)
          if (!r) continue
          const st = stats[m] as MatchStats
          st.total++
          st.byTier.added = (st.byTier.added ?? 0) + 1
          trips[r.key] = { key: r.key, rel, ts, updates: [], added: r.added, ...vehicleId(tu) }
          tripModes.set(r.key, m)
          // Vehicles name the duplicate by its own TripProperties identity, not the original's (Codex re-review #2).
          const props = tu.tripProperties
          const vehicleKey =
            rel === 'DUPLICATED'
              ? props?.tripId
                ? `${props.tripId}|${props.startDate || desc.startDate || ''}`
                : null
              : desc.tripId
                ? `${desc.tripId}|${desc.startDate ?? ''}`
                : null
          if (vehicleKey) {
            keyByDescriptor.set(vehicleKey, r.key)
            const start = rel === 'DUPLICATED' ? props?.startTime || desc.startTime : desc.startTime
            if (start) startByDescriptor.set(vehicleKey, start)
          }
          done = true
          break
        }
        if (!done && known) {
          // Only count against a mode we know the entity belongs to (a combined feed carries unloaded modes too).
          const st = stats[candidates[0] as Mode]
          if (st) {
            st.total++
            st.addedDropped++
          }
        }
        continue
      }

      const replacement = rel === 'REPLACEMENT'
      const obs = observations(tu.stopTimeUpdate, replacement)
      let counted = false
      for (const m of candidates) {
        const idx = input.indexes[m]
        if (!idx) continue
        const res = idx.matcher.match(desc, obs)
        if (res.kind === 'unmatched' && (candidates.length > 1 || !known)) continue
        const st = stats[m] as MatchStats
        st.total++
        counted = true
        if (res.kind === 'ambiguous') {
          st.ambiguous++
          break
        }
        if (res.kind === 'unmatched') {
          st.unmatched++
          break
        }
        st.matched++
        st.byTier[String(res.tier)] = (st.byTier[String(res.tier)] ?? 0) + 1
        const it = idx.matcher.trip(res.key) as IndexedTrip
        const seqStats: SeqStats = { mismatch: false, dropped: 0 }
        const rec: RtTrip = {
          key: res.key,
          rel,
          tier: res.tier,
          ts,
          updates:
            rel === 'CANCELED' || rel === 'DELETED'
              ? []
              : normaliseUpdates(tu.stopTimeUpdate, it, { replacement, stats: seqStats }),
          ...vehicleId(tu),
        }
        if (seqStats.mismatch) st.seqMismatch = (st.seqMismatch ?? 0) + 1
        if (seqStats.dropped > 0) st.seqDropped = (st.seqDropped ?? 0) + seqStats.dropped
        if (rel === 'CANCELED' || rel === 'DELETED') {
          rec.until = it.endEpoch
          rec.gen = idx.generation
        }
        trips[res.key] = rec
        tripModes.set(res.key, m)
        if (desc.tripId) {
          const k = `${desc.tripId}|${desc.startDate ?? ''}`
          keyByDescriptor.set(k, res.key)
          if (desc.startTime) startByDescriptor.set(k, desc.startTime)
        }
        break
      }
      if (!counted && known) {
        const st = stats[candidates[0] as Mode]
        if (st) {
          st.total++
          st.unmatched++
        }
      }
    }
  }

  // Cancellations persist until their scheduled end, even when the feed drops them.
  // Carry a cancellation forward (Codex reviews #4, re-review #1): if a loaded index has the trip, only when the
  // record was matched against that same generation (a reused trip_id in a new feed must not inherit it). If no
  // loaded index has it but some indexed mode is still loading, keep it until that mode can check it.
  for (const prev of Object.values(input.previous?.trips ?? {})) {
    if (trips[prev.key]) continue
    if (!isRecordLive(prev, nowS, false)) continue
    const owner = modes.find((m) => input.indexes[m]?.matcher.has(prev.key) === true)
    if (owner) {
      const gen = prev.gen ?? input.previous?.header.staticGeneration[owner]
      if (gen !== input.indexes[owner]?.generation) continue
      tripModes.set(prev.key, owner)
    } else if (!(input.unloadedModes?.length ?? 0)) {
      continue
    } else if (!prev.gen) {
      // A record from before RtTrip.gen existed: stamp its provenance while the previous header still says it,
      // when that is unambiguous (one candidate mode), so it survives interim snapshots (Codex verification).
      const gens = (input.unloadedModes ?? [])
        .map((m) => input.previous?.header.staticGeneration[m])
        .filter((g): g is string => g != null)
      if (gens.length === 1) {
        trips[prev.key] = { ...prev, gen: gens[0] as string }
        continue
      }
    }
    trips[prev.key] = prev
  }

  const vehicles: Vehicle[] = []
  /**
   * Vehicles whose position carried no trip descriptor at all. Only these may be tied to a trip by vehicle id (the
   * ferry passed-stop guard): one with no tripKey whose descriptor failed matching named some other run.
   */
  const tripless = new Set<Vehicle>()
  for (const { mode: feedMode, feed } of input.vehiclePositions) {
    const headerTs = feed.header ? num(feed.header.timestamp) : 0
    for (const ent of feed.entity) {
      const vp = ent.vehicle
      if (!vp?.position || ent.isDeleted) continue
      const desc = descriptor(vp.trip)
      let tripKey: string | undefined
      if (desc.tripId) {
        const k = `${desc.tripId}|${desc.startDate ?? ''}`
        const key = keyByDescriptor.get(k)
        // A vehicle naming another run (its start_time disagrees with the instance the update resolved to) goes
        // through the matcher instead, which rejects the conflict.
        if (
          key &&
          (!desc.startTime || startAgrees(desc.startTime, startByDescriptor.get(k), input.indexes, key))
        )
          tripKey = key
      }
      if (!tripKey && (desc.tripId || desc.routeId)) {
        // Same rule as a TripUpdate: a REPLACEMENT vehicle's current_stop_sequence is TransLink's numbering, so the
        // stop_id alone places it (R20-T1).
        const vpReplacement = vp.trip?.scheduleRelationship === PbTripRel.REPLACEMENT
        const obs: RtStopObservation[] =
          has(vp, 'currentStopSequence') || vp.stopId
            ? [
                {
                  seq:
                    has(vp, 'currentStopSequence') && !(vpReplacement && vp.stopId)
                      ? vp.currentStopSequence
                      : undefined,
                  stopId: vp.stopId || undefined,
                },
              ]
            : []
        for (const m of modeOf(feedMode, desc.routeId, byRoute, modes).modes) {
          const res = input.indexes[m]?.matcher.match(desc, obs)
          if (res?.kind === 'matched') {
            tripKey = res.key
            break
          }
        }
      }
      // Fall back to the matched static trip's route when the descriptor omits route_id.
      const routeId = desc.routeId ?? (tripKey ? tripRouteId(input.indexes, tripKey) : undefined)
      const vMode = feedMode ?? (routeId ? byRoute.get(routeKey(routeId)) : undefined)
      const v: Vehicle = {
        id: vp.vehicle?.id || ent.id,
        ...(vMode ? { mode: vMode } : {}),
        lat: vp.position.latitude,
        lon: vp.position.longitude,
        ts: has(vp, 'timestamp') && vp.timestamp > 0n ? num(vp.timestamp) : headerTs,
      }
      if (vp.vehicle?.label) v.label = vp.vehicle.label
      if (tripKey) v.tripKey = tripKey
      if (routeId) v.routeId = routeId
      if (has(vp.position, 'bearing')) v.bearing = vp.position.bearing
      if (has(vp.position, 'speed')) v.speed = vp.position.speed
      if (has(vp, 'occupancyStatus')) v.occupancy = VehiclePosition_OccupancyStatus[vp.occupancyStatus]
      if (has(vp, 'currentStatus')) v.status = VehiclePosition_VehicleStopStatus[vp.currentStatus]
      if (vp.stopId) v.stopId = vp.stopId
      vehicles.push(v)
      if (!desc.tripId && !desc.routeId && !desc.startTime && !desc.startDate) tripless.add(v)
    }
  }

  if (input.ferryGuards !== false) {
    const idx = input.indexes.ferry
    if (idx) guardFerryTrips(trips, tripModes, idx, vehicles, tripless, nowS)
  }

  const staticGeneration: Partial<Record<Mode, string>> = {}
  const serviceDates = new Set<string>()
  for (const m of modes) {
    const idx = input.indexes[m]
    if (!idx) continue
    staticGeneration[m] = idx.generation
    for (const d of idx.serviceDates) serviceDates.add(d)
  }

  return {
    keyByDescriptor,
    tripModes,
    snapshot: {
      header: {
        schemaVersion: SCHEMA_VERSION,
        seq: input.seq,
        staticGeneration,
        serviceDates: [...serviceDates].sort(),
        sourceTimestamp: Number.isFinite(sourceTimestamp) ? sourceTimestamp : nowS,
        fetchedAt: input.nowMs,
        stats,
      },
      trips,
      vehicles,
      alerts: input.alerts,
    },
  }
}

/**
 * The ferry live-estimate guards (@bft/core guardFerryTrip) over every trip matched to the ferry index this cycle.
 * Records carried over from the previous snapshot are cancellations, which the guards leave alone.
 */
function guardFerryTrips(
  trips: Record<string, RtTrip>,
  tripModes: Map<string, Mode>,
  idx: ModeIndex,
  vehicles: Vehicle[],
  tripless: ReadonlySet<Vehicle>,
  nowS: number,
): void {
  const coords: StopCoords = idx.coords
  const isTripless = (v: Vehicle) => tripless.has(v)
  // One pass over the vehicles (a combined feed carries every mode's): by the trip their position names, and those
  // whose position named no trip at all by vehicle id. A vehicle whose descriptor failed matching is in neither: it
  // named some other run. guardFerryTrip then picks the ones that speak for each trip (vesselsFor).
  const byTrip = new Map<string, Vehicle[]>()
  const byId = new Map<string, Vehicle[]>()
  for (const v of vehicles) {
    if (v.mode != null && v.mode !== 'ferry') continue
    if (v.tripKey == null && !tripless.has(v)) continue
    const [m, k] = v.tripKey != null ? [byTrip, v.tripKey] : [byId, v.id]
    const list = m.get(k)
    if (list) list.push(v)
    else m.set(k, [v])
  }
  for (const [key, rec] of Object.entries(trips)) {
    // Duplicates got the no-early guard against their shifted timetable in resolveAdded; ADDED trips have no pattern.
    if (tripModes.get(key) !== 'ferry' || rec.added) continue
    const it = idx.matcher.trip(key)
    if (!it) continue
    const pattern = [...it.stops]
      .map(([seq, s]) => ({ seq, stopId: s.stopId, arr: s.arrEpoch, dep: s.depEpoch }))
      .sort((a, b) => a.seq - b.seq)
    const candidates = [...(byTrip.get(key) ?? []), ...((rec.vehicleId && byId.get(rec.vehicleId)) || [])]
    const guarded = guardFerryTrip(rec, pattern, candidates, coords, nowS, isTripless)
    if (guarded !== rec) trips[key] = guarded
  }
}

/** Does a vehicle's start_time agree with the run its trip key names (the TU's start, else the static start)? */
function startAgrees(
  start: string,
  tuStart: string | undefined,
  indexes: BuildInput['indexes'],
  key: string,
): boolean {
  if (tuStart) return tuStart === start
  const s = gtfsTimeToSeconds(start)
  if (s == null) return true
  for (const idx of Object.values(indexes)) {
    const t = idx?.matcher.trip(key)
    // 00:18 on the calendar date is 24:18 of the previous service day (the matcher's tier-1 convention).
    if (t) return t.startS === s || t.startS === s + 24 * 3600
  }
  return true
}

function tripRouteId(indexes: BuildInput['indexes'], key: string): string | undefined {
  for (const idx of Object.values(indexes)) {
    const t = idx?.matcher.trip(key)
    if (t) return t.routeId
  }
  return undefined
}

const vehicleId = (tu: TripUpdate): { vehicleId?: string } =>
  tu.vehicle?.id ? { vehicleId: tu.vehicle.id } : {}

function text(t: TranslatedString | undefined): string | undefined {
  if (!t || t.translation.length === 0) return undefined
  const en = t.translation.find((x) => !x.language || x.language.toLowerCase().startsWith('en'))
  return (en ?? t.translation[0])?.text || undefined
}

/**
 * Alerts feed → contract Alerts. Modes come from the informed entities' route_type, or the mode of a known route or
 * stop. An alert naming only routes/stops of modes we don't load gets no modes, so it is never mistaken for a
 * network-wide notice (those name no route and no stop).
 */
export function buildAlerts(
  feed: FeedMessage,
  routeModes: Map<string, Mode> = new Map(),
  stopModes: Map<string, Mode> = new Map(),
): Alert[] {
  const out: Alert[] = []
  for (const ent of feed.entity) {
    const a: PbAlert | undefined = ent.alert
    if (!a || ent.isDeleted) continue
    const routes = new Set<string>()
    const stops = new Set<string>()
    const modes = new Set<Mode>()
    for (const ie of a.informedEntity) {
      if (ie.routeId) {
        routes.add(ie.routeId)
        const m = routeModes.get(routeKey(ie.routeId))
        if (m) modes.add(m)
      }
      if (ie.stopId) {
        stops.add(ie.stopId)
        const m = stopModes.get(ie.stopId)
        if (m) modes.add(m)
      }
      if (has(ie, 'routeType')) {
        const m = modeForRouteType(ie.routeType)
        if (m) modes.add(m)
      }
    }
    const rec: Alert = {
      id: ent.id,
      header: text(a.headerText) ?? '',
      activePeriods: a.activePeriod.map((p) => {
        const r: { start?: number; end?: number } = {}
        if (has(p, 'start') && p.start > 0n) r.start = num(p.start)
        if (has(p, 'end') && p.end > 0n) r.end = num(p.end)
        return r
      }),
      routes: [...routes],
      stops: [...stops],
      modes: [...modes],
    }
    const desc = text(a.descriptionText)
    if (desc) rec.description = desc
    const url = text(a.url)
    if (url) rec.url = url
    if (has(a, 'cause')) rec.cause = Alert_Cause[a.cause]
    if (has(a, 'effect')) rec.effect = Alert_Effect[a.effect]
    if (has(a, 'severityLevel')) rec.severity = Alert_SeverityLevel[a.severityLevel]
    out.push(rec)
  }
  return out
}
