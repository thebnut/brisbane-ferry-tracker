/**
 * A ferry terminal's board (THE-118 PR 5): the board header ("Departures from", terminal, "Every ferry leaving here",
 * routes, alert count, star), "Where are you going from here?" and "Not at …? Plan a trip there ›", one filter row
 * (All, Express, Map, Now ▾), the status line, rtState/offline banners and the departures
 * (each row opens its trip page, THE-118 PR 6) and the stop selector; Map opens the live ferry map on this terminal
 * (THE-118 PR 9). Rendered on the server with the
 * loader's rows, then polled every 15 s while visible.
 *
 * At 1024 px and wider the board is a column beside a panel (THE-118 PR 7): the trip a row opened, else with a "To" the
 * return board, else the terminal's map. Narrower, ⇄ flips the direction instead.
 */

import type { Departure, DeparturesResponse } from '@bft/core/contract'
import {
  BottomSheet,
  cx,
  DemoExitLink,
  formatAge,
  formatClock,
  Icon,
  isMissingStop,
  type LinkRenderer,
  OfflineBanner,
  useFixtureCookie,
  useKept,
} from '@bft/ui'
import { BoardHeader, Chip, chipClass, FilterRow, leavingFrom, NowChip } from '@bft/ui/board-header'
import { DestinationField, TripPlaces } from '@bft/ui/board-trip'
import {
  type LiveState,
  pagePending,
  type SeededQuery,
  shownState,
  sourceTimeS,
  usePageCheck,
} from '@bft/ui/connectivity'
import { lazy, type ReactNode, Suspense, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import {
  applyFilter,
  bannerState,
  boardState,
  hasExpress,
  type ServiceFilter,
  visibleRows,
} from '../lib/departures.ts'
import { closedNote } from '../lib/journey.ts'
import { cleanStopName } from '../lib/names.ts'
import { type DataMode, useDepartures, useFetcher, useShownData } from '../lib/queries.ts'
import { FIXTURE_COOKIE, readDepartAt, writeDepartAt } from '../lib/storage.ts'
import {
  boardHref,
  mapHref,
  normalisePair,
  planHref,
  type StopChoice,
  type StopPair,
  terminalById,
  tripHref,
} from '../lib/terminals.ts'
import { useConnectivity, useNow, useOnline } from '../lib/useNow.ts'
import type BoardAlerts from './BoardAlerts.tsx'
import { DepartureList } from './DepartureList.tsx'
import type FerryStar from './FerryStar.tsx'
import { SiteHeader, UpdatedStrip } from './header.tsx'

const StopSelector = lazy(() => import('./StopSelector.tsx'))
// "Where are you going from here?"'s sheet (Train's "Going to" sheet), off the first load. If its chunk can't load (offline before the
// service worker cached it), a short sheet says so and the board stays; the next tap tries again.
// It stays mounted once opened, so closing it gives focus back to the chip (Codex r4).
let toLoad = 0
let toFailed = false
const loadToSheet = () => {
  toLoad++
  toFailed = false
  return lazy(() =>
    import('./ToSheet.tsx').catch(() => {
      toFailed = true
      return { default: ToUnavailable }
    }),
  )
}
let ToSheet = loadToSheet()

function ToUnavailable({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <BottomSheet open={open} onClose={onClose} title="Choose where you're going">
      <p className="px-5 pb-5 text-sm">
        Destinations can't load without a connection. Try again once you're back online.
      </p>
    </BottomSheet>
  )
}
export interface FerryBoardsProps {
  /** The terminal the board is for. */
  from: StopChoice
  /** Its "To": only ferries going there, with arrival times. Null: every departure. */
  to: StopChoice | null
  /** The server's rows: from → to (every departure without a "To"). */
  outbound: DeparturesResponse | null
  /** to → from, the desktop return board; null without a "To". */
  inbound: DeparturesResponse | null
  /** Server render time, epoch ms (hydration-stable clock). */
  renderedAt: number
  mode: DataMode
  /** The trip page beside the board (the trip URL at 1024 px and wider, the layout's: THE-118 PR 7). */
  panel?: ReactNode
  /** With no trip open and no "To": the terminal's map (the layout's). */
  idle?: (live: boolean, departures: Departure[]) => ReactNode
  /** The open trip's own answer, which the header counts like a board's (R32-RT1). */
  panelState?: { q: SeededQuery & { isError: boolean }; state: LiveState; live: boolean } | null
  /** The rows' links (the terminal page's, THE-118 PR 7). */
  rowLink?: LinkRenderer
  children?: ReactNode
}

function SheetFallback() {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" role="status">
      <span className="rounded-card bg-white px-6 py-4 text-sm shadow-lg">Loading…</span>
    </div>
  )
}

