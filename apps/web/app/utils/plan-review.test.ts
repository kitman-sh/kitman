import type { ReadQuestion, RunArtifact } from '@kitman/core'
import { Answer } from '@kitman/core/question-answer'
import {
  planReviewAnswer,
  planReviewNotes,
  planReviewNotesAnswer,
  type PlanAddressed,
  type PlanReview
} from '@kitman/core/plan-review'
import { describe, expect, test } from 'vitest'
import {
  commentStatuses,
  opensOnPlan,
  planApprovalAnswer,
  planReviewState,
  planRevisions,
  reviewFits,
  shownAnswer
} from './plan-review'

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

const question = (stepKey: string, fields: Partial<ReadQuestion> = {}): ReadQuestion => ({
  id: `question-${stepKey}`,
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey,
  waitId: `wait-${stepKey}`,
  prompt: 'Review revision 1 of the plan',
  freeText: true,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
  status: 'open',
  heldTasks: [],
  heldCount: 0,
  createdAt: at,
  updatedAt: at,
  ...fields
})

const answered = (stepKey: string, value: string, fields: Partial<ReadQuestion> = {}) =>
  question(stepKey, {
    status: 'answered',
    answer: { value, answeredByUserId: 'ada', idempotencyKey: 'key', answeredAt: at },
    ...fields
  })

const declaring = (revision: number): Partial<ReadQuestion> => ({
  freeText: false,
  answerSchema: planReviewNotes(revision),
  decision: {
    options: [
      { id: 'approve', label: 'Approve', action: 'Approve plan', consequence: 'Approves this revision.' },
      { id: 'request_changes', label: 'Request changes', consequence: 'Requests changes.' }
    ],
    recommendation: { option: 'approve', why: 'Looks good.' }
  }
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
    const approvedWith = (value: string, fields: Partial<ReadQuestion> = {}) =>
      planReviewState({ status: 'running', artifacts: revisions, questions: [answered('review:2', value, fields)] })

    expect(approvedWith('approve', declaring(2))).toEqual({ kind: 'approved', revision: 2 })
    expect(approvedWith('Approve plan', declaring(2))).toEqual({ kind: 'revising', revision: 2 })
    // A Loop before 5.0.0 declared no schema and approved on these words.
    expect(approvedWith('Approve plan')).toEqual({ kind: 'approved', revision: 2 })
    expect(approvedWith('Approve plan, unattended')).toEqual({ kind: 'approved', revision: 2 })
    expect(approvedWith('{"approve":true}')).toEqual({ kind: 'revising', revision: 2 })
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
  test("shows a Plan's review decision in words, and any other answer as it is", () => {
    const reviewing = question('planReviewed[1]/review', declaring(1))

    const other = question('decide', {
      freeText: false,
      answerSchema: Answer.struct({ approve: Answer.literal(true) })
    })

    expect(shownAnswer(reviewing, { value: planReviewNotesAnswer(review) })).toBe(
      'Requested changes to revision 1: 2 notes'
    )
    expect(shownAnswer(reviewing, { value: planReviewAnswer(review) })).toBe(
      'Requested changes to revision 1: 2 comments'
    )
    expect(shownAnswer(reviewing, { value: 'approve' })).toBe('Approved the plan')
    expect(shownAnswer(reviewing, { value: 'Ship it' })).toBe('Ship it')
    expect(shownAnswer(other, { value: '{"approve":true}' })).toBe('{"approve":true}')
    expect(shownAnswer(question('notes'), { value: planReviewAnswer(review) })).toBe(planReviewAnswer(review))
  })

  test('shows an answer that picked a drafted option by its words, not its id', () => {
    const drafted = { optionId: 'draft-1', label: 'Ship behind a flag', consequence: 'Nobody sees it yet' }

    expect(shownAnswer(question('notes'), { value: 'draft-1', drafted })).toBe('Ship behind a flag: Nobody sees it yet')
  })

  test("shows a decision's answer by its option's label", () => {
    const decided = question('decide', {
      decision: {
        options: [
          { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
          { id: 'old', label: 'Old layout', consequence: 'Nothing changes.' }
        ],
        recommendation: { option: 'new', why: 'It fits a phone.' }
      }
    })

    expect(shownAnswer(decided, { value: 'old' })).toBe('Old layout')
  })
})

describe('planApprovalAnswer', () => {
  test("approves in the format the review Question's Loop reads: option id for decisions, legacy words without", () => {
    expect(planApprovalAnswer(question('planReviewed[1]/review', declaring(1)))).toBe('approve')
    expect(
      planApprovalAnswer(
        question('planReviewed[1]/review', { answerSchema: Answer.struct({ approve: Answer.literal(true) }) })
      )
    ).toBe('{"approve":true}')
    expect(planApprovalAnswer(question('planReviewed[1]/review'))).toBe('Approve plan')
  })
})
