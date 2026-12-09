import * as Schema from 'effect/Schema'
import { isUnresolved, type DriftReport } from './drift'
import type { Intent } from './intent'
import { semanticConstraints, type JudgementReading } from './judgement'

export const AlignmentVerdict = Schema.Literals(['aligned', 'not_aligned', 'unverified'])

export type AlignmentVerdict = typeof AlignmentVerdict.Type

/** Whether a completed Run did what it was asked, with why, against the Intent version it was judged on. */
export const Alignment = Schema.Struct({
  verdict: AlignmentVerdict,
  reasons: Schema.Array(Schema.String),
  intentVersion: Schema.Int,
  judgedAt: Schema.Date
})

export type Alignment = typeof Alignment.Type

export type AlignmentFinding = Pick<Alignment, 'verdict' | 'reasons'>

/** The final Judgement as Alignment reads it. */
export type FinalJudgement =
  | { readonly kind: 'judged'; readonly reading: JudgementReading }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'rules_only' }

export const deriveAlignment = (input: {
  readonly intent: Intent
  readonly reports: readonly DriftReport[]
  /** False when the last evidence left the rules unchecked or left changed paths out. */
  readonly rulesChecked: boolean
  readonly judgement: FinalJudgement
}): AlignmentFinding => {
  const { intent, judgement } = input
  const reading = judgement.kind === 'judged' ? judgement.reading : undefined
  const open = input.reports.filter(isUnresolved)
  // The Run's own review settles the done-when list.
  const doneWhen = reading?.scopeReviewed === true ? [] : intent.doneWhen

  const notAligned = [
    ...open.filter(report => report.severity === 'block').map(report => `Open Drift Report: ${report.constraintText}`),
    ...(reading?.goal === 'not_met' ? [`Goal not met: ${intent.goal}`] : []),
    ...doneWhen.flatMap((item, index) => (reading?.doneWhen?.[index] === 'not_met' ? [`Not done: ${item}`] : []))
  ]

  if (notAligned.length > 0) return { verdict: 'not_aligned', reasons: notAligned }

  const hasRules = intent.constraints.some(constraint => constraint.kind === 'rule')

  const unverified = [
    ...(hasRules && !input.rulesChecked ? ['The rules could not be checked on the last change'] : []),
    ...(judgement.kind === 'skipped' ? [`The final Judgement was skipped: ${judgement.reason}`] : []),
    ...open.map(report => `Open Drift Report: ${report.constraintText}`),
    ...(reading === undefined
      ? []
      : [
          ...semanticConstraints(intent).flatMap(constraint =>
            reading.constraints.find(entry => entry.constraintId === constraint.id)?.verdict === 'holds'
              ? []
              : [`Not shown to hold: ${constraint.text}`]
          ),
          ...(reading.goal === 'met' ? [] : [`Goal not shown met: ${intent.goal}`]),
          ...doneWhen.flatMap((item, index) => (reading.doneWhen?.[index] === 'met' ? [] : [`Not shown done: ${item}`]))
        ])
  ]

  if (unverified.length > 0) return { verdict: 'unverified', reasons: unverified }

  return {
    verdict: 'aligned',
    reasons: [
      judgement.kind === 'rules_only'
        ? 'Every rule passed'
        : reading?.scopeReviewed === true
          ? "The goal was met and every constraint holds; the Run's own review settles its acceptance criteria"
          : 'The goal and every done-when item were met, and every constraint holds'
    ]
  }
}
