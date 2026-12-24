import { Answer, type AnswerOf, answerValue, type DecisionDeclaration, type DecisionLimits } from '@kitman/core'

/** The options of a ChangeRequest approval, which its answers name. */
export const approveOption = 'approve'

export const requestChangesOption = 'request_changes'

/** Requesting changes in the person's own words, which the review records as its summary. */
export const requestedChanges = Answer.describe(
  Answer.struct({
    option: Answer.literal(requestChangesOption),
    summary: Answer.string({ minLength: 1, maxLength: 4000 })
  }),
  `what to change, as {"option":"${requestChangesOption}","summary":"<what to change>"}`
)

export type ApprovalReview =
  | { readonly outcome: 'approved' }
  | { readonly outcome: 'changes_requested'; readonly summary?: string }

/** The review an approval's answer makes; undefined for an answer that is none, blank words included. */
export const approvalReview = (answer: string): ApprovalReview | undefined => {
  if (answer === approveOption) return { outcome: 'approved' }

  if (answer === requestChangesOption) return { outcome: 'changes_requested' }

  const read = answerValue(requestedChanges, answer)

  if (read === undefined) return undefined

  // SAFETY: answerValue checked the value against this schema.
  const summary = (read.value as AnswerOf<typeof requestedChanges>).summary.trim()

  return summary === '' ? undefined : { outcome: 'changes_requested', summary }
}

/** A check recorded for a ChangeRequest's head. */
export type HeadCheck = {
  readonly name: string
  /** `failed_before` failed on the base too, so the change did not break it. */
  readonly status: 'passed' | 'failed' | 'failed_before' | 'skipped' | 'running' | 'canceled'
  readonly reportedBy: string
}

const results: Record<HeadCheck['status'], string> = {
  passed: 'Passed',
  failed: 'Failed',
  failed_before: 'Failed, and before this change too',
  skipped: 'Skipped',
  running: 'Running',
  canceled: 'Canceled'
}

const shownName = (name: string) => (name.length > 240 ? `${name.slice(0, 239)}…` : name)

const mostFailedNamed = 5

const checksTable = (checks: readonly HeadCheck[], mostRows: number) => {
  const failedFirst = [
    ...checks.filter(check => check.status === 'failed'),
    ...checks.filter(check => check.status !== 'failed')
  ]

  const shown = failedFirst.length <= mostRows ? failedFirst : failedFirst.slice(0, mostRows - 1)
  const left = failedFirst.length - shown.length

  return {
    kind: 'table' as const,
    columns: ['Check', 'Result', 'Reported by'],
    rows:
      checks.length === 0
        ? [['No check reported at this head', '', '']]
        : [
            ...shown.map(check => [shownName(check.name), results[check.status], check.reportedBy]),
            ...(left === 0 ? [] : [[`${left} more`, '', '']])
          ]
  }
}

/** What Kitman recommends: request changes while a check the change broke fails, else approve. */
const recommendationOf = (checks: readonly HeadCheck[]): DecisionDeclaration['recommendation'] => {
  const failed = checks.flatMap(check => (check.status === 'failed' ? [shownName(check.name)] : []))

  if (failed.length > 0) {
    const more = failed.length - mostFailedNamed

    return {
      option: requestChangesOption,
      why: `These checks fail at this head: ${failed.slice(0, mostFailedNamed).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`
    }
  }

  return {
    option: approveOption,
    why: checks.some(check => check.status === 'passed')
      ? 'No check the change broke fails at this head, and its Run waits only for this approval.'
      : 'Its Run waits only for this approval, but no check has passed at this head, so read the diff first.'
  }
}

/** A person's approval of a ChangeRequest at the head under review, as a decision within the Workspace's limits. */
export const approvalDecision = (
  about: {
    readonly changeRequestId: string
    /** Its number as its forge writes it, such as `!42`. */
    readonly reference: string
    readonly head?: string
    readonly checks: readonly HeadCheck[]
  },
  limits: Pick<DecisionLimits, 'blocksPerBody' | 'tableRows'>
): DecisionDeclaration => ({
  options: [
    {
      id: approveOption,
      label: 'Approve',
      consequence: `Approves its head${about.head === undefined ? '' : ` at ${about.head.slice(0, 8)}`} as you, as approving it on its page does, and its Run goes on.`,
      action: `Approve ${about.reference}`.slice(0, 60)
    },
    {
      id: requestChangesOption,
      label: 'Request changes',
      consequence: 'Records that you request changes on it, with what you write as the summary, as its page does.',
      action: 'Request changes'
    }
  ],
  answerSchema: requestedChanges,
  recommendation: recommendationOf(about.checks),
  blocks: [
    { kind: 'diff' as const, changeRequestId: about.changeRequestId },
    checksTable(about.checks, limits.tableRows)
  ].slice(0, limits.blocksPerBody),
  kind: 'person_approval',
  unanswered: { waits: true }
})
