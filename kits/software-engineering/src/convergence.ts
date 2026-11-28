import { isBlocking, type MergedFinding, type SettledRound } from '@kitman-sh/sdk/loop'

/** The reviewer seat that runs in every Review round, so its counts compare from one round to the next. */
const everyRoundSeat = 'code-review'

/** From this many blockers and majors, a count that only stays level is not converging. */
const levelLimit = 3

const raisedAsBlocking = (finding: MergedFinding) =>
  isBlocking(finding) && (finding.blockingSeats ?? finding.seats).includes(everyRoundSeat)

/** The blockers and majors of the seat that runs in every round, still open or disputed after a Review round. */
export const blockingCount = (settled: SettledRound) =>
  [...settled.open, ...settled.standing.map(entry => entry.finding)].filter(raisedAsBlocking).length

/**
 * Why a Build whose Review rounds had these blocking counts, first to last, may not start a Rebuild; undefined when it
 * may.
 */
export const rebuildRefusal = (counts: readonly number[]) => {
  const previous = counts.at(-2)
  const latest = counts.at(-1)

  if (previous === undefined || latest === undefined) return undefined

  const change =
    latest > previous
      ? `rose from ${previous} to ${latest}`
      : latest === previous && latest >= levelLimit
        ? `stayed level at ${latest}`
        : undefined

  return change === undefined
    ? undefined
    : `its Review rounds are not converging: the ${everyRoundSeat} reviewer's blockers and majors ${change} in the last Review round (${counts.join(', ')})`
}
