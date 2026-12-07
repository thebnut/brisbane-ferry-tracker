/**
 * F-01 fix round 2 (Codex r2 #1): a ferry whose live estimate the cap rejected is never dropped from the board at
 * its timetable time while the feed still has it coming. This is the API half of an API-to-visible-board regression:
 * the real Worker app (hub cycle, snapshot client, /v1 route) answers at 16:25 for a 16:00 departure the feed puts
 * 48 min late, and the answer must be exactly the golden response the ferry app's board test renders
 * (apps/ferry/test/fixtures/retained-ferry-api.json, read by apps/ferry/test/departures.test.tsx).
 *
 * Regenerate the golden after a deliberate contract change with UPDATE_GOLDEN=1.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { DeparturesResponse } from '@bft/core'
import { describe, expect, it } from 'vitest'
import type { SynthTrip } from '../../../packages/core/test/helpers.ts'
import { createApp } from '../src/app.ts'
import { silentLogger } from '../src/log.ts'
import { parseRtModes } from '../src/rt/feeds.ts'
import { HubCore } from '../src/rt/hub-core.ts'
import { SnapshotClient } from '../src/snapshot-client.ts'
import {
  buildTree,
  Clock,
  D,
  epoch,
  FakeStorage,
  FakeUpstream,
  feed,
  storeFor,
  tripUpdate,
} from './fixtures.ts'

const GOLDEN = new URL('../../../apps/ferry/test/fixtures/retained-ferry-api.json', import.meta.url)

// Bulimba → Riverside at 16:00 (the feed says 16:48) and 16:55 (no live data).
const TRIPS: Record<string, SynthTrip[]> = {
  [D]: [
    {
      id: 'F1600',
      route: 'F1-4055',
      headsign: 'Riverside',
      stops: [
        ['317584', '16:00:00'],
        ['317586', '16:05:00'],
        ['317590', '16:15:00'],
      ],
    },
    {
      id: 'F1655',
      route: 'F1-4055',
      headsign: 'Riverside',
      stops: [
        ['317584', '16:55:00'],
        ['317586', '17:00:00'],
        ['317590', '17:10:00'],
      ],
    },
  ],
}

/** The Worker app with the hub cycled at `hms`; `get` answers the board at the clock's current time. */
async function serve(hms: string) {
  const clock = new Clock(epoch(D, hms) * 1000)
  const tree = buildTree('g1', TRIPS)
  const up = new FakeUpstream()
  const nowS = () => Math.floor(clock.t / 1000)
  const cfg = parseRtModes('ferry')
  const hub = new HubCore({
    storage: new FakeStorage(),
    fetch: up.fetch,
    now: clock.now,
    store: storeFor(tree, clock.now),
    config: cfg,
    upstream: 'https://up.test/api/realtime/SEQ',
    fetchTimeoutMs: 50,
  })
  const late = 48 * 60
  up.set(
    'TripUpdates/Ferry',
    feed(nowS(), [
      tripUpdate('e1', { tripId: 'F1600', startDate: D, routeId: 'F1-4055' }, [
        { seq: 1, depDelay: late },
        { seq: 2, arrDelay: late, depDelay: late },
        { seq: 3, arrDelay: late },
      ]),
    ]),
  )
  up.set('VehiclePositions/Ferry', feed(nowS(), []))
  up.set('alerts', feed(nowS(), []))
  for (let i = 0; i < 3; i++) {
    await hub.cycle()
    clock.advance(1000)
  }
  const snapshots = new SnapshotClient(
    { pull: (s) => hub.pull(s), getRaw: (k) => hub.getRaw(k) },
    clock.now,
    () => {},
    null,
  )
  const app = createApp({
    store: storeFor(tree, clock.now),
    snapshots,
    now: clock.now,
    log: silentLogger,
    combinedFeeds: cfg.combined,
    polledModes: cfg.modes,
  })
  const get = async () => {
    const res = await app.request('/v1/ferry/stops/317584/departures?to=317590')
    expect(res.status).toBe(200)
    return DeparturesResponse.parse(await res.json())
  }
  return { clock, get }
}

const answerAt = async (hms: string) => (await serve(hms)).get()

describe('a capped ferry stays in the /v1 answer past its timetable (Codex r2 #1)', () => {
  it('at 16:25 the 16:00 departure the feed puts 48 min late is still there, unknown, kept until 16:48', async () => {
    const body = await answerAt('16:25:00')
    expect(body.rtState).toBe('live')
    expect(body.departures.map((d) => [d.tripInstance, d.status])).toEqual([
      [`F1600@${D}`, 'unknown'],
      [`F1655@${D}`, 'scheduled'],
    ])
    expect(body.departures[0]).toMatchObject({
      schedDep: epoch(D, '16:00:00'),
      estDep: null,
      estArrTo: null,
      keepUntil: epoch(D, '16:48:00'),
    })
    expect(body.departures[1]).not.toHaveProperty('keepUntil')

    if (process.env.UPDATE_GOLDEN) writeFileSync(GOLDEN, `${JSON.stringify(body, null, 2)}\n`)
    // The ferry board test renders exactly this answer.
    expect(body).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')))
  })

  it('before its timetable it is a scheduled row (never LIVE at +48 min) carrying the same keepUntil', async () => {
    const body = await answerAt('15:55:00')
    expect(body.departures[0]).toMatchObject({
      tripInstance: `F1600@${D}`,
      status: 'scheduled',
      estDep: null,
      keepUntil: epoch(D, '16:48:00'),
    })
  })

  it('once the rejected time has passed too, it leaves', async () => {
    const body = await answerAt('16:49:00')
    expect(body.departures.map((d) => d.tripInstance)).toEqual([`F1655@${D}`])
  })

  it('a live-to-stale refresh keeps it too: at 16:25 on a stale feed it is still unknown, kept until 16:48 (r3 #1)', async () => {
    // The feed last answered at 16:19 (live, row kept); the refresh at 16:25 finds it six minutes old.
    const s = await serve('16:19:00')
    const live = await s.get()
    expect(live.rtState).toBe('live')
    expect(live.departures[0]).toMatchObject({ tripInstance: `F1600@${D}`, status: 'unknown' })
    s.clock.advance(6 * 60_000)
    const stale = await s.get()
    expect(stale.rtState).toBe('stale')
    expect(stale.departures.map((d) => [d.tripInstance, d.status])).toEqual([
      [`F1600@${D}`, 'unknown'],
      [`F1655@${D}`, 'scheduled'],
    ])
    // No live estimate comes back on the stale path: only the retention time.
    expect(stale.departures[0]).toMatchObject({
      estDep: null,
      estArrTo: null,
      keepUntil: epoch(D, '16:48:00'),
    })
  })
})
