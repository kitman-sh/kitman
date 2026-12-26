import { describe, expect, it } from '@effect/vitest'
import * as Result from 'effect/Result'
import type * as Schema from 'effect/Schema'
import type { AgentBugPayload, PersonFeedbackPayload } from './kitman-feedback'
import { feedbackIntakeOf, validateFeedbackIntake } from './kitman-feedback-intake'

const ids = { submissionId: 'submission-0000000001', senderKey: 'sender-key-000000000001' }

const failure = {
  runId: '01a24bdb-0dcb-7686-9a3a-1326da9e0995',
  stepKind: 'agent',
  harnessKind: 'codex',
  errorClass: 'CheckFailed'
} as const

const evidence = { kitmanVersion: '0.12.3', failures: [failure] }

const personPayload: PersonFeedbackPayload = {
  kind: 'idea',
  text: 'Let me pin a Loop',
  kitmanVersion: '0.12.3',
  hosting: 'self_hosted'
}

const agentPayload: AgentBugPayload = { kind: 'bug', evidence, kitmanVersion: '0.12.3', hosting: 'self_hosted' }

const person = { ...ids, ...personPayload }

const agent = { ...ids, evidence, kitmanVersion: '0.12.3', hosting: 'self_hosted' }

const refusal = (body: Schema.Json) => {
  const result = validateFeedbackIntake(body)

  return Result.isFailure(result) ? result.failure.message : undefined
}

describe('validateFeedbackIntake', () => {
  it('accepts a PersonFeedback and an AgentBug, an agent bug as kind bug with no text', () => {
    expect(validateFeedbackIntake(person)).toEqual(
      Result.succeed({
        ...ids,
        sender: 'person',
        payload: { kind: 'idea', text: 'Let me pin a Loop', kitmanVersion: '0.12.3', hosting: 'self_hosted' }
      })
    )
    expect(validateFeedbackIntake(agent)).toEqual(
      Result.succeed({
        ...ids,
        sender: 'agent',
        payload: { kind: 'bug', evidence, kitmanVersion: '0.12.3', hosting: 'self_hosted' }
      })
    )
  })

  it("accepts a person's bug with no text, kept as kind bug, as the person's", () => {
    expect(validateFeedbackIntake({ ...agent, kind: 'bug' })).toEqual(
      Result.succeed({
        ...ids,
        sender: 'person',
        payload: { kind: 'bug', evidence, kitmanVersion: '0.12.3', hosting: 'self_hosted' }
      })
    )
    expect(refusal({ ...agent, kind: 'idea' })).toBe('Field text is missing or invalid')
  })

  it('names a field neither shape has, at any level, and text on an AgentBug', () => {
    expect(refusal({ ...person, workspaceId: 'ws' })).toBe('Field workspaceId is not part of a Kitman Feedback intake')
    expect(refusal({ ...agent, text: 'x' })).toBe(
      "Field text is not allowed: an agent's bug carries evidence only, never text"
    )
    expect(refusal({ ...agent, evidence: { ...evidence, failures: [{ ...failure, prompt: 'p' }] } })).toBe(
      'Field evidence.failures[0].prompt is not part of a Kitman Feedback intake'
    )
    expect(refusal({ ...person, senderKey: 'short' })).toBe('Field senderKey is missing or invalid')
    expect(refusal([])).toBe('A Kitman Feedback intake is a JSON object')
  })

  it('refuses evidence from more than 20 failed Runs', () => {
    expect(refusal({ ...agent, evidence: { ...evidence, failures: Array.from({ length: 20 }, () => failure) } })).toBe(
      undefined
    )
    expect(refusal({ ...agent, evidence: { ...evidence, failures: Array.from({ length: 21 }, () => failure) } })).toBe(
      'Field evidence.failures is missing or invalid'
    )
  })

  it('reads an error class outside the catalog as unknown', () => {
    const result = validateFeedbackIntake({
      ...agent,
      evidence: { ...evidence, failures: [{ ...failure, errorClass: 'NotKitmans' }] }
    })

    expect(Result.isSuccess(result) && result.success.payload).toMatchObject({
      evidence: { failures: [{ errorClass: 'unknown' }] }
    })
  })

  it('refuses a credential-shaped string in text, naming the field and never the value', () => {
    const value = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
    const message = refusal({ ...person, text: `It broke.\ntoken ${value}` })

    expect(message).toBe('Field text holds what looks like a credential on line 2; remove it before sending')
    expect(message).not.toContain(value)
  })
})

describe('feedbackIntakeOf', () => {
  it("sends a person's payload as it is and an agent's bug without its kind", () => {
    expect(feedbackIntakeOf(ids, personPayload, 'person')).toEqual(person)
    expect(feedbackIntakeOf(ids, agentPayload, 'agent')).toEqual(agent)
  })

  it("keeps the kind of a person's bug with no text, so the intake reads it as the person's", () => {
    const sent = feedbackIntakeOf(ids, agentPayload, 'person')

    expect(sent).toEqual({ ...agent, kind: 'bug' })
    expect(validateFeedbackIntake(sent)).toMatchObject({ success: { sender: 'person' } })
  })
})
