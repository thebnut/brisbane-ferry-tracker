/**
 * The header's connection state (THE-118 PR 2). It only reads the page's own LIVE answer (shared liveState and
 * rtState, unchanged) and the device's connection (useConnectivity), and adds a neutral first state, so a page never
 * flashes OFFLINE before anything has failed:
 *  - offline: only when the device has no connection (connectivity 'offline'): the browser says it is offline, or
 *    network-level failures were confirmed by a failed probe (two requests in a row that threw, then the probe). Never
 *    for one failure, a slow answer or a copy from the service worker's cache while the device is online;
 *  - delayed: the device is online, but live requests are failing or slow (connectivity 'delayed': a /v1 call threw,
 *    timed out, was answered from the service worker's cache, or a navigation's data couldn't be trusted). An amber
 *    DELAYED pill and "Live data delayed · showing timetable": the rows are timetable times and the boards retry (2.5 s,
 *    then backing off to 60 s; at once on online, focus and being shown). Added 29 Nov 2026: before, all of these said
 *    OFFLINE on a device that was online;
 *  - connecting: the page is still waiting for its first answer and nothing has failed;
 *  - live: the page's own rule says its data is live;
 *  - scheduled: online and an answer arrived, but it isn't live (an API error, an unavailable or stale feed, a stop
 *    the timetable no longer has). A neutral pill: the rows are timetable times, and the boards keep retrying. Before
 *    19 Nov 2026 this said OFFLINE (release review C3), which riders read as "the site is down".
 * DELAYED is about our requests (nothing usable came back); SCHEDULED is about the answer (it came back, not live).
 * Null for a page without live data while online (no claim either way).
 */
import type { Connectivity } from '@bft/ui/connectivity'

export type ConnectionState = 'connecting' | 'live' | 'scheduled' | 'delayed' | 'offline'

export interface ConnectionInput {
  /** The page's LIVE answer; undefined for a page without live data. */
  live: boolean | undefined
  /** No answer yet (no data and no error) for the page's live data. */
  pending?: boolean
  /** useConnectivity(): 'offline' only when the device has no connection, 'delayed' while live calls fail. */
  connectivity: Connectivity
}

export function connectionState({
  live,
  pending = false,
  connectivity,
}: ConnectionInput): ConnectionState | null {
  if (connectivity === 'offline') return 'offline'
  // A page without live data makes no claim, even while another page's calls are failing.
  if (connectivity === 'delayed' && (live !== undefined || pending)) return 'delayed'
  if (pending) return 'connecting'
  if (live === undefined) return null
  return live ? 'live' : 'scheduled'
}
