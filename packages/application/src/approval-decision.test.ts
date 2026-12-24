import { defaultDecisionLimits, readDecision } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { expect, test } from 'vitest'
import { approvalDecision, approvalReview, type HeadCheck } from './approval-decision'

const checks = (...statuses: readonly HeadCheck['status'][]): readonly HeadCheck[] =>
  statuses.map((status, index) => ({ name: `check-${index}`, status, reportedBy: 'Kitman' }))

const decisionOf = (known: readonly HeadCheck[], limits: { blocksPerBody?: number; tableRows?: number } = {}) =>
  approvalDecision(
    { changeRequestId: 'cr-1', reference: '!42', head: 'abcdef1234', checks: known },
    { ...defaultDecisionLimits, ...limits }
  )

test('a ChangeRequest approval keeps every rule of the decision schema', () => {
  const read = readDecision(decisionOf(checks('passed', 'failed')), {
    limits: defaultDecisionLimits,
    now: toDate(0),
    humanOnly: true
  })

  expect(read).toHaveProperty('decision')
})

test('recommends changes only while a check the change broke fails', () => {
  const recommended = (known: readonly HeadCheck[]) => decisionOf(known).recommendation

  expect(recommended(checks('passed', 'failed_before'))).toMatchObject({ option: 'approve' })
  expect(recommended([])).toMatchObject({ option: 'approve', why: expect.stringContaining('no check has passed') })
  expect(recommended(checks('failed', 'failed', 'failed', 'failed', 'failed', 'failed', 'failed'))).toEqual({
    option: 'request_changes',
    why: 'These checks fail at this head: check-0, check-1, check-2, check-3, check-4 and 2 more.'
  })
})

test('says when no check reported at the head', () => {
  expect(decisionOf([]).blocks?.[1]).toMatchObject({ rows: [['No check reported at this head', '', '']] })
})

test("keeps within the Workspace's limits, failed checks first and the diff before the table", () => {
  expect(decisionOf(checks('passed', 'passed', 'passed', 'failed'), { tableRows: 2 }).blocks?.[1]).toMatchObject({
    rows: [
      ['check-3', 'Failed', 'Kitman'],
      ['3 more', '', '']
    ]
  })
  expect(decisionOf(checks('passed'), { blocksPerBody: 1 }).blocks).toEqual([{ kind: 'diff', changeRequestId: 'cr-1' }])
})

test('reads the review an answer makes by its option id, never by its label', () => {
  expect(approvalReview('approve')).toEqual({ outcome: 'approved' })
  expect(approvalReview('request_changes')).toEqual({ outcome: 'changes_requested' })
  expect(approvalReview('{"option":"request_changes","summary":" Rename it. "}')).toEqual({
    outcome: 'changes_requested',
    summary: 'Rename it.'
  })

  for (const none of ['Approve', 'Request changes', '{"option":"approve","summary":"ok"}', ''])
    expect(approvalReview(none)).toBeUndefined()
})
