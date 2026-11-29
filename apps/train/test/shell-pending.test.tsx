// @vitest-environment jsdom
/**
 * R32-RT1 (Codex r3): the train Shell adds its boards' reports up. A board still waiting (its first answer, or a
 * non-live seed's refetch) makes the page "Connecting…" only while every other board is waiting too or live with
 * nothing failed: a board whose request failed, even with live data from before it still on screen, wins.
 */
import { reportOffline, reportOnline } from '@bft/ui/connectivity'
import { cleanup, render, screen } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { Shell, useReportLive } from '../app/components/Chrome.tsx'

type Board = { live: boolean; pending?: boolean; failed?: boolean; liveRows?: boolean }

function Report({ id, live, pending, failed, liveRows }: Board & { id: string }) {
  useReportLive(id, live, pending, failed, liveRows)
  return null
}

function page(boards: Board[]) {
  const router = createMemoryRouter([
    {
      path: '/',
      element: (
        <Shell active="stations" live>
          {boards.map((b, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list.
            <Report key={i} id={`b${i}`} {...b} />
          ))}
        </Shell>
      ),
    },
  ])
  render(<RouterProvider router={router} />)
  const header = screen.getByRole('banner')
  return {
    connecting: header.querySelector('[data-connection=connecting]') != null,
    live: header.querySelector('[data-live-claim]') != null,
    offline: header.textContent?.includes('OFFLINE') ?? false,
    // Online, not live: the neutral SCHEDULED pill, never OFFLINE (19 Nov 2026).
    scheduled: header.querySelector('[data-connection=scheduled]') != null,
  }
}

afterEach(cleanup)

const waiting = { live: false, pending: true }
const live = { live: true }

describe('train Shell: pending across boards (R32-RT1)', () => {
  it('Connecting… while a board waits and every other waits or is live', () => {
    expect(page([waiting])).toMatchObject({ connecting: true, live: false, offline: false })
    cleanup()
    expect(page([waiting, live]).connecting).toBe(true)
    cleanup()
    expect(page([waiting, waiting]).connecting).toBe(true)
  })
  it("a waiting board never hides another's failure", () => {
    // A board whose own answer isn't live.
    expect(page([waiting, { live: false }])).toMatchObject({
      connecting: false,
      scheduled: true,
      offline: false,
    })
    cleanup()
    // Live data still on screen from before a failed (or retried) request.
    expect(page([waiting, { live: true, failed: true }])).toMatchObject({
      connecting: false,
      scheduled: true,
      offline: false,
    })
    cleanup()
    // A failure is never pending itself, even while retried with nothing to show.
    expect(page([waiting, { live: false, pending: true, failed: true }])).toMatchObject({ connecting: false })
  })
  it('a home card with live data but no live train shown claims nothing; LIVE over one that has (R36-L1)', () => {
    const timetabled = { live: true, liveRows: false }
    expect(page([timetabled])).toMatchObject({
      connecting: false,
      live: false,
      offline: false,
      scheduled: false,
    })
    cleanup()
    expect(page([timetabled, live])).toMatchObject({ connecting: false, live: true, offline: false })
    cleanup()
    expect(page([timetabled, waiting])).toMatchObject({ connecting: true, live: false })
    cleanup()
    expect(page([timetabled, { live: false }])).toMatchObject({
      live: false,
      scheduled: true,
      offline: false,
    })
    cleanup()
    // A failed request over timetabled trains, online: SCHEDULED, not OFFLINE.
    expect(page([{ ...timetabled, failed: true }])).toMatchObject({
      live: false,
      scheduled: true,
      offline: false,
    })
  })
  it('live data from before a failed request stays LIVE on its own, as before', () => {
    expect(page([{ live: true, failed: true }])).toMatchObject({
      connecting: false,
      live: true,
      offline: false,
    })
  })
})

describe('train Shell: DELAYED only on a page with live data (Codex r1, 29 Nov 2026)', () => {
  function shell(live: boolean | undefined) {
    const router = createMemoryRouter([{ path: '/', element: <Shell active="stations" live={live} /> }])
    render(<RouterProvider router={router} />)
    return screen.getByRole('banner')
  }
  afterEach(() => reportOnline())

  it('an idle page (the station directory) claims nothing while live calls fail; a board says DELAYED', () => {
    reportOffline('fetch-error')
    const idle = shell(undefined)
    expect(idle.querySelector('[data-connection]')).toBeNull()
    expect(idle.textContent).not.toContain('OFFLINE')
    cleanup()
    expect(shell(true).querySelector('[data-connection=delayed]')).toHaveTextContent('DELAYED')
  })
})
