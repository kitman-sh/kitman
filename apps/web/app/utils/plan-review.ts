import type { Question, QuestionAnswer, RunArtifact, RunShow } from '@kitman/core'
import { answerWords } from '@kitman/core/decision-question'
import {
  PlanAddressed,
  PlanDeclined,
  PlanReview,
  PlanReviewAnswerLimit,
  planReviewAnswer,
  planReviewNotesAnswer,
  planReviewSummary,
  type PlanReviewComment
} from '@kitman/core/plan-review'
import { answerLabel } from '@kitman/core/question-choices'
import * as Schema from 'effect/Schema'

/** One revision of a Plan Run's plan, as the Plan Loop stores it whole. */
export type PlanRevision = {
  readonly revision: number
  readonly title: string
  readonly text: string
  /** The review this revision answers; none for the first. */
  readonly review?: PlanReview
  readonly addressed: readonly PlanAddressed[]
  readonly declined: readonly PlanDeclined[]
}

const DocumentData = Schema.Struct({
  revision: Schema.Int,
  review: Schema.optionalKey(PlanReview),
  addressed: Schema.optionalKey(Schema.Array(PlanAddressed)),
  declined: Schema.optionalKey(Schema.Array(PlanDeclined))
})

const decodeData = Schema.decodeUnknownOption(DocumentData)

export const planRevisions = (artifacts: readonly RunArtifact[]): readonly PlanRevision[] =>
  artifacts
    .flatMap(artifact => {
      if (artifact.kind !== 'plan_document') return []

      const data = decodeData(artifact.data)

      return data._tag === 'None'
        ? []
        : [
            {
              revision: data.value.revision,
              title: artifact.title,
              text: artifact.text,
              ...(data.value.review === undefined ? undefined : { review: data.value.review }),
              addressed: data.value.addressed ?? [],
              declined: data.value.declined ?? []
            }
          ]
    })
    .sort((left, right) => left.revision - right.revision)

export type CommentStatus =
  | { readonly comment: PlanReviewComment; readonly status: 'addressed'; readonly how: string }
  | { readonly comment: PlanReviewComment; readonly status: 'open'; readonly why?: string }

/**
 * Each comment of the review a revision answers: addressed when the planner says this revision answers it, else open,
 * with why when the planner says why it did not act on it.
 */
export const commentStatuses = (revision: PlanRevision): readonly CommentStatus[] =>
  (revision.review?.comments ?? []).map(comment => {
    const addressed = revision.addressed.find(entry => entry.comment === comment.id)

    if (addressed !== undefined) return { comment, status: 'addressed', how: addressed.how }

    const declined = revision.declined.find(entry => entry.comment === comment.id)

    return declined === undefined ? { comment, status: 'open' } : { comment, status: 'open', why: declined.why }
  })

export type PlanReviewState =
  | { readonly kind: 'reviewing'; readonly revision: number; readonly question: Question }
  | { readonly kind: 'revising'; readonly revision: number }
  | { readonly kind: 'approved'; readonly revision: number }
  | { readonly kind: 'idle' }

/** The Plan Loop's Question that waits on a person's review of a revision, and which: `review:<revision>` before 3.0.0. */
const reviewStep = /^(?:review:(\d+)|planReviewed\[(\d+)\]\/review)$/u

/** The revision of the plan a Question asks a person to review; none for any other Question. */
export const reviewedRevision = (stepKey: string) => {
  const [, before, revision = before] = reviewStep.exec(stepKey) ?? []

  return revision === undefined ? undefined : Number(revision)
}

/** What a Plan Loop before 5.0.0 approves on, its review Question declaring no answer schema. */
const pinnedApprovals: readonly string[] = ['approve plan', 'approve plan, unattended']

const LegacyApproval = Schema.Struct({ approve: Schema.Literal(true) })

const decodeLegacyApproval = Schema.decodeUnknownOption(Schema.fromJsonString(LegacyApproval))

/** The answer that approves the revision a review Question asks about, as the Loop that asked it reads one. */
export const planApprovalAnswer = (question: Pick<Question, 'decision' | 'answerSchema'>) =>
  question.decision !== undefined
    ? 'approve'
    : question.answerSchema === undefined
      ? 'Approve plan'
      : '{"approve":true}'

const approves = (question: Pick<Question, 'decision' | 'answerSchema' | 'stepKey'>, answer: string) => {
  if (question.decision !== undefined) return answer === 'approve'

  if (question.answerSchema === undefined) return pinnedApprovals.includes(answer.trim().toLowerCase())

  return decodeLegacyApproval(answer)._tag === 'Some'
}

const ongoing: readonly string[] = ['pending', 'running', 'blocked']

/** Where the newest revision's review stands: waiting on a person, sent back to the planner, or approved. */
export const planReviewState = (
  show: Pick<RunShow, 'artifacts' | 'questions'> & { readonly status: string }
): PlanReviewState => {
  const latest = planRevisions(show.artifacts).at(-1)?.revision

  if (latest === undefined) return { kind: 'idle' }

  const question = show.questions.find(entry => reviewedRevision(entry.stepKey) === latest)

  if (question === undefined) return { kind: 'idle' }

  if (question.status === 'open') return { kind: 'reviewing', revision: latest, question }

  const answer = question.answer?.value

  if (answer !== undefined && approves(question, answer)) return { kind: 'approved', revision: latest }

  return answer !== undefined && ongoing.includes(show.status)
    ? { kind: 'revising', revision: latest }
    : { kind: 'idle' }
}

export const reviewFits = (review: PlanReview, question?: Pick<Question, 'decision'>) =>
  (question?.decision !== undefined ? planReviewNotesAnswer(review) : planReviewAnswer(review)).length <=
  PlanReviewAnswerLimit

/** Whether the Run page opens on its Plan tab: while a revision waits for its review or is being revised from it. */
export const opensOnPlan = (state: PlanReviewState) => state.kind === 'reviewing' || state.kind === 'revising'

/** An answer to `question` as a Run shows it: a Plan's review decision in words, an option by its label or draft. */
export const shownAnswer = (
  question: Pick<Question, 'stepKey' | 'decision'>,
  answer: Pick<QuestionAnswer, 'value' | 'drafted'>
) =>
  (reviewedRevision(question.stepKey) === undefined ? undefined : planReviewSummary(answer.value)) ??
  (answer.drafted === undefined ? answerLabel(question, answer.value) : answerWords(answer))
