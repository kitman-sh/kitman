import { expect, it } from 'vitest'
import { decisionFromRow } from './decision-questions'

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
