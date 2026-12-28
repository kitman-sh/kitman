import type { MissionCatchUp } from './activities'
import { cutText, fitByCutting, jsonBytes, leadingWithin, resultMaxBytes } from './fit'

const withSummaries =
  (longest: number) =>
  (caughtUp: MissionCatchUp): MissionCatchUp => ({
    ...caughtUp,
    failedRuns: caughtUp.failedRuns.map(({ failureSummary, ...failed }) => ({
      ...failed,
      ...(failureSummary === undefined || longest === 0
        ? undefined
        : { failureSummary: cutText(failureSummary, longest) })
    }))
  })

/** The newest of `items` that take at most `budget` bytes together, in the order they came, and the bytes they take. */
const newestWithin = <Item extends { readonly occurredAt: string }>(items: readonly Item[], budget: number) => {
  const { kept, used } = leadingWithin(
    items.toSorted((one, other) => Date.parse(other.occurredAt) - Date.parse(one.occurredAt)),
    budget
  )

  const newest = new Set(kept)

  return { kept: items.filter(item => newest.has(item)), used }
}

const newestOnly = (caughtUp: MissionCatchUp): MissionCatchUp => {
  const { failedRuns, openQuestions } = withSummaries(0)(caughtUp)
  const most = { failedRuns: Number.MAX_SAFE_INTEGER, openQuestions: Number.MAX_SAFE_INTEGER }
  const budget = resultMaxBytes - jsonBytes({ failedRuns: [], openQuestions: [], omitted: most })
  const questions = newestWithin(openQuestions, budget / 2)
  const failures = newestWithin(failedRuns, budget - questions.used)

  return {
    failedRuns: failures.kept,
    openQuestions: questions.kept,
    omitted: {
      failedRuns: failedRuns.length - failures.kept.length,
      openQuestions: openQuestions.length - questions.kept.length
    }
  }
}

/**
 * What waits on a Mission's PM, within one journal entry: every failed Run and Question while they fit with their
 * failure summaries cut or left out, else the newest, counting in `omitted` what it left out.
 */
export const fitCatchUp = (caughtUp: MissionCatchUp) =>
  fitByCutting(caughtUp, [...[1000, 240, 80, 0].map(withSummaries), newestOnly])
