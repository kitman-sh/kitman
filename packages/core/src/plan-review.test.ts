import { describe, expect, test } from 'vitest'
import * as Schema from 'effect/Schema'
import { answerProblem, answerValue } from './question-answer'
import * as planReviewModule from './plan-review'
import {
  PlanReview,
  PlanReviewAnswerLimit,
  planQuotePlace,
  planReviewAnswer,
  planReviewNotes,
  planReviewNotesAnswer,
  PlanReviewQuoteLimit,
  planReviewSummary,
  readPlanReview,
  type PlanReviewNotes
} from './plan-review'

const LegacyReviewAnswer = Schema.Struct({ planReview: PlanReview })

const decodeLegacyReview = Schema.decodeUnknownSync(Schema.fromJsonString(LegacyReviewAnswer))

const sentReview = (answer: string): PlanReview => decodeLegacyReview(answer).planReview

const decodeNotes = (answer: string, revision: number): PlanReviewNotes | undefined =>
  // SAFETY: `answerValue` gives only a value the notes schema takes, which `PlanReviewNotes` types.
  answerValue(planReviewNotes(revision), answer)?.value as PlanReviewNotes | undefined

const markdown = '# Single sign-on\n\nAdmins **sign in** with SSO.\n\n- [ ] Admins sign out\n\n### api: Build api'

const placed = { id: 'c1', quote: 'Admins', body: 'Members too.', start: 14, end: 20, from: 18, to: 24, line: 3 }

describe('plan review answers', () => {
  test('readPlanDecision is removed from plan-review exports', () => {
    expect('readPlanDecision' in planReviewModule).toBe(false)
    expect('planReviewDecision' in planReviewModule).toBe(false)
    expect('PlanApproval' in planReviewModule).toBe(false)
    expect('planDecisionAnswer' in planReviewModule).toBe(false)
  })

  test('a review read back from its answer takes each quote and line from the revision it answers', () => {
    const answer = planReviewAnswer({ revision: 2, comments: [placed] })

    expect(answer).not.toContain('Admins')
    expect(readPlanReview(sentReview(answer), markdown)).toEqual({
      revision: 2,
      comments: [{ id: 'c1', body: 'Members too.', from: 18, to: 24, quote: 'Admins', line: 3 }]
    })
  })

  test('a comment the source could not place keeps its short quote and line', () => {
    const comment = { id: 'c2', quote: 'Admins sign in', body: 'Members too.', line: 3, start: 14, end: 28 }

    expect(readPlanReview(sentReview(planReviewAnswer({ revision: 1, comments: [comment] })), markdown)).toEqual({
      revision: 1,
      comments: [{ id: 'c2', quote: 'Admins sign in', body: 'Members too.', line: 3 }]
    })
  })

  test("the review Question's notes schema takes request_changes notes for its own revision and refuses words or empty notes", () => {
    const schema = planReviewNotes(1)

    const notesAnswer = JSON.stringify({
      decision: 'request_changes',
      revision: 1,
      notes: [{ ticket: 'api', note: 'Members too.' }]
    })

    expect(answerProblem(schema, notesAnswer)).toBeUndefined()
    expect(decodeNotes(notesAnswer, 1)).toEqual({
      decision: 'request_changes',
      revision: 1,
      notes: [{ ticket: 'api', note: 'Members too.' }]
    })
    expect(answerProblem(schema, planReviewNotesAnswer({ revision: 1, comments: [placed] }))).toBeUndefined()
    expect(answerProblem(schema, JSON.stringify({ decision: 'request_changes', revision: 1, notes: [] }))).toBeDefined()
    expect(answerProblem(schema, planReviewNotesAnswer({ revision: 2, comments: [placed] }))).toBeDefined()
    expect(answerProblem(schema, '{"approve":true}')).toBeDefined()
    expect(answerProblem(schema, 'approve')).toBeDefined()
    expect(answerProblem(schema, 'lgtm')).toContain('It accepts {"decision":"request_changes"')
    expect(decodeNotes(planReviewNotesAnswer({ revision: 1, comments: [placed] }), 2)).toBeUndefined()
  })

  test('a decision reads in words where a Run shows the answer, and other answers as themselves', () => {
    expect(planReviewSummary('approve')).toBe('Approved the plan')
    expect(planReviewSummary(planReviewNotesAnswer({ revision: 2, comments: [placed] }))).toBe(
      'Requested changes to revision 2: 1 note'
    )
    expect(planReviewSummary(planReviewAnswer({ revision: 2, comments: [placed] }))).toBe(
      'Requested changes to revision 2: 1 comment'
    )
    expect(planReviewSummary('{"approve":true}')).toBe('Approved the plan')
    expect(planReviewSummary('Add a web ticket')).toBeUndefined()
  })

  test('a long quote the source could not place is cut short in the answer', () => {
    const quote = 'word '.repeat(200)
    const answer = planReviewAnswer({ revision: 1, comments: [{ id: 'c3', body: 'Shorter.', quote }] })
    const [read] = readPlanReview(sentReview(answer), markdown).comments

    expect(read?.quote?.length).toBe(PlanReviewQuoteLimit)
    expect(read?.quote?.endsWith('…')).toBe(true)
  })

  test('a review of 25 placed comments on long quotes still fits one answer', () => {
    const comments = Array.from({ length: 25 }, (_, index) => ({
      id: `c${index}`.padEnd(8, '0'),
      body: 'x'.repeat(100),
      quote: 'q'.repeat(500),
      from: 1000,
      to: 1500
    }))

    expect(planReviewNotesAnswer({ revision: 1, comments }).length).toBeLessThan(PlanReviewAnswerLimit)
    expect(planReviewAnswer({ revision: 1, comments }).length).toBeLessThan(PlanReviewAnswerLimit)
  })
})

describe('planQuotePlace', () => {
  test('places a quote standing as written on the line the selection is on, so it reads back as that quote and line', () => {
    const technical = '# Plan\n\nStore it as a `plan_document` artifact.\n\nStore it as a `plan_document` artifact.'

    expect(planQuotePlace(technical, 'plan_document', 5)).toEqual({ from: 64, to: 77 })
    expect(planQuotePlace(technical, 'plan_document', 3)).toEqual({ from: 23, to: 36 })

    const answer = planReviewAnswer({
      revision: 1,
      comments: [{ id: 'c1', body: 'Rename it.', ...planQuotePlace(technical, 'plan_document', 5) }]
    })

    expect(readPlanReview(sentReview(answer), technical).comments).toEqual([
      { id: 'c1', body: 'Rename it.', from: 64, to: 77, quote: 'plan_document', line: 5 }
    ])
  })

  test('places a selection across the lines of one paragraph from the line it starts on', () => {
    expect(planQuotePlace('# Plan\n\nAdmins sign\nin with SSO.', 'sign\nin', 3)).toEqual({ from: 15, to: 22 })
  })

  test('places nothing the Markdown does not hold as written on that line, which then goes as its quote and line', () => {
    expect(planQuotePlace(markdown, 'sign in with', 3)).toBeUndefined()
    expect(planQuotePlace(markdown, 'Admins', 7)).toBeUndefined()
    expect(planQuotePlace(markdown, 'Admins', 1)).toBeUndefined()
    expect(planQuotePlace(markdown, 'Admins', 99)).toBeUndefined()
  })
})
