/** Alerts, line status, empty/error states and the offline banner. */
import type { ReactNode } from 'react'
import { SecondaryButton } from './board.tsx'
import { useConnectivity } from './connectivity.ts'
import { cx } from './cx.ts'
import { Icon } from './icons.tsx'

export interface AlertCardProps {
  title: string
  children?: ReactNode
  severity?: 'info' | 'warning' | 'severe'
  meta?: ReactNode
}

export function AlertCard({ title, children, severity = 'warning', meta }: AlertCardProps) {
  return (
    <article
      className={cx(
        'rounded-card border-l-4 bg-white/90 p-4 shadow-card dark:bg-night-card',
        severity === 'severe'
          ? 'border-cancel-text'
          : severity === 'warning'
            ? 'border-ferry-orange'
            : 'border-aqua-text',
      )}
    >
      <h3 className="flex items-center gap-2 text-sm font-bold">
        <Icon
          name="alert"
          size={18}
          className={severity === 'info' ? 'text-aqua-text' : 'text-ferry-orange-dark'}
        />
        {title}
      </h3>
      {children ? (
        <div className="mt-1.5 text-sm text-gray-700 dark:text-night-text/80">{children}</div>
      ) : null}
      {meta ? <p className="mt-2 text-xs text-sched-text">{meta}</p> : null}
    </article>
  )
}

export type LineHealth = 'good' | 'minor' | 'major' | 'works'

export interface LineStatusProps {
  lines: Array<{
    id: string
    name: string
    color?: string
    status: LineHealth
    detail?: string
    /** Chip text override, e.g. "Platform change" (defaults per status). */
    statusText?: string
  }>
}

const HEALTH: Record<LineHealth, { text: string; className: string }> = {
  good: { text: 'Good service', className: 'bg-chip-later-bg text-chip-later-text' },
  minor: { text: 'Minor delays', className: 'bg-[#FFEDD5] text-[#9A3412]' },
  major: { text: 'Disruption', className: 'bg-cancel-bg text-cancel-text' },
  works: { text: 'Planned works', className: 'bg-[#E0F2FE] text-[#075985]' },
}

/** Line-status board (train alerts, T-Alerts): line colour bar, name, note and a status chip. */
export function LineStatus({ lines }: LineStatusProps) {
  return (
    <ul className="divide-y divide-ferry-orange/10 overflow-hidden rounded-card bg-white/90 shadow-card dark:bg-night-card">
      {lines.map((l) => (
        <li key={l.id} data-status={l.status} className="flex min-h-11 items-center gap-2.5 px-3.5 py-2.5">
          <span
            aria-hidden="true"
            className="h-7.5 w-1.5 shrink-0 rounded-full"
            style={{ background: l.color ? `#${l.color}` : 'var(--color-ferry-aqua)' }}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] font-bold">{l.name}</span>
            {l.detail ? (
              <span className="block truncate text-xs text-gray-600 dark:text-night-text/70">{l.detail}</span>
            ) : null}
          </span>
          <span
            className={cx(
              'shrink-0 rounded-full px-2.5 py-1 text-xs font-bold whitespace-nowrap',
              HEALTH[l.status].className,
            )}
          >
            {l.statusText ?? HEALTH[l.status].text}
          </span>
        </li>
      ))}
    </ul>
  )
}

export interface EmptyStateProps {
  title: string
  children?: ReactNode
}

export function EmptyState({ title, children }: EmptyStateProps) {
  return (
    <div
      className="rounded-card bg-white/90 px-4 py-8 text-center shadow-card dark:bg-night-card"
      role="status"
    >
      <p className="font-semibold text-gray-700 dark:text-night-text">{title}</p>
      {children ? <div className="mt-2 text-sm text-sched-text">{children}</div> : null}
    </div>
  )
}

export interface ErrorStateProps {
  title?: string
  children?: ReactNode
  onRetry?: () => void
}

export function ErrorState({ title = "Couldn't load live times", children, onRetry }: ErrorStateProps) {
  return (
    <div
      className="rounded-card border border-cancel-text/20 bg-white/90 p-4 shadow-card dark:bg-night-card"
      role="alert"
    >
      <p className="flex items-center gap-2 font-semibold text-cancel-text">
        <Icon name="alert" size={18} />
        {title}
      </p>
      {children ? (
        <div className="mt-1.5 text-sm text-gray-700 dark:text-night-text/80">{children}</div>
      ) : null}
      {onRetry ? (
        <SecondaryButton className="mt-3 min-h-10 px-4 text-sm" onClick={onRetry}>
          Try again
        </SecondaryButton>
      ) : null}
    </div>
  )
}

