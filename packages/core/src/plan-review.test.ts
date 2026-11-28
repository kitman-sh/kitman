import { describe, expect, test } from 'vitest'
import {
  isPlanApproval,
  PlanApproval,
  UnattendedPlanApproval,
  PlanReviewAnswerLimit,
  planQuotePlace,
  planReviewAnswer,
  PlanReviewQuoteLimit,
  planReviewSummary,
  readPlanReview
} from './plan-review'

const markdown = '# Single sign-on\n\nAdmins **sign in** with SSO.\n\n- [ ] Admins sign out\n\n### api: Build api'

const placed = { id: 'c1', quote: 'Admins', body: 'Members too.', start: 14, end: 20, from: 18, to: 24, line: 3 }

describe('plan review answers', () => {
  test('a review read back from its answer takes each quote and line from the revision it answers', () => {
    const answer = planReviewAnswer({ revision: 2, comments: [placed] })

    expect(answer).not.toContain('Admins')
    expect(readPlanReview(answer, 2, markdown)).toEqual({
      revision: 2,
      comments: [{ id: 'c1', body: 'Members too.', from: 18, to: 24, quote: 'Admins', line: 3 }]
    })
  })

  test('a comment the source could not place keeps its short quote and line', () => {
    const comment = { id: 'c2', quote: 'Admins sign in', body: 'Members too.', line: 3, start: 14, end: 28 }

    expect(readPlanReview(planReviewAnswer({ revision: 1, comments: [comment] }), 1, markdown)).toEqual({
      revision: 1,
      comments: [{ id: 'c2', quote: 'Admins sign in', body: 'Members too.', line: 3 }]
    })
  })

  test('an answer in plain words is one comment on the whole revision it answers', () => {
    expect(readPlanReview('Split the web ticket in two', 3, markdown)).toEqual({
      revision: 3,
      comments: [{ id: 'words', body: 'Split the web ticket in two' }]
    })
  })

  test('a review of another revision, or one with no comments, reads as words', () => {
    const stale = planReviewAnswer({ revision: 1, comments: [placed] })
    const empty = planReviewAnswer({ revision: 2, comments: [] })

    expect(readPlanReview(stale, 2, markdown).comments).toEqual([{ id: 'words', body: stale }])
    expect(readPlanReview(empty, 2, markdown).comments).toEqual([{ id: 'words', body: empty }])
  })

  test('a review reads as a count of its comments where a Run shows the answer, and other answers as themselves', () => {
    expect(planReviewSummary(planReviewAnswer({ revision: 2, comments: [placed] }))).toBe(
      'Requested changes to revision 2: 1 comment'
    )
    expect(planReviewSummary('Add a web ticket')).toBeUndefined()
  })

  test('only the approval answer approves, whatever its case or spacing', () => {
    expect(isPlanApproval(PlanApproval)).toBe(true)
    expect(isPlanApproval('  approve plan ')).toBe(true)
    expect(isPlanApproval(UnattendedPlanApproval)).toBe(true)
    expect(isPlanApproval('Approve plan, but rename it')).toBe(false)
  })

  test('a long quote the source could not place is cut short in the answer', () => {
    const quote = 'word '.repeat(200)
    const answer = planReviewAnswer({ revision: 1, comments: [{ id: 'c3', body: 'Shorter.', quote }] })
    const [read] = readPlanReview(answer, 1, markdown).comments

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

    expect(readPlanReview(answer, 1, technical).comments).toEqual([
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
