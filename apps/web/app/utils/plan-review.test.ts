import type { Question, RunArtifact } from '@kitman/core'
import { PlanApproval, planReviewAnswer, type PlanAddressed, type PlanReview } from '@kitman/core/plan-review'
import { describe, expect, test } from 'vitest'
import { commentStatuses, opensOnPlan, planReviewState, planRevisions, reviewFits, shownAnswer } from './plan-review'

const at = '2026-11-20T10:00:00.000Z'

const document = (
  revision: number,
  text: string,
  answered: { readonly review?: PlanReview; readonly addressed?: readonly PlanAddressed[] } = {}
): RunArtifact => ({
  id: `artifact-${revision}`,
  runId: 'run-1',
  step: revision === 1 ? 'document' : `document:review-${revision}`,
  kind: 'plan_document',
  title: 'Single sign-on',
  text,
  data: { revision, ...answered },
  createdAt: at
})

const question = (stepKey: string, fields: Partial<Question> = {}): Question => ({
  id: `question-${stepKey}`,
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey,
  waitId: `wait-${stepKey}`,
  prompt: 'Review revision 1 of the plan',
  freeText: true,
  responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: at,
  updatedAt: at,
  ...fields
})

const answered = (stepKey: string, value: string) =>
  question(stepKey, {
    status: 'answered',
    answer: { value, answeredByUserId: 'ada', idempotencyKey: 'key', answeredAt: at }
  })

const review = {
  revision: 1,
  comments: [
    { id: 'c1', quote: 'Admins', body: 'Members too.', line: 3, start: 15, end: 21 },
    { id: 'c2', quote: 'Build api', body: 'Name it.', line: 7, start: 40, end: 49 }
  ]
}

const firstRevision = document(1, '# Single sign-on\n\nAdmins sign in.')

const secondRevision = document(2, '# Single sign-on\n\nEveryone signs in.', {
  review,
  addressed: [{ comment: 'c1', how: 'Everyone signs in now' }]
})

const revisions = [firstRevision, secondRevision]

const other: RunArtifact = { ...document(1, 'spec'), id: 'spec', kind: 'plan_spec' }

describe('planRevisions', () => {
  test('lists the plan’s revisions in order with the review each answers, from its stored documents only', () => {
    expect(planRevisions([secondRevision, other, firstRevision])).toEqual([
      {
        revision: 1,
        title: 'Single sign-on',
        text: '# Single sign-on\n\nAdmins sign in.',
        addressed: [],
        declined: []
      },
      {
        revision: 2,
        title: 'Single sign-on',
        text: '# Single sign-on\n\nEveryone signs in.',
        review,
        addressed: [{ comment: 'c1', how: 'Everyone signs in now' }],
        declined: []
      }
    ])
  })
})

describe('commentStatuses', () => {
  test('marks each comment of the review a revision answers addressed, with how, or open', () => {
    const second = planRevisions(revisions).at(-1)

    expect(second && commentStatuses(second)).toEqual([
      { comment: review.comments[0], status: 'addressed', how: 'Everyone signs in now' },
      { comment: review.comments[1], status: 'open' }
    ])
  })
})

describe('planReviewState', () => {
  test('a revision with its review Question open waits for the reviewer', () => {
    const open = question('review:2')

    expect(
      planReviewState({ status: 'blocked', artifacts: revisions, questions: [answered('review:1', 'x'), open] })
    ).toEqual({
      kind: 'reviewing',
      revision: 2,
      question: open
    })
  })

  test('finds the review of a Plan built of Steps, named by its revision', () => {
    const open = question('planReviewed[2]/review')

    expect(
      planReviewState({
        status: 'blocked',
        artifacts: revisions,
        questions: [answered('planReviewed[1]/review', 'x'), question('refined/refine'), open]
      })
    ).toEqual({ kind: 'reviewing', revision: 2, question: open })
  })

  test('a review that requested changes and has no newer revision yet is being revised', () => {
    const state = planReviewState({
      status: 'running',
      artifacts: revisions,
      questions: [answered('review:1', 'x'), answered('review:2', planReviewAnswer({ ...review, revision: 2 }))]
    })

    expect(state).toEqual({ kind: 'revising', revision: 2 })
  })

  test('an approved revision is approved, and a Run that ended mid-revision is not revising', () => {
    expect(
      planReviewState({ status: 'running', artifacts: revisions, questions: [answered('review:2', PlanApproval)] })
    ).toEqual({ kind: 'approved', revision: 2 })
    expect(planReviewState({ status: 'failed', artifacts: revisions, questions: [answered('review:2', 'x')] })).toEqual(
      {
        kind: 'idle'
      }
    )
  })
})

describe('opensOnPlan', () => {
  test('the Run page opens on the plan while a revision waits for review or is revised, not once approved', () => {
    expect(opensOnPlan({ kind: 'reviewing', revision: 2, question: question('review:2') })).toBe(true)
    expect(opensOnPlan({ kind: 'revising', revision: 2 })).toBe(true)
    expect(opensOnPlan({ kind: 'approved', revision: 2 })).toBe(false)
    expect(opensOnPlan({ kind: 'idle' })).toBe(false)
  })
})

describe('reviewFits', () => {
  test('a review fits while its answer stays within what a Question takes', () => {
    expect(reviewFits(review)).toBe(true)
    expect(
      reviewFits({
        revision: 1,
        comments: Array.from({ length: 60 }, (_, index) => ({ id: `c${index}`, body: 'x'.repeat(100) }))
      })
    ).toBe(false)
  })
})

describe('shownAnswer', () => {
  test('shows a review answer as its count of comments, and any other answer as it is', () => {
    expect(shownAnswer(planReviewAnswer(review))).toBe('Requested changes to revision 1: 2 comments')
    expect(shownAnswer(PlanApproval)).toBe(PlanApproval)
  })
})
