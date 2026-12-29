import { describe, expect, test } from 'vitest'
import { pmInterruptionOf } from './pm-interruption'

const responderPolicy = { eligibleMemberIds: ['lead', 'owner'], allowWorkspaceAdmins: true }

const answer = {
  value: 'Narrow',
  answeredByUserId: 'admin',
  answeredAt: '2026-12-10T10:00:00.000Z',
  idempotencyKey: 'answer-1'
}

const handedOn = { kind: 'mission_scope', recommendation: 'Narrow', reason: 'Two weeks saved.' } as const

describe('pmInterruptionOf', () => {
  test('has the addressee rate a Question the PM addressed, whoever answered it', () => {
    expect(pmInterruptionOf({ responderPolicy, answer, pm: { ...handedOn, mine: false } })).toEqual({
      raterId: 'lead',
      mine: false
    })
  })

  test("has the person who answered rate a Question the PM's agent asked from its Step", () => {
    expect(pmInterruptionOf({ responderPolicy, answer, askedByPm: { runId: 'run-pm' } })).toEqual({ raterId: 'admin' })
    expect(pmInterruptionOf({ responderPolicy, askedByPm: { runId: 'run-pm' } })).toEqual({})
  })

  test('is undefined for a Question no PM asked or handed on', () => {
    expect(pmInterruptionOf({ responderPolicy, answer })).toBeUndefined()
  })
})
