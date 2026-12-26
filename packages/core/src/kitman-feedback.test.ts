import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import {
  canonicalFailure,
  cataloguedPayload,
  FeedbackRefused,
  refuseCredentials,
  SentFeedback,
  type FeedbackPayload
} from './kitman-feedback'

describe('canonicalFailure', () => {
  const failure = (runId: string, errorClass: 'StepFailed' | 'unknown') =>
    ({ runId, stepKind: 'ask', harnessKind: 'none', errorClass }) as const

  const bug = (failures: readonly ReturnType<typeof failure>[]) =>
    ({
      kind: 'bug',
      evidence: { kitmanVersion: '0.12.3', failures },
      kitmanVersion: '0.12.3',
      hosting: 'cloud'
    }) as const

  it("is the evidence's earliest failure, without its Run or the Kitman version", () => {
    expect(canonicalFailure(bug([failure('a', 'StepFailed'), failure('b', 'unknown')]))).toEqual({
      errorClass: 'StepFailed',
      stepKind: 'ask',
      harnessKind: 'none'
    })
  })

  it('is none for an unknown earliest failure, a bug with no Run, and an idea', () => {
    expect(canonicalFailure(bug([failure('a', 'unknown'), failure('b', 'StepFailed')]))).toBeUndefined()
    expect(canonicalFailure({ kind: 'bug', text: 'Hangs', kitmanVersion: '0.12.3', hosting: 'cloud' })).toBeUndefined()
    expect(canonicalFailure({ ...bug([failure('a', 'StepFailed')]), kind: 'idea', text: 'Pin a Loop' })).toBeUndefined()
  })
})

const refusal = (text: string) =>
  Effect.runSync(Effect.flip(refuseCredentials(text)).pipe(Effect.orElseSucceed(() => undefined)))

describe('cataloguedPayload', () => {
  const runId = '01a251db-1bcf-7230-b510-66a226bb6b98'

  const stored = (errorClass: string) =>
    // SAFETY: a payload as filed before the catalog retired an error class it names.
    ({
      kind: 'bug',
      evidence: {
        kitmanVersion: '0.12.3',
        failures: [
          { runId, stepKind: 'verify', harnessKind: 'none', errorClass },
          { runId, stepKind: 'ask', harnessKind: 'none', errorClass: 'StepFailed' }
        ]
      },
      kitmanVersion: '0.12.3',
      hosting: 'cloud'
    }) as FeedbackPayload

  const sent = (payload: FeedbackPayload) =>
    Schema.is(SentFeedback)({
      id: 'f',
      kind: 'bug',
      payload,
      status: 'received',
      createdAt: '2026-12-12T00:00:00.000Z'
    })

  it('reads an error class the catalog retired as unknown, so its sender can still read it back', () => {
    const retired = stored('StandingConstraintNotFound')

    expect(sent(retired)).toBe(false)
    expect(sent(cataloguedPayload(retired))).toBe(true)
    expect(cataloguedPayload(retired).evidence?.failures.map(failure => failure.errorClass)).toEqual([
      'unknown',
      'StepFailed'
    ])
  })

  it('keeps a payload whose error classes the catalog names, and one with no evidence', () => {
    const idea = { kind: 'idea', text: 'Pin a Loop', kitmanVersion: '0.12.3', hosting: 'cloud' } as const

    expect(cataloguedPayload(stored('StepFailed'))).toEqual(stored('StepFailed'))
    expect(cataloguedPayload(idea)).toBe(idea)
  })
})

describe('refuseCredentials', () => {
  it('refuses a credential-shaped string naming its line, never the value', () => {
    const value = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
    const refused = refusal(`Runs fail on sync.\nI set the token to ${value} and it broke.`)

    expect(refused).toBeInstanceOf(FeedbackRefused)
    expect(refused?.message).toBe('Line 2 holds what looks like a credential; remove it before sending')
    expect(refused?.message).not.toContain(value)
  })

  it('names every line that holds one', () => {
    expect(refusal('Bearer abc.def123\nok\npassword=hunter22x')?.message).toBe(
      'Lines 1 and 3 hold what looks like a credential; remove it before sending'
    )
  })

  it('refuses a link carrying userinfo, never its value', () => {
    const refused = refusal('Clone fails:\nhttps://deploy:Zq81xW93rT@gitlab.example/acme/repo.git')

    expect(refused?.message).toBe('Line 2 holds what looks like a credential; remove it before sending')
    expect(refused?.message).not.toContain('Zq81xW93rT')
  })

  it("passes a text quoting a Task title, a Workspace Secret's name and a link", () => {
    const text = 'KIT-12 "Sync fails on the GITLAB_TOKEN Secret" — see https://kitman.example/tasks/KIT-12?tab=activity'

    expect(Effect.runSync(Effect.exit(refuseCredentials(text)))._tag).toBe('Success')
  })
})
