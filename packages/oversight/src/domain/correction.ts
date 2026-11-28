import { withResolution, type DriftReport } from './drift'
import type { Citation } from './judgement'

/** Corrections per constraint per Run before its report escalates. */
export const CorrectionLimit = 2

/** A foreground Session may have a person typing in it, so it is never sent a Correction. */
export type AgentRouting = 'background' | 'foreground'

export const correctionsSent = (report: DriftReport) =>
  report.history.filter(entry => entry.status === 'correction_sent').length

/**
 * Of the reports a check found, those Kitman corrects and those it escalates to the Delivery Owner. Only a boundary
 * corrects; at the finish there is no later Step to read a Correction.
 */
export const decideCorrections = (input: {
  readonly reports: readonly DriftReport[]
  readonly corrections: boolean
  readonly routing: AgentRouting
  readonly moment: 'boundary' | 'finish'
}) => {
  const pending = input.reports.filter(report => report.status === 'open' || report.status === 'correction_sent')
  const correctable = input.moment === 'boundary' && input.corrections && input.routing === 'background'
  const corrects = (report: DriftReport) => correctable && correctionsSent(report) < CorrectionLimit

  return { correct: pending.filter(corrects), escalate: pending.filter(report => !corrects(report)) }
}

export const recordCorrection = (report: DriftReport, at: Date) =>
  withResolution(report, { status: 'correction_sent', intentVersion: report.intentVersion, at })

export const escalate = (report: DriftReport, at: Date) =>
  withResolution(report, { status: 'escalated', intentVersion: report.intentVersion, at })

/** Cited places a Correction names before it counts the rest. */
const shownCitations = 10

const place = (citation: Citation) => `${citation.path}${citation.line === undefined ? '' : ` line ${citation.line}`}`

/** A fixed one-line template of the Intent's words and the cited places; it never carries a judge's words. */
export const correctionText = (
  report: Pick<DriftReport, 'constraintText' | 'severity'>,
  citations: readonly Citation[]
) => {
  const more = citations.length - shownCitations

  const cited = [...citations.slice(0, shownCitations).map(place), ...(more > 0 ? [`and ${more} more`] : [])].join('; ')

  return `Kitman oversight: this Run breaches a constraint of its Intent. Constraint (${report.severity}): "${report.constraintText}". Cited: ${cited}. Fix it, or stop and say in your Output why it cannot be fixed.`
}