/**
 * The banner for a board that can't show live times. 'offline' only while the device has no connection; 'delayed'
 * while it is online but live data is failing or slow (connectivity's liveDegraded: pass a board's LiveState through
 * `shownState`); the others are the API's own answer (SCHEDULED in the header).
 */
export type OfflineKind = 'offline' | 'delayed' | 'unavailable' | 'stale' | 'reloading'

const OFFLINE_TEXT: Record<OfflineKind, { title: string; body: string }> = {
  offline: { title: 'Offline · scheduled', body: 'You are offline. Showing saved timetable times.' },
  delayed: {
    title: 'Live data delayed · showing timetable',
    body: 'Live times are slow to load. Showing timetable times; retrying.',
  },
  unavailable: { title: 'Live times unavailable', body: 'Showing scheduled times. We keep retrying.' },
  stale: {
    title: 'Live times delayed',
    body: 'Live updates are late, so these are timetable times. We keep retrying.',
  },
  reloading: { title: 'Timetable updating', body: 'Showing scheduled times while the new timetable loads.' },
}

/**
 * Did a saved card's request fail because the API doesn't know its stop (HTTP 404 with ErrorResponse error "unknown
 * stop")? TransLink drops a stop from the timetable while it is closed (Bulimba ferry terminal, 9 Nov to mid-Dec 2026),
 * and that is no outage: the card says so, and it makes no claim for the page's header (neither LIVE nor a failure).
 * Any other 404 is an ordinary failure (Codex r1). Each app's ApiError carries the status and the 404's body.
 */
export const isMissingStop = (error: unknown): boolean => {
  const e = error as { status?: unknown; body?: string } | null | undefined
  try {
    // The top-level error only (Codex r2): a nested `"error":"unknown stop"` is some other 404. A body that isn't a
    // JSON object (none, text, null) throws: not missing.
    return e?.status === 404 && JSON.parse(e.body as string).error === 'unknown stop'
  } catch {
    return false
  }
}

/** A saved card's line when its request failed with nothing to show (isMissingStop, or any other failure). */
export const cardFailedText = (error: unknown): string =>
  isMissingStop(error)
    ? 'No services in the current timetable.'
    : 'Live times unavailable right now. We keep retrying; open the board for scheduled times.'

export interface OfflineBannerProps {
  kind: OfflineKind
  detail?: ReactNode
}

export function OfflineBanner({ kind, detail }: OfflineBannerProps) {
  const t = OFFLINE_TEXT[kind]
  return (
    <div
      role="status"
      data-banner={kind}
      className="flex items-start gap-2.5 rounded-card border border-ferry-orange/30 bg-ferry-orange-light/70 px-3.5 py-2.5 text-sm text-charcoal dark:bg-night-card dark:text-night-text"
    >
      <Icon
        name={kind === 'offline' ? 'offline' : 'alert'}
        size={18}
        className="mt-0.5 shrink-0 text-ferry-orange-dark"
      />
      <p>
        <strong className="font-bold">{t.title}</strong>
        <span className="block text-xs text-gray-700 dark:text-night-text/80">{detail ?? t.body}</span>
      </p>
    </div>
  )
}

export interface OfflineScreenProps {
  /** What couldn't load, e.g. "This screen". */
  what?: string
  children?: ReactNode
}

/**
 * A screen whose data needs the network, opened offline (R7-T2): the offline banner and a plain explanation, never
 * the error boundary's "Something went wrong". The app retries by itself (retryWhenBack) and the screen replaces this
 * once its data loads. While the device is online (a request failed or was slow), it says the screen is retrying.
 */
export function OfflineScreen({ what = 'This screen', children }: OfflineScreenProps) {
  const offline = useConnectivity() === 'offline'
  return (
    <div data-offline-route="" className="mx-auto flex max-w-3xl flex-col gap-3 px-3.5 py-6 md:px-4">
      <OfflineBanner
        kind={offline ? 'offline' : 'delayed'}
        detail={
          offline
            ? `${what} needs a connection. It loads by itself when you're back online.`
            : `${what} couldn't load yet. We keep retrying.`
        }
      />
      {children}
    </div>
  )
}