/** "Plan a trip there": the ferry home's planner with this terminal as To. */
const planThere = (id: string) => planHref('to', terminalById(id)?.slug ?? '')
const planLink = ({
  href,
  className,
  children,
}: {
  href: string
  className: string
  children: ReactNode
}) => (
  <Link to={href} className={className}>
    {children}
  </Link>
)

/** The board header's routes: "3 routes". */
const routesText = (id: string) => {
  const n = terminalById(id)?.routes.length ?? 0
  return n ? `${n} route${n === 1 ? '' : 's'}` : null
}

export function FerryBoards({
  from: serverFrom,
  to: serverTo,
  outbound,
  inbound,
  renderedAt,
  mode,
  panel,
  idle,
  panelState,
  rowLink,
  children,
}: FerryBoardsProps) {
  const trip = { from: serverFrom, to: serverTo }
  const [filter, setFilter] = useKept<ServiceFilter>('filter', 'all')
  const [departAt, setDepartAt] = useState<number | null>(null)
  const [showSelector, setShowSelector] = useState(false)
  // Null until first opened (then the sheet stays mounted: closing it gives focus back to the chip).
  const [showTo, setShowTo] = useState<boolean | null>(null)
  const [Star, setStar] = useState<typeof FerryStar | null>(null)
  const [Alerts, setAlerts] = useState<typeof BoardAlerts | null>(null)
  const navigate = useNavigate()
  const openTo = () => {
    // The last try couldn't load the sheet: try again.
    if (toFailed) ToSheet = loadToSheet()
    setShowTo(true)
  }
  const now = useNow(renderedAt, 5_000)
  const online = useOnline()
  const conn = useConnectivity()
  const fetcher = useFetcher(mode)

  // After hydration: session "Depart from", fixture cookie. A first visit gets the onboarding prompt (P4, its own lazy
  // slot), which replaced the stop selector opening by itself here. The star (THE-118) loads then, with the
  // favourites' code.
  useEffect(() => {
    setDepartAt(readDepartAt())
    let live = true
    import('./FerryStar.tsx').then(
      (m) => {
        // Gone before the chunk arrived (a quick navigation, or a test's teardown): nothing to update.
        if (live) setStar(() => m.default)
      },
      () => {}, // Offline before the chunk was cached: no star until the next load.
    )
    // The alert count in the board header: BrisbaneTransit's (THE-118 PR 3; nothing in this app), off the first load.
    import('./BoardAlerts.tsx').then(
      (m) => live && setAlerts(() => m.default),
      () => {},
    )
    return () => {
      live = false
    }
  }, [])
  // Demo mode lasts an hour from ?fixtures=1 and ends with ?fixtures=0. Never from the data mode alone: an API
  // failure that fell back to fixtures (FIXTURE_FALLBACK) used to make demo mode stick for the session (R7-B1).
  useFixtureCookie(FIXTURE_COOKIE, mode.fixtures, mode.forced === true, mode.allowed === true)

  const fromId = trip.from.id
  const toId = trip.to?.id ?? ''
  const useInitial = fromId === serverFrom.id && toId === (serverTo?.id ?? '') && departAt == null
  const out = useDepartures(fetcher, mode, fromId, toId, departAt, useInitial ? outbound : null)
  // The return board (desktop), only with a "To".
  const back = useDepartures(fetcher, mode, toId, fromId, departAt, useInitial ? inbound : null, !!trip.to)
  const boards = trip.to ? [out, back] : [out]

  const offline = !online
  // Data that came with a cached page isn't live until its board's own fresh answer arrives (R2-T7).
  const page = usePageCheck()
  const stateOf = (q: typeof out) => boardState(q.data, offline, now, page)
  // Offline, a board shows the best copy on hand: its data, or the copy kept on this device. After an offline reload
  // its data is the cached page's (maybe last night's, every row gone) until the first poll (R6-B1). Read only once
  // the board is offline, after hydration, so the first render still matches the HTML, and once per change, not per
  // tick (L8); which copy is best still depends on the time.
  const holds = (q: typeof out) => departAt == null && stateOf(q) === 'offline'
  const outData = useShownData(out.data, fromId, toId, holds(out), now)
  const backShown = useShownData(back.data, toId, fromId, holds(back), now)
  const backData = trip.to ? backShown : undefined
  const view = (q: typeof out, data: typeof outData) =>
    // A later time's board: rows from then on, again once the live estimates are dropped (Codex r3).
    data ? applyFilter(leavingFrom(visibleRows(data.departures, stateOf(q), now), departAt), filter) : null
  const outList = view(out, outData)
  const backList = view(back, backData)
  const express = hasExpress(outData?.departures, backData?.departures)
  const latest = outData ?? backData
  const outState = stateOf(out)
  const backState = stateOf(back)
  const state = bannerState(
    out.data ? [outState, trip.to && back.data ? backState : null] : [trip.to ? backState : null],
  )
  // Every board with data is live (after a cached page each board confirms itself with its own data, R2-T7): the
  // header's LIVE and the map, which shows both directions.
  const boardsLive = boards.every((q) => !q.data || stateOf(q) == null)
  const live = latest?.rtState === 'live' && boardsLive
  // The time of the data shown (a service-worker copy keeps its own time), not when it was fetched.
  const updatedAt = Math.max(outData?.generatedAt ?? 0, backData?.generatedAt ?? 0)
  const fetching = boards.some((q) => q.isFetching)
  // A board still showing its non-live seed while its own refetch is out (R32-RT1).
  // A board with no answer yet, or still showing its non-live seed while its own refetch is out (R32-RT1), while no
  // board has failed or answered not live: the header says "Connecting…", not OFFLINE, with no "delayed" banner.
  // The trip beside the board (THE-118 PR 7) counts like a board.
  const each: Parameters<typeof pagePending>[0] = boards.map((q) => ({ q, state: stateOf(q) }))
  const pending = pagePending(each.concat(panelState ?? []))

  const refresh = () => {
    for (const q of boards) void q.refetch()
  }

  // The board for another trip: a terminal page's URL (`?to=`), so back works and the link can be shared.
  const open = (next: string, nextTo: string | null) => {
    setShowTo(false)
    navigate(boardHref(next, nextTo))
  }

  // The selector has saved the pair (savePair): its board opens.
  const save = (next: StopPair) => {
    setShowSelector(false)
    setDepartAt(null)
    writeDepartAt(null)
    open(next.outbound.id, next.inbound.id)
  }

  const fromName = cleanStopName(trip.from.name)
  const toName = trip.to ? cleanStopName(trip.to.name) : ''
  // A trip to or from a closed terminal (a saved pair, a deep link) is never called a direct ferry (Codex release review).
  const closed = trip.to ? [trip.from, trip.to].find((t) => closedNote(t.id, now)) : undefined
  return (
    <>
      <SiteHeader
        onSettings={() => setShowSelector(true)}
        live={live && panelState?.live !== false}
        pending={pending}
      />

      {/* With a "To", 1024 px and wider: the route bar across the top, the two boards side by side (board-trip). */}
      <main className={cx('board-grid mx-auto max-w-6xl px-3 py-4 md:px-4 md:py-6', trip.to && 'board-trip')}>
        <div className="board-column" data-board-column="">
          <BoardHeader
            kicker={trip.to ? (closed ? 'Your trip' : 'Your trip · Direct ferry') : 'Departures from'}
            as={trip.to ? 'div' : 'h2'}
            name={
              trip.to ? (
                <TripPlaces from={fromName} to={toName} onTo={openTo} onSwap={() => open(toId, fromId)} />
              ) : (
                fromName
              )
            }
            sub={
              closed
                ? `${cleanStopName(closed.name)} is closed for works. TransLink has no services there in the current timetable.`
                : trip.to
                  ? undefined
                  : 'Every ferry leaving here'
            }
            facts={[
              routesText(fromId),
              Alerts ? <Alerts key="alerts" fetcher={fetcher} mode={mode} /> : null,
            ]}
            star={
              Star ? (
                <Star from={fromId} to={trip.to?.id ?? null} onPickDestination={openTo} />
              ) : (
                <span aria-hidden="true" className="block h-11 w-24 shrink-0" />
              )
            }
          >
            {trip.to ? null : (
              // Where the rider is going, said in words: the board's "To" (THE-118 PR 5's "To…" chip, rider feedback).
              <DestinationField
                onClick={openTo}
                plan={{ place: fromName, href: planThere(fromId), renderLink: planLink }}
              />
            )}
            <FilterRow label="Filter ferries">
              <Chip pressed={filter === 'all'} onClick={() => setFilter('all')}>
                All
              </Chip>
              {express || filter === 'express' ? (
                <Chip pressed={filter === 'express'} onClick={() => setFilter('express')}>
                  Express
                </Chip>
              ) : null}
              {/* The live ferry map, on this terminal (THE-118 PR 9). */}
              <Link to={mapHref(fromId)} className={chipClass()}>
                <Icon name="map" size={18} />
                Map
              </Link>
              <NowChip
                value={departAt}
                onChange={(v) => {
                  setDepartAt(v)
                  writeDepartAt(v)
                }}
                nowMs={now}
              />
            </FilterRow>
          </BoardHeader>
          <UpdatedStrip
            board
            updated={`Last updated ${formatClock(Math.floor((updatedAt || renderedAt) / 1000))}`}
            detail={formatAge(sourceTimeS(latest, { nowMs: now, ...page }), now)}
            onRefresh={refresh}
            refreshing={fetching}
            live={live}
            pending={pending}
          />

          {state && !pending ? <OfflineBanner kind={shownState(state, conn)} /> : null}

          {mode.fixtures ? (
            <p
              role="note"
              data-banner="demo"
              className="rounded-card border border-aqua-text/30 bg-ferry-light-blue px-3.5 py-2.5 text-sm text-charcoal"
            >
              <strong className="font-bold">Demo data.</strong> A recorded weekday timetable with simulated
              live times, not today's real departures. <DemoExitLink />
            </p>
          ) : null}

          <DepartureList
            id="outbound"
            label={trip.to ? `${fromName} to ${toName}` : `Departures from ${fromName}`}
            // Beside the return board (1024 px and wider), the same heading as its own.
            title={trip.to ? `${fromName} → ${toName}` : undefined}
            wideTitle
            departures={outList}
            nowMs={now}
            loading={out.isPending}
            error={out.isError}
            missing={isMissingStop(out.error)}
            onRetry={() => void out.refetch()}
            offline={outState === 'offline'}
            tripHref={(d) => tripHref(d.tripInstance, fromId, trip.to?.id)}
            renderLink={rowLink}
            toName={trip.to ? toName : null}
          />
        </div>
        {/* The panel (1024 px and wider): the open trip, else the return board, else the terminal's map. */}
        <div className="board-panel" data-panel="" data-open={panel ? '' : undefined}>
          {panel ??
            (trip.to ? (
              <DepartureList
                id="inbound"
                label={`${toName} to ${fromName}`}
                title={`${toName} → ${fromName}`}
                departures={backList}
                nowMs={now}
                loading={back.isPending}
                error={back.isError}
                missing={isMissingStop(back.error)}
                onRetry={() => void back.refetch()}
                offline={backState === 'offline'}
                tripHref={(d) => tripHref(d.tripInstance, toId, fromId)}
                renderLink={rowLink}
                toName={fromName}
              />
            ) : (
              idle?.(boardsLive, out.data?.departures ?? [])
            ))}
        </div>
      </main>

      {children}

      {showTo != null ? (
        <Suspense fallback={showTo ? <SheetFallback /> : null}>
          <ToSheet
            key={toLoad}
            open={showTo}
            from={trip.from}
            to={trip.to}
            onPick={(id) => open(fromId, id)}
            onClose={() => setShowTo(false)}
          />
        </Suspense>
      ) : null}
      {showSelector ? (
        <Suspense fallback={<SheetFallback />}>
          <StopSelector
            initial={normalisePair({ outbound: trip.from, inbound: trip.to ?? { id: '', name: '' } })}
            fetcher={fetcher}
            onSave={save}
            onClose={() => setShowSelector(false)}
          />
        </Suspense>
      ) : null}
    </>
  )
}
