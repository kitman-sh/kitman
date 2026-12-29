import { expect, it } from 'vitest'
import { acceptsDrafts, decisionFromRow } from './decision-questions'

it('masks secret fields in a stored structured recommendation without hiding the other values', () => {
  const decision = decisionFromRow({
    contract: 'decision',
    decisionRecommendationJson: { value: { password: 'private', count: 2 }, why: 'Use two.' },
    decisionOptionsJson: null,
    decisionBlocksJson: null,
    decisionKind: null,
    autoOption: null,
    unattendedAutoOption: null,
    unansweredJson: null,
    holdsTaskIds: null,
    draftedOptionsJson: null,
    draftsJson: null,
    replyAgent: null
  })

  expect(decision?.recommendation).toEqual({ value: { password: '[REDACTED:secret]', count: 2 }, why: 'Use two.' })
})

it("lets an agent's Question take a drafted option, and not the one Kitman asks about a Step's refused push", () => {
  const asked = { stepAttemptId: 'attempt-1', refusedPush: null, draftsJson: null }

  expect(acceptsDrafts(asked)).toBe(true)
  expect(acceptsDrafts({ ...asked, refusedPush: 'working' })).toBe(false)
  expect(acceptsDrafts({ ...asked, refusedPush: 'finished' })).toBe(false)
})
