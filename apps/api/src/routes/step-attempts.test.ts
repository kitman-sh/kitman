import type { Question } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { AgentBindings } from '../auth/agent-actor'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { ApplicationError, type StepQuestion } from '@kitman/application'
import { RunnerService } from '../services/runner.service'
import { StepCredentialHeader } from './step-attempts'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const notUsed = () => Effect.fail(new TestFailure({ message: 'not used' }))

const asked: Question = {
  id: 'question-1',
  workspaceId: 'ws_1',
  runId: 'run-1',
  stepKey: 'next:1',
  waitId: 'wait-1',
  prompt: 'Split?',
  options: ['Split', 'Build it whole'],
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
}

const ask = (
  body: Parameters<typeof encodeJsonStringSync>[0],
  answer: Effect.Effect<Question, ApplicationError> = Effect.succeed(asked)
) =>
  Effect.gen(function* () {
    const received: StepQuestion[] = []

    const context = Context.empty().pipe(
      Context.add(
        RunnerService,
        // SAFETY: test double; only the StepAttempt tools this route needs are provided.
        RunnerService.of({
          stepBrief: notUsed,
          submitStepOutput: notUsed,
          recordStepSessionUpdate: notUsed,
          askFromStep: (_attempt: string, _credential: string, question: StepQuestion) => {
            received.push(question)

            return answer
          },
          stepQuestion: notUsed,
          askerReply: notUsed,
          stepRunFiles: notUsed,
          stepFailedChecks: notUsed,
          stepCheckOutput: notUsed,
          stepRunFile: notUsed,
          stepVisionRecord: notUsed
        } as never)
      ),
      Context.add(
        AgentBindings,
        AgentBindings.of({ holdsRunner: () => Effect.succeed(true), find: () => Effect.undefined })
      )
    )

    const app = yield* createApp({
      context,
      config: testConfig,
      // SAFETY: test double; the StepAttempt routes authorize by their credential, not a session.
      auth: {
        handler: () => new Response('auth'),
        api: { getSession: () => Promise.resolve(null), getAgentSession: () => Promise.resolve(null) }
      } as never
    })

    const response = yield* Effect.promise(() =>
      app.handle(
        new Request('http://localhost/v1/step-attempts/attempt-1/questions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', [StepCredentialHeader]: 'credential' },
          body: encodeJsonStringSync(body)
        })
      )
    )

    return { status: response.status, received, body: yield* Effect.promise(() => response.text()) }
  })

const split = [{ title: ' Show the split ', promise: 'A person sees it.', criteria: ['The web form shows the split.'] }]

describe('StepAttempt questions route', () => {
  it.effect('passes humanOnly to the service as the agent gave it', () =>
    Effect.gen(function* () {
      const { status, received } = yield* ask({
        prompt: 'Approve?',
        recommended: 'Yes',
        recommendationReason: 'It is proved.',
        humanOnly: true
      })

      expect(status).toBe(200)
      expect(received[0]?.humanOnly).toBe(true)
    })
  )

  it.effect('passes freeText beside options to the service as the agent gave it', () =>
    Effect.gen(function* () {
      const { status, received } = yield* ask({
        prompt: 'Which first?',
        options: ['Deploys', 'Checks'],
        freeText: true,
        recommended: 'Deploys',
        recommendationReason: 'They hold back releases.'
      })

      expect(status).toBe(200)
      expect(received[0]).toMatchObject({ options: ['Deploys', 'Checks'], freeText: true })
    })
  )

  it.effect('passes a split to the service as the agent gave it', () =>
    Effect.gen(function* () {
      const { status, received } = yield* ask({
        prompt: 'Split?',
        options: ['Split', 'Build it whole'],
        recommended: 'Split',
        recommendationReason: 'Two promises.',
        split
      })

      expect(status).toBe(200)
      expect(received[0]?.split).toEqual(split)
    })
  )

  it.effect('leaves a title past 240 characters for Kitman to refuse with its length', () =>
    Effect.gen(function* () {
      const long = [{ ...split[0], title: 'x'.repeat(241) }]
      const { status, received } = yield* ask({ prompt: 'Split?', split: long })

      expect(status).toBe(200)
      expect(received[0]?.split).toEqual(long)
    })
  )

  it.effect("passes on a criterion and a padded title as long as the Task's own", () =>
    Effect.gen(function* () {
      const long = [{ title: `${' '.repeat(4_500)}Title`, promise: 'A person sees it.', criteria: ['c'.repeat(4_001)] }]
      const { status, received } = yield* ask({ prompt: 'Split?', split: long })

      expect(status).toBe(200)
      expect(received[0]?.split).toEqual(long)
    })
  )

  it.effect("answers Kitman's refusal of a split as the agent's mistake, with what to correct", () =>
    Effect.gen(function* () {
      const refusal = "Question not asked. Entry 1 of `split`, criterion 1: not one of the Task's acceptance criteria."

      const { status, body } = yield* ask(
        { prompt: 'Split?', split },
        Effect.fail(new ApplicationError('question_split_invalid', refusal))
      )

      expect(status).toBe(400)
      expect(body).toContain('not one of the Task')
    })
  )

  const decision = {
    question: 'Which layout ships?',
    options: [
      { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
      { id: 'old', label: 'Old layout', consequence: 'Nothing changes.' }
    ],
    recommendation: { option: 'new', why: 'It takes fewer taps.' },
    body: [{ kind: 'image', runFileId: 'file-1', caption: 'The new layout' }]
  }

  it.effect('passes an ask in the decision schema to the service whole', () =>
    Effect.gen(function* () {
      const { status, received } = yield* ask(decision)

      expect(status).toBe(200)
      expect(received).toEqual([decision])
    })
  )

  it.effect("answers a decision's broken rule as the agent's mistake, naming the rule", () =>
    Effect.gen(function* () {
      const { status, body } = yield* ask(
        decision,
        Effect.fail(new ApplicationError('decision_run_file_outside_run', 'Run File file-1 is not one of the Run'))
      )

      expect(status).toBe(400)
      expect(body).toContain('decision_run_file_outside_run')
      expect(body).toContain('Run File file-1 is not one of the Run')
    })
  )

  it.effect('refuses an entry without its criteria', () =>
    Effect.gen(function* () {
      const { status, received } = yield* ask({ prompt: 'Split?', split: [{ title: 'A', promise: 'B.' }] })

      expect(status).toBe(400)
      expect(received).toEqual([])
    })
  )
})
