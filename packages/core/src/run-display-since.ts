import type { Run, RunDisplayState } from './loop'

/** A stretch in which a replica of an eligible Runner was live, by ISO instants. */
export type RunnerPresence = {
  /** The heartbeat that began it; null when Kitman recorded none. */
  readonly from: string | null
  /** When it ended, or will without another heartbeat. */
  readonly until: string
  /** False when `until` is only the latest it can have ended. */
  readonly untilKnown: boolean
}

export type RunDisplaySinceInput = {
  readonly run: Pick<Run, 'status' | 'pausedAt' | 'completedAt'>
  /** The state `runDisplay` gives the Run at `now`. */
  readonly state: RunDisplayState
  /** The kind of the Run's own state, and when it entered it; null when Kitman recorded none. */
  readonly own: { readonly kind: RunDisplayState; readonly since: string | null }
  /** When the Run's program last let go of its lease, or was without one, while a Child Run of it had not settled. */
  readonly waitedOnChildrenAt?: string | undefined
  readonly questionsBelow: {
    /** When the oldest open Question below the Run opened. */
    readonly openedAt?: string | undefined
    /** When a Question below the Run last stopped being open. */
    readonly closedAt?: string | undefined
  }
  readonly eligibleRunners: readonly RunnerPresence[]
  /** Until when a Runner that is not among `eligibleRunners` may have been eligible; none when none was. */
  readonly othersEligibleUntil?: string | undefined
  readonly now: string
}

const settled: readonly Run['status'][] = ['completed', 'failed', 'canceled', 'expired']

const latest = (...instants: readonly (string | undefined)[]) =>
  new Date(Math.max(...instants.flatMap(at => (at === undefined ? [] : [Date.parse(at)])))).toISOString()

const notBefore = (at: string | undefined, instant: string) => at !== undefined && Date.parse(at) >= Date.parse(instant)

/** When the last eligible replica went stale or stopped, or `since` when all had by then; null when unknown. */
const lastRunnerLeftAt = ({ eligibleRunners, othersEligibleUntil }: RunDisplaySinceInput, since: string) => {
  if (eligibleRunners.length === 0) return null

  const known = latest(since, ...eligibleRunners.flatMap(presence => (presence.untilKnown ? [presence.until] : [])))

  const maybeLater = [
    othersEligibleUntil,
    ...eligibleRunners.flatMap(presence => (presence.untilKnown ? [] : [presence.until]))
  ]

  return maybeLater.some(until => until !== undefined && Date.parse(until) > Date.parse(known)) ? null : known
}

/** The start of the unbroken stretch up to `now` with a live replica, or `since` when it began earlier; null when unknown. */
const runnerLiveFrom = ({ eligibleRunners, othersEligibleUntil, now }: RunDisplaySinceInput, since: string) => {
  let start = now

  for (;;) {
    const reaching = eligibleRunners.filter(presence => notBefore(presence.until, start))

    const earliest = Math.min(
      ...reaching.flatMap(({ from, untilKnown }) => (from === null || !untilKnown ? [] : [Date.parse(from)]))
    )

    if (earliest <= Date.parse(since)) return since

    if (earliest >= Date.parse(start)) {
      const mayBeginEarlier =
        reaching.length === 0 ||
        reaching.some(presence => presence.from === null || !presence.untilKnown) ||
        notBefore(othersEligibleUntil, start)

      return mayBeginEarlier ? null : start
    }

    start = new Date(earliest).toISOString()
  }
}

/**
 * When a Run entered the display state `runDisplay` gives it, as an ISO instant; null when Kitman does not know
 * (ADR-0117). While a Run waits on Child Runs it is queued whenever they all are, and nothing records when they began
 * or stopped holding it up, so it reads null then, and running until it next enters a state of its own.
 */
export const runDisplaySince = (input: RunDisplaySinceInput): string | null => {
  const { run, state, own, questionsBelow } = input

  if (settled.includes(run.status)) return run.completedAt ?? null

  if (state === 'paused') return run.pausedAt ?? null

  const { since } = own

  if (since === null) return null

  if (state === 'needs_you') {
    if (own.kind === 'needs_you') return since

    return questionsBelow.openedAt === undefined ? null : latest(since, questionsBelow.openedAt)
  }

  if (own.kind !== 'queued' && own.kind !== 'running') return null

  if (state === 'blocked') {
    const leftAt = lastRunnerLeftAt(input, since)

    return leftAt === null ? null : latest(leftAt, questionsBelow.closedAt)
  }

  if (state !== own.kind || (state === 'running' && notBefore(input.waitedOnChildrenAt, since))) return null

  const liveFrom = runnerLiveFrom(input, since)

  return liveFrom === null ? null : latest(liveFrom, questionsBelow.closedAt)
}
