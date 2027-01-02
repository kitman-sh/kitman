import type { Question } from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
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

type StepTools = Pick<RunnerService['Service'], 'askFromStep' | 'requestNetworkHostFromStep' | 'stepQuestion'>

const send = (path: string, init: { readonly method: string; readonly body?: string }, tool: StepTools) =>
  Effect.gen(function* () {
    const context = Context.empty().pipe(
      Context.add(
        RunnerService,
        // SAFETY: test double; only the StepAttempt tools this route needs are provided.
        RunnerService.of({
          stepBrief: notUsed,
          submitStepOutput: notUsed,
          recordStepSessionUpdate: notUsed,
          askFromStep: notUsed,
          requestNetworkHostFromStep: notUsed,
          stepQuestion: notUsed,
          askerReply: notUsed,
          stepRunFiles: notUsed,
          stepFailedChecks: notUsed,
          stepCheckOutput: notUsed,
          stepRunFile: notUsed,
          stepVisionRecord: notUsed,
          ...tool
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
        new Request(`http://localhost/v1/step-attempts/attempt-1/${path}`, {
          ...init,
          headers: { 'content-type': 'application/json', [StepCredentialHeader]: 'credential' }
        })
      )
    )

    return { status: response.status, body: yield* Effect.promise(() => response.text()) }
  })

const post = (path: string, body: Parameters<typeof encodeJsonStringSync>[0], tool: StepTools) =>
  send(path, { method: 'POST', body: encodeJsonStringSync(body) }, tool)

const ask = (
  body: Parameters<typeof encodeJsonStringSync>[0],
  answer: Effect.Effect<Question, ApplicationError> = Effect.succeed(asked)
) =>
  Effect.gen(function* () {
    const received: StepQuestion[] = []

    const response = yield* post('questions', body, {
      askFromStep: (_attempt, _credential, question) => {
        received.push(question)

        return answer
      }
    })

    return { ...response, received }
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

  it.effect('gives the agent the answer to its Question when the option picked says "bearer" and another word', () =>
    Effect.gen(function* () {
      const picked = 'Swap a bearer reference for both'
      const options = [picked, 'Keep them apart']

      const question = {
        prompt: 'How should the Step authenticate?',
        options,
        recommended: picked,
        recommendationReason: 'One reference is simpler.'
      }

      const open: Question = { ...asked, ...question }

      const answered: Question = {
        ...open,
        status: 'answered',
        answer: { value: picked, answeredAt: '2026-12-01T00:01:00.000Z', idempotencyKey: 'answer-1' }
      }

      expect((yield* ask(question, Effect.succeed(open))).status).toBe(200)

      const { status, body } = yield* send(
        `questions/${open.id}`,
        { method: 'GET' },
        { stepQuestion: () => Effect.succeed(answered) }
      )

      expect({ status, body: decodeJsonStringSync(body) }).toEqual({ status: 200, body: answered })
    })
  )

  it.effect('does not refuse an already-stored answer or default when the agent reads its Question', () =>
    Effect.gen(function* () {
      const legacy = 'https://example.com/callback?token=legacy123'

      const answered: Question = {
        ...asked,
        status: 'answered',
        default: legacy,
        answer: { value: legacy, answeredAt: '2026-12-01T00:01:00.000Z', idempotencyKey: 'answer-legacy' }
      }

      const { status, body } = yield* send(
        `questions/${asked.id}`,
        { method: 'GET' },
        { stepQuestion: () => Effect.succeed(answered) }
      )

      expect({ status, body: decodeJsonStringSync(body) }).toEqual({ status: 200, body: answered })
    })
  )
})

describe('StepAttempt network hosts route', () => {
  const requestHost = (body: Parameters<typeof encodeJsonStringSync>[0]) =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const response = yield* post('network-hosts', body, {
        requestNetworkHostFromStep: (...request) => {
          received.push(request)

          return Effect.succeed({ result: 'blocked', level: 'team' })
        }
      })

      return { ...response, received }
    })

  it.effect('passes the host and the reason to the service, and answers what it says', () =>
    Effect.gen(function* () {
      const request = { host: 'docs.example.com', reason: 'It holds the API reference.' }
      const { status, received, body } = yield* requestHost(request)

      expect(status).toBe(200)
      expect(received).toEqual([['attempt-1', 'credential', request]])
      expect(decodeJsonStringSync(body)).toEqual({ result: 'blocked', level: 'team' })
    })
  )

  it.effect.each([
    { host: 'https://docs.example.com/api', reason: 'Docs.' },
    { host: 'docs.example.com', reason: ' ' }
  ])('refuses %j', request =>
    Effect.gen(function* () {
      const { status, received, body } = yield* requestHost(request)

      expect(status).toBe(400)
      expect(body).toContain('A network host is localhost, a name with a dot')
      expect(received).toEqual([])
    })
  )
})
