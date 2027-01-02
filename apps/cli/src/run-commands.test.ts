import { describe, expect, it } from '@effect/vitest'
import { makeCompression } from '@kitman/core/compression'
import { digestSha256 } from '@kitman/core/crypto'
import { decodeJsonStringSync } from '@kitman/core/json'
import { Answer } from '@kitman/core/question-answer'
import { macosIsolationNotice } from '@kitman/core/project-platform'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Stdio from 'effect/Stdio'
import * as Stream from 'effect/Stream'
import * as Terminal from 'effect/Terminal'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { CliError } from './errors'
import { Git } from './repo-binding-setup'
import {
  chdirScoped,
  cliTest,
  exists,
  failureMessage,
  fakeFetch,
  join,
  jsonBody,
  logged,
  readText,
  withFetch
} from './test-support'

const apiUrl = 'https://api.kitman.test'

const boundRepo = new Map([
  ['remote get-url origin', 'git@gitlab.com:acme/platform.git'],
  ['branch --show-current', 'eng-142-login']
])

const gitWith = (output: ReadonlyMap<string, string>) => (args: readonly string[]) => {
  const stdout = output.get(args.join(' '))

  return stdout === undefined ? Effect.fail(new CliError({ message: 'not a git repository' })) : Effect.succeed(stdout)
}

const run = {
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loopId: 'loop-1',
  resourceVersion: 1,
  status: 'running',
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-10-09T00:00:00.000Z' },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: '2026-10-09T00:00:00.000Z',
  updatedAt: '2026-10-09T00:00:00.000Z'
}

const { teamId: _, ...teamlessRun } = run

const question = {
  id: 'question-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'mood',
  waitId: 'question-1',
  prompt: 'How are you?',
  options: ['good', 'tired'],
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: '2026-10-09T00:00:00.000Z',
  updatedAt: '2026-10-09T00:00:00.000Z'
}

type Recorded = { readonly method: string; readonly url: string; readonly body?: unknown }

/** A fake Kitman API answering from `routes`, keyed by method and path; it records every request. */
const fakeApi = (routes: Record<string, () => Response>) => {
  const requests: Recorded[] = []

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const path = new URL(url).pathname
    const body = jsonBody(init)
    requests.push({ method, url, ...(body === undefined ? undefined : { body }) })

    return routes[`${method} ${path}`]?.() ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const noIntent = () => Response.json({ runId: 'run-1', versions: [] })

const noDrift = () => Response.json({ runId: 'run-1', reports: [], boundaries: [], judgements: [] })

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch, git = boundRepo) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch), Effect.provideService(Git, gitWith(git)))

describe('kitman run', () => {
  it.live('starts a Run from words in a bound repository', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'POST /v1/runs/start': () =>
            Response.json({
              run: { ...run, taskId: 'task-1' },
              task: { id: 'task-1', taskKey: 'KIT-7' },
              inferred: { branch: 'eng-142-login', trackerKeys: ['ENG-142'] }
            })
        })

        yield* kitman(['run', 'start', 'hello', 'x'], api.fetch)

        expect(api.requests).toEqual([
          {
            method: 'POST',
            url: `${apiUrl}/v1/runs/start`,
            body: {
              workspaceId: 'workspace-1',
              loop: 'hello',
              words: 'x',
              context: {
                remoteUrl: 'git@gitlab.com:acme/platform.git',
                branch: 'eng-142-login'
              }
            }
          }
        ])
        expect(yield* logged).toContain('Started Run run-1 of hello')
        expect(yield* logged).toContain('Task KIT-7')
      })
    )
  )

  it.live('starts a Run in the Workspace with --no-team, though a Team is active or the checkout names one', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })

        const api = fakeApi({
          'POST /v1/runs/start': () => Response.json({ run: teamlessRun, inferred: {} })
        })

        yield* kitman(['run', 'start', 'deploy', '--no-team'], api.fetch)
        yield* kitman(['run', 'start', 'deploy'], api.fetch, new Map())

        expect(api.requests.map(request => request.body)).toMatchObject([
          { loop: 'deploy', context: { branch: 'eng-142-login' } },
          { loop: 'deploy', context: { teamId: 'team-1' } }
        ])
        expect(api.requests[0]?.body).not.toHaveProperty('context.remoteUrl')
        expect(
          yield* failureMessage(kitman(['run', 'start', 'deploy', '--no-team', '--team', 'team-1'], api.fetch))
        ).toBe('run start takes --team or --no-team, not both')
      })
    )
  )

  it.live('takes the Input as one JSON object, or as a <field>=<value> per --input', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'POST /v1/runs/start': () => Response.json({ run, inferred: { trackerKeys: [] } })
        })

        yield* kitman(['run', 'start', 'backport', '!123', '--input', 'branch=release/1.x'], api.fetch)
        yield* kitman(['run', 'start', 'build', 'x', '--input', 'maxRounds=5', '--input', 'branch=main'], api.fetch)
        yield* kitman(['run', 'start', 'build', 'x', '--input', '{"maxRounds":5}'], api.fetch)

        expect(api.requests.map(request => request.body)).toEqual([
          expect.objectContaining({ loop: 'backport', words: '!123', input: { branch: 'release/1.x' } }),
          expect.objectContaining({ input: { maxRounds: 5, branch: 'main' } }),
          expect.objectContaining({ input: { maxRounds: 5 } })
        ])

        expect(yield* failureMessage(kitman(['run', 'start', 'build', 'x', '--input', 'branch'], api.fetch))).toContain(
          'is neither a JSON object nor <field>=<value>'
        )
      })
    )
  )

  it.live("says when a Run continues an earlier Run's ChangeRequest, and --fresh asks for a new one", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'POST /v1/runs/start': () =>
            Response.json({
              run: { ...run, taskId: 'task-1', continuesRunId: 'run-0' },
              task: { id: 'task-1', taskKey: 'KIT-7' },
              inferred: { trackerKeys: [] }
            })
        })

        yield* kitman(['run', 'start', 'build', 'KIT-7'], api.fetch)
        yield* kitman(['run', 'start', 'build', 'KIT-7', '--fresh'], api.fetch)

        expect(api.requests.map(request => request.body)).toEqual([
          expect.not.objectContaining({ fresh: true }),
          expect.objectContaining({ fresh: true })
        ])
        expect(yield* logged).toContain('Continues the ChangeRequest Run run-0 opened; pass --fresh to start over')
      })
    )
  )

  it.live('starts a Run in the sandbox --sandbox names, and takes no other', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'POST /v1/runs/start': () => Response.json({ run, inferred: { trackerKeys: [] } })
        })

        yield* kitman(['run', 'start', 'build', 'x'], api.fetch)
        yield* kitman(['run', 'start', 'build', 'x', '--sandbox', 'vm'], api.fetch)
        yield* kitman(['run', 'start', 'build', 'x', '--sandbox', 'current'], api.fetch)

        expect(api.requests.map(request => request.body)).toEqual([
          expect.not.objectContaining({ sandbox: expect.anything() }),
          expect.objectContaining({ sandbox: 'vm' }),
          expect.objectContaining({ sandbox: 'current' })
        ])
        expect(yield* failureMessage(kitman(['run', 'start', 'build', 'x', '--sandbox', 'host'], api.fetch))).toContain(
          '--sandbox is vm or current'
        )
      })
    )
  )

  it.live('asks to override blockers only with the flag', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'POST /v1/runs/start': () =>
            Response.json({
              run: { ...run, taskId: 'task-1' },
              task: { id: 'task-1', taskKey: 'KIT-7' },
              inferred: { trackerKeys: [] }
            })
        })

        yield* kitman(['run', 'start', 'build', 'KIT-7'], api.fetch)
        yield* kitman(['run', 'start', 'build', 'KIT-7', '--override-blockers'], api.fetch)

        expect(api.requests.map(request => request.body)).toEqual([
          expect.not.objectContaining({ overrideBlockers: true }),
          expect.objectContaining({ overrideBlockers: true })
        ])
      })
    )
  )

  it.live('refuses an override where a Runner launched the CLI', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          yield* loggedIn

          const api = fakeApi({})

          const refused = yield* Effect.flip(
            kitman(['run', 'start', 'build', 'KIT-7', '--override-blockers'], api.fetch)
          )

          expect(refused.message).toBe('An agent in a Run cannot override blockers; a person can.')
          expect(api.requests).toEqual([])
        }),
      { KITMAN_STEP_CREDENTIAL: 'credential' }
    )
  )

  it.live('resumes a Run with a steer for the Step it retries', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({ 'POST /v1/runs/run-1/resume': () => Response.json({ ...run, status: 'running' }) })

        yield* kitman(['run', 'resume', 'run-1', '--steer', 'Use the v2 endpoint'], api.fetch)

        expect(api.requests).toEqual([
          {
            method: 'POST',
            url: `${apiUrl}/v1/runs/run-1/resume`,
            body: { steer: { text: 'Use the v2 endpoint', idempotencyKey: expect.any(String) } }
          }
        ])
      })
    )
  )

  it.live('starts a Run in no Team outside a repository, and shows it', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'POST /v1/runs/start': () => Response.json({ run: teamlessRun, inferred: { trackerKeys: [] } }),
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: teamlessRun,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'start', 'triage', 'sort', 'the', 'inbox'], api.fetch, new Map())
        yield* kitman(['run', 'show', 'run-1'], api.fetch, new Map())

        expect(api.requests[0]?.body).toMatchObject({ loop: 'triage', words: 'sort the inbox', context: {} })
        expect(yield* logged).toContain('Started Run run-1 of triage')
        expect(yield* logged).toContain('Run run-1: Running')
      })
    )
  )

  it.live("prints a Run's outline as a list, each node with its state", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: teamlessRun,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build' },
              graph: {
                columns: [],
                needs: [],
                outline: [
                  { kind: 'step', label: 'agentWork implement as implementer', state: 'running' },
                  {
                    kind: 'branch',
                    label: 'branch',
                    state: 'upcoming',
                    paths: [
                      {
                        label: 'review.blocking',
                        taken: false,
                        nodes: [{ kind: 'step', label: 'agentWork fix as implementer', state: 'upcoming' }]
                      }
                    ]
                  },
                  { kind: 'journaled', label: 'stray', state: 'succeeded', unlisted: true }
                ]
              },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch, new Map())

        expect(yield* logged).toContain(
          [
            'Outline:',
            '  - agentWork implement as implementer: running',
            '  - branch: upcoming',
            '    - review.blocking:',
            '      - agentWork fix as implementer: upcoming',
            '  - stray, not in the outline: succeeded'
          ].join('\n')
        )
      })
    )
  )

  it.live('names the layer each Input field came from', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: teamlessRun,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: {
                loopTitle: 'Release',
                inputSources: [
                  { field: 'taskId', layer: 'run' },
                  { field: 'prerelease', layer: 'mission', when: 'milestone-done' },
                  { field: 'rounds', layer: 'team' }
                ]
              },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch, new Map())

        expect(yield* logged).toContain(
          'Input: taskId from the Run; prerelease from its Mission, for milestone-done; rounds from its Team'
        )
      })
    )
  )

  it.live("says once that a macOS project's Run is isolated more weakly than in a VM", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: teamlessRun,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build', isolationNotice: macosIsolationNotice },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch, new Map())

        expect((yield* logged).split('weaker isolation than a VM')).toHaveLength(2)
      })
    )
  )

  it.live("says which layer a Run's base branch came from", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: teamlessRun,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build', baseBranch: { branch: 'release/next', layer: 'mission' } },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch, new Map())

        expect(yield* logged).toContain("Base branch: release/next, from the Mission's target branch")
      })
    )
  )

  it.live('names the missing repository and fails outside a bound repository', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'POST /v1/runs/start': () =>
            Response.json(
              { error: { code: 'launch_input_missing', message: 'Loop "hello" is missing input: repository' } },
              { status: 400 }
            )
        })

        const message = yield* failureMessage(kitman(['run', 'start', 'hello', 'x'], api.fetch, new Map()))

        expect(message).toContain('missing input: repository')
        expect(api.requests[0]?.body).toEqual({
          workspaceId: 'workspace-1',
          loop: 'hello',
          words: 'x',
          context: {}
        })
      })
    )
  )

  it.live('waits through timeouts until the Run needs attention, and says why in JSON', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        let polls = 0

        const api = fakeApi({
          'GET /v1/runs/run-1/wait': () =>
            Response.json(
              ++polls < 3
                ? { reason: 'timeout', run, questions: [] }
                : { reason: 'question', run, questions: [question] }
            )
        })

        yield* kitman(['run', 'wait', 'run-1', '--until', 'attention', '--json'], api.fetch)

        expect(api.requests.map(request => request.url)).toEqual(
          Array.from({ length: 3 }, () => `${apiUrl}/v1/runs/run-1/wait?until=attention`)
        )
        expect(decodeJsonStringSync(yield* logged)).toMatchObject({
          reason: 'question',
          questions: [{ stepKey: 'mood', prompt: 'How are you?' }]
        })
      })
    )
  )

  it.live('shows a long review finding in JSON, and still redacts a secret in one', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const detail = 'The check misses a case. '.repeat(100)

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [{ data: { findings: [{ detail }, { detail: `${detail} token=abc123` }] } }],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1', '--json'], api.fetch)

        expect(decodeJsonStringSync(yield* logged)).toMatchObject({
          findings: [{ data: { findings: [{ detail }, { detail: `${detail} [REDACTED:credential]` }] } }]
        })
      })
    )
  )

  it.live('shows everything a caller may read in JSON, and still redacts secrets', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const leaky = { ...question, id: 'question-2', stepKey: 'token', prompt: 'Is token=abc123 still valid?' }

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              steps: [{ key: 'draft', prompt: 'user: write the notes', url: 'https://example.com/notes' }],
              questions: [question, leaky],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1', '--json'], api.fetch)

        expect(decodeJsonStringSync(yield* logged)).toMatchObject({
          steps: [{ prompt: 'user: write the notes', url: 'https://example.com/notes' }],
          questions: [{ prompt: 'How are you?' }, { prompt: 'Is [REDACTED:credential] still valid?' }]
        })
      })
    )
  )

  it.live('on a terminal, asks each open Question with numbered options and takes Enter for the recommendation', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const recommended = {
          ...question,
          optionDescriptions: { tired: 'Stops for the day.' },
          recommended: 'good',
          recommendationReason: 'The work is going well.'
        }

        const second = { ...question, id: 'question-2', stepKey: 'lunch', prompt: 'Lunch?', options: ['now', 'later'] }

        const api = fakeApi({
          'GET /v1/runs/run-1/wait': () => Response.json({ reason: 'question', run, questions: [recommended, second] }),
          'POST /v1/runs/run-1/answer': () => Response.json({ ...question, status: 'answered' })
        })

        const replies = ['9', '', '2']
        const prompts: string[] = []

        const terminal = Terminal.make({
          columns: Effect.succeed(80),
          rows: Effect.succeed(24),
          size: Effect.die('not interactive'),
          readInput: Effect.die('not interactive'),
          readLine: Effect.sync(() => replies.shift() ?? ''),
          display: text => Effect.sync(() => void prompts.push(text))
        })

        yield* kitman(['run', 'wait', 'run-1'], api.fetch).pipe(
          Effect.provide(
            Stdio.layerTest({ stdinIsTerminal: Effect.succeed(true), stdoutIsTerminal: Effect.succeed(true) })
          ),
          Effect.provideService(Terminal.Terminal, terminal)
        )

        expect(prompts).toEqual(['Answer 1-2, Enter for good: ', 'Answer 1-2, Enter for good: ', 'Answer 1-2: '])
        expect(api.requests.filter(request => request.method === 'POST').map(request => request.body)).toMatchObject([
          { value: 'good', question: 'question-1' },
          { value: 'later', question: 'question-2' }
        ])
        expect(yield* logged).toBe(
          [
            'Run run-1: question',
            '(1 of 2)',
            'Question mood:',
            '  How are you?',
            '  1) good  (recommended)',
            '     Why: The work is going well.',
            '  2) tired',
            '     Stops for the day.',
            '  Pick 1-2, or press Enter.',
            'Answered mood: good',
            '(2 of 2)',
            'Question lunch:',
            '  Lunch?',
            '  1) now',
            '  2) later',
            'Answered lunch: later'
          ].join('\n')
        )
      })
    )
  )

  it.live('on a terminal, says a Question settled elsewhere was not answered, and asks the next', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const second = { ...question, id: 'question-2', stepKey: 'lunch', prompt: 'Lunch?', options: ['now', 'later'] }
        let posts = 0

        const api = fakeApi({
          'GET /v1/runs/run-1/wait': () => Response.json({ reason: 'question', run, questions: [question, second] }),
          'POST /v1/runs/run-1/answer': () =>
            ++posts === 1
              ? Response.json(
                  { error: { code: 'question_not_open', message: 'Question is already answered' } },
                  { status: 409 }
                )
              : Response.json({ ...second, status: 'answered' })
        })

        const replies = ['1', '2']

        const terminal = Terminal.make({
          columns: Effect.succeed(80),
          rows: Effect.succeed(24),
          size: Effect.die('not interactive'),
          readInput: Effect.die('not interactive'),
          readLine: Effect.sync(() => replies.shift() ?? ''),
          display: () => Effect.void
        })

        yield* kitman(['run', 'wait', 'run-1'], api.fetch).pipe(
          Effect.provide(
            Stdio.layerTest({ stdinIsTerminal: Effect.succeed(true), stdoutIsTerminal: Effect.succeed(true) })
          ),
          Effect.provideService(Terminal.Terminal, terminal)
        )

        const output = yield* logged

        expect(output).toContain('Not answered: mood was settled while it waited here. Question is already answered')
        expect(output).toContain('Answered lunch: later')
      })
    )
  )

  it.live('on a terminal, says what a structured Question accepts when it refuses a reply, and asks it again', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const review = {
          ...question,
          stepKey: 'review',
          prompt: 'Review it.',
          options: undefined,
          optionDescriptions: undefined,
          freeText: false,
          answerSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
          recommended: '{}'
        }

        let posts = 0

        const api = fakeApi({
          'GET /v1/runs/run-1/wait': () => Response.json({ reason: 'question', run, questions: [review] }),
          'POST /v1/runs/run-1/answer': () =>
            ++posts === 1
              ? Response.json(
                  {
                    error: { code: 'answer_not_accepted', message: 'The answer is not JSON. It accepts JSON like {}' }
                  },
                  { status: 400 }
                )
              : Response.json({ ...review, status: 'answered' })
        })

        const replies = ['lgtm', '']

        const terminal = Terminal.make({
          columns: Effect.succeed(80),
          rows: Effect.succeed(24),
          size: Effect.die('not interactive'),
          readInput: Effect.die('not interactive'),
          readLine: Effect.sync(() => replies.shift() ?? ''),
          display: () => Effect.void
        })

        yield* kitman(['run', 'wait', 'run-1'], api.fetch).pipe(
          Effect.provide(
            Stdio.layerTest({ stdinIsTerminal: Effect.succeed(true), stdoutIsTerminal: Effect.succeed(true) })
          ),
          Effect.provideService(Terminal.Terminal, terminal)
        )

        const output = yield* logged

        expect(api.requests.flatMap(request => (request.method === 'POST' ? [request.body] : []))).toMatchObject([
          { value: 'lgtm' },
          { value: '{}' }
        ])
        expect(output).toContain('  Answer in JSON: JSON like {}')
        expect(output).toContain('  The answer is not JSON. It accepts JSON like {}')
        expect(output).toContain('Answered review: {}')
      })
    )
  )

  it.live('answers the open Question, and a refused answer fails', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const answered = fakeApi({
          'POST /v1/runs/run-1/answer': () =>
            Response.json({
              ...question,
              status: 'answered',
              answer: {
                value: 'good',
                answeredByUserId: 'user-1',
                answeredAt: '2026-10-09T00:00:00.000Z',
                idempotencyKey: 'key'
              }
            })
        })

        yield* kitman(['run', 'answer', 'run-1', 'good', '--question', 'mood'], answered.fetch)

        expect(answered.requests[0]?.body).toMatchObject({ value: 'good', question: 'mood' })
        expect(yield* logged).toContain('Answered mood: good')

        const refused = fakeApi({
          'POST /v1/runs/run-1/answer': () =>
            Response.json(
              { error: { code: 'answer_not_offered', message: 'Answer must be one of: good, tired' } },
              { status: 400 }
            )
        })

        expect(yield* failureMessage(kitman(['run', 'answer', 'run-1', 'great'], refused.fetch))).toContain(
          'Answer must be one of: good, tired'
        )

        const undecoded = fakeApi({
          'POST /v1/runs/run-1/answer': () =>
            Response.json(
              {
                error: {
                  code: 'answer_not_accepted',
                  message: 'The answer is not JSON. It accepts {"approve":true} to approve the plan'
                }
              },
              { status: 400 }
            )
        })

        expect(yield* failureMessage(kitman(['run', 'answer', 'run-1', 'approve'], undecoded.fetch))).toContain(
          'It accepts {"approve":true} to approve the plan'
        )
      })
    )
  )

  it.live('steers the live agent, or queues the note, and says which happened', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const steer = (delivery: string, step?: string) => ({
          id: 'steer-1',
          text: 'Keep the public API unchanged',
          delivery,
          ...(step === undefined ? undefined : { step }),
          createdAt: '2026-10-09T00:00:00.000Z'
        })

        const overview = (delivery: string) => () =>
          Response.json({
            run,
            steps: [],
            questions: [],
            children: [],
            steers: [steer(delivery, 'build')],
            waiting: []
          })

        const queued = fakeApi({
          'POST /v1/runs/run-1/steer': () => Response.json({ target: 'next_step', steer: steer('queued') })
        })

        yield* kitman(['run', 'steer', 'run-1', 'Keep', 'the', 'public', 'API', 'unchanged'], queued.fetch)

        expect(queued.requests[0]?.body).toMatchObject({ text: 'Keep the public API unchanged' })
        expect(yield* logged).toContain('No agent Session is live: the note is queued for the Run’s next agent Step')

        const delivered = fakeApi({
          'POST /v1/runs/run-1/steer': () => Response.json({ target: 'session', steer: steer('queued', 'build') }),
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': overview('delivered')
        })

        yield* kitman(['run', 'steer', 'run-1', 'Keep the public API unchanged'], delivered.fetch)

        expect(yield* logged).toContain('Delivered to the live agent in build')

        const failed = fakeApi({
          'POST /v1/runs/run-1/steer': () => Response.json({ target: 'session', steer: steer('queued', 'build') }),
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': overview('failed')
        })

        expect(
          yield* failureMessage(kitman(['run', 'steer', 'run-1', 'Keep the public API unchanged'], failed.fetch))
        ).toContain('The agent Session in build ended before the note reached it')
      })
    )
  )

  it.live('shows, lists, stops, resumes and takes actions on a Run', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })

        const shown = {
          run,
          steps: [{ name: 'draft', status: 'waiting', attempts: [{ id: 'attempt-1', attempt: 1, status: 'waiting' }] }],
          questions: [question],
          children: [{ runId: 'run-2', name: 'review', status: 'running' }],
          waiting: [{ kind: 'question', name: 'mood', questionId: 'question-1' }]
        }

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () => Response.json(shown),
          'GET /v1/workspaces/workspace-1/runs': () => Response.json({ items: [] }),
          'POST /v1/runs/run-1/stop': () =>
            Response.json({
              id: 'command-1',
              contractVersion: 'run.v1',
              workspaceId: 'workspace-1',
              teamId: 'team-1',
              target: { kind: 'run', id: 'run-1' },
              kind: 'cancel',
              payload: { kind: 'cancel', data: {} },
              requestedBy: { actorType: 'human', actorId: 'user-1' },
              idempotencyKey: 'key',
              status: 'applied',
              createdAt: '2026-10-09T00:00:00.000Z',
              updatedAt: '2026-10-09T00:00:00.000Z'
            }),
          'POST /v1/runs/run-1/resume': () => Response.json(run),
          'GET /v1/runs/run-1/actions': () =>
            Response.json({
              items: [{ id: 'code-quality', kind: 'offer', title: 'Run Code Quality', loop: 'code-quality' }]
            }),
          'POST /v1/runs/run-1/actions/code-quality': () =>
            Response.json({ action: 'code-quality', run: { ...run, id: 'run-3' } }),
          'GET /v1/runs/run-1/children': () =>
            Response.json({
              items: [{ runId: 'run-2', loop: 'build', step: 'build-a', status: 'running', paused: true }]
            })
        })

        yield* kitman(['run', 'show', 'run-1', '--json'], api.fetch)

        expect(decodeJsonStringSync(yield* logged)).toMatchObject({
          steps: [{ name: 'draft' }],
          questions: [{ stepKey: 'mood' }],
          children: [{ runId: 'run-2' }],
          waiting: [{ kind: 'question' }]
        })

        yield* kitman(['run', 'list'], api.fetch)
        yield* kitman(['run', 'stop', 'run-1'], api.fetch)
        yield* kitman(['run', 'resume', 'run-1'], api.fetch)
        yield* kitman(['run', 'actions', 'run-1'], api.fetch)
        yield* kitman(['run', 'action', 'run-1', 'code-quality'], api.fetch)
        yield* kitman(['run', 'children', 'run-1'], api.fetch)

        expect(api.requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
          'GET /v1/runs/run-1/overview',
          'GET /v1/runs/run-1/intent',
          'GET /v1/runs/run-1/drift',
          'GET /v1/workspaces/workspace-1/runs',
          'POST /v1/runs/run-1/stop',
          'POST /v1/runs/run-1/resume',
          'GET /v1/runs/run-1/actions',
          'POST /v1/runs/run-1/actions/code-quality',
          'GET /v1/runs/run-1/children'
        ])

        const output = yield* logged

        expect(output).toContain('Stop applied')
        expect(output).toContain('code-quality: Run Code Quality')
        expect(output).toContain('code-quality: Run run-3 running')
        expect(output).toContain('run-2: build running (paused) from build-a')
      })
    )
  )

  it.live('says an offered Build reused the one going on its Task, and --fresh asks for another', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })

        const api = fakeApi({
          'POST /v1/runs/run-1/actions/build': () =>
            Response.json({ action: 'build', run: { ...run, id: 'run-2' }, reused: true })
        })

        yield* kitman(['run', 'action', 'run-1', 'build'], api.fetch)
        yield* kitman(['run', 'action', 'run-1', 'build', '--fresh'], api.fetch)

        expect(api.requests.map(request => request.body)).toEqual([{}, { fresh: true }])
        expect(yield* logged).toContain(
          'build: Reused Build run-2, already going on its Task; pass --fresh to start another'
        )
      })
    )
  )

  it.live("lists the Workspace's Runs by state and Team, each with its projected status and mini graph", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/runs': () =>
            Response.json({
              items: [
                {
                  run: { ...run, status: 'failed' },
                  loop: { id: 'build', title: 'Build' },
                  task: { id: 'task-1', key: 'KIT-7', title: 'Retry webhook deliveries' },
                  display: { state: 'failed', retried: true, summary: 'test: 1 of 3 checks failed' },
                  projectedStatus: shownRunStatus('failed', {
                    reason: '1 of 3 checks failed',
                    facts: { retries: 2 }
                  }),
                  miniGraph: ['succeeded', 'succeeded', 'failed'],
                  steps: ['succeeded', 'succeeded', 'failed']
                },
                {
                  run: { ...run, id: 'run-2', status: 'failed' },
                  loop: { id: 'research', title: 'Research' },
                  display: { state: 'failed', retried: false },
                  projectedStatus: shownRunStatus('failed'),
                  miniGraph: ['failed'],
                  steps: ['failed']
                },
                {
                  run: { ...run, id: 'run-3', status: 'completed' },
                  loop: { id: 'errand', title: 'Errand' },
                  display: { state: 'partial', retried: false, summary: `f1:\n${'x'.repeat(2_000)}` },
                  projectedStatus: shownRunStatus('partial', {
                    reason: '1 part missing',
                    facts: { retries: 0, missing: 1 }
                  }),
                  miniGraph: ['succeeded'],
                  steps: ['succeeded']
                },
                {
                  run: { ...run, id: 'run-4' },
                  loop: { id: 'build', title: 'Build' },
                  display: { state: 'running', retried: true, summary: 'In implement/agentWork' },
                  projectedStatus: shownRunStatus('running', { facts: { retries: 1 } }),
                  miniGraph: ['running'],
                  steps: ['running'],
                  stepTitle: 'Implement'
                }
              ]
            })
        })

        yield* kitman(['run', 'list', '--state', 'failed', '--team', 'p1'], api.fetch)

        const [listed] = api.requests

        expect(listed === undefined ? undefined : new URL(listed.url).pathname).toBe('/v1/workspaces/workspace-1/runs')
        expect(listed === undefined ? undefined : Object.fromEntries(new URL(listed.url).searchParams)).toEqual({
          state: 'failed',
          teamId: 'p1'
        })
        expect((yield* logged).split('\n')).toEqual([
          'Failed · 1 of 3 checks failed · 2 retries  ✓✓✗  KIT-7 Retry webhook deliveries  run-1',
          'Failed  ✗  Research  run-2',
          'Partial · 1 part missing  ✓  Errand  run-3',
          'Running · 1 retry  ◐  Build  Implement  run-4'
        ])
      })
    )
  )

  it.live('lists Runs with no graph when asked, as JSON too', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

        const item = {
          run: { ...run, status: 'completed' },
          loop: { id: 'build', title: 'Build' },
          display: { state: 'succeeded', retried: false },
          projectedStatus: shownRunStatus('succeeded')
        }

        const api = fakeApi({ 'GET /v1/workspaces/workspace-1/runs': () => Response.json({ items: [item] }) })

        yield* kitman(['run', 'list', '--loop', 'build', '--no-graph'], api.fetch)
        expect((yield* logged).split('\n')).toEqual(['Succeeded  Build  run-1'])

        yield* kitman(['run', 'list', '--no-graph', '--json'], api.fetch)

        expect(api.requests.map(request => Object.fromEntries(new URL(request.url).searchParams))).toEqual([
          { loop: 'build', graph: 'false' },
          { graph: 'false' }
        ])
        expect(yield* logged).toContain('"display"')
      })
    )
  )

  it.live('refuses a state it does not know before asking the API', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

        expect(yield* failureMessage(kitman(['run', 'list', '--state', 'lost'], fakeApi({}).fetch))).toContain(
          '--state must be one or more of: queued, running, paused, needs_you, blocked, failed, stopped, succeeded, partial'
        )
      })
    )
  )

  it.live('usage lists the run commands and no plumbing or missing commands', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* runEffect(['--help'])
        const usage = yield* logged

        expect(usage).toContain('kitman run start <loop>')

        for (const hidden of ['trigger', 'work-unit', 'watch', 'cancel', '|resume|'])
          expect(usage).not.toContain(hidden)
      })
    )
  )
})

describe('kitman run show', () => {
  it.live('prints Output claims apart from the evidence Runners collected', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [
                {
                  name: 'build',
                  status: 'completed',
                  startedAt: '2026-10-09T00:00:00.000Z',
                  output: { summary: 'Fixed it', testsPass: true },
                  attempts: [{ id: 'attempt-1', attempt: 1, status: 'completed' }]
                }
              ],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [
                {
                  id: 'evidence-1',
                  step: 'verify-head',
                  name: 'test',
                  command: 'bun run test',
                  status: 'passed',
                  preExisting: false,
                  revision: 'abc123',
                  tree: 'tree-1',
                  durationMs: 900,
                  outputTail: 'ok',
                  newNotRun: ['docker.test.ts > waits'],
                  skippedSinceBaseline: ['socket.test.ts > decodes'],
                  recordedAt: '2026-10-09T00:00:00.000Z'
                },
                {
                  id: 'evidence-2',
                  step: 'verify-head',
                  name: 'lint',
                  command: 'bun run lint',
                  status: 'failed',
                  preExisting: true,
                  revision: 'abc123',
                  tree: 'tree-1',
                  durationMs: 300,
                  outputTail: 'FAIL',
                  failedTests: ['a.test.ts > adds'],
                  recordedAt: '2026-10-09T00:00:00.000Z'
                }
              ],
              stalledChecks: [
                {
                  step: 'verify-head',
                  check: 'integration',
                  silentMs: 600_000,
                  attempt: 2,
                  stalledAt: '2026-10-09T00:00:00.000Z'
                }
              ],
              failedDeploys: [
                {
                  id: 'verification-deploy-1',
                  step: 'run/command',
                  status: 'failed',
                  exitCode: 1,
                  outputTail: 'step 1: building\nerror: rollout failed\n',
                  recordedAt: '2026-10-09T00:00:00.000Z'
                }
              ],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(
          [
            'Step build: completed (attempt 1)',
            '  Claim summary: Fixed it',
            '  Claim testsPass: true',
            'Evidence verify-head test: passed, 2 tests never ran at tree tree-1 (abc123, 900ms)',
            '  Never ran: docker.test.ts > waits (new)',
            '  Never ran: socket.test.ts > decodes (ran on the base branch)',
            'Evidence verify-head lint: failed (pre-existing) at tree tree-1 (abc123, 300ms)',
            '  Failed: a.test.ts > adds',
            'verify-head integration: ended as stalled on try 2, after 10m with no output and no CPU time',
            'Deploy run/command: failed (exit code 1)',
            '  step 1: building',
            '  error: rollout failed'
          ].join('\n')
        )
      })
    )
  )

  it.live('prints the Run’s tokens and each Step’s share', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [
                {
                  name: 'build',
                  status: 'completed',
                  startedAt: '2026-10-09T00:00:00.000Z',
                  fallback: {
                    harness: 'claude',
                    model: 'opus',
                    firstChoice: { harness: 'pi', model: 'gpt-6.2-sol', reason: 'out_of_quota' }
                  },
                  tokens: { input: 12_500, output: 3_400, cached: 1_250_000 },
                  attempts: [
                    {
                      id: 'attempt-1',
                      attempt: 1,
                      status: 'failed',
                      tokens: { input: 500, output: 400, cached: 250_000 }
                    },
                    {
                      id: 'attempt-2',
                      attempt: 2,
                      status: 'completed',
                      tokens: { input: 12_000, output: 3_000, cached: 1_000_000 }
                    }
                  ]
                },
                {
                  name: 'review',
                  status: 'completed',
                  startedAt: '2026-10-09T00:00:00.000Z',
                  attempts: [{ id: 'attempt-3', attempt: 1, status: 'completed', tokens: 'none' }]
                },
                {
                  name: 'verify',
                  status: 'completed',
                  startedAt: '2026-10-09T00:00:00.000Z',
                  attempts: [{ id: 'attempt-4', attempt: 1, status: 'completed' }]
                }
              ],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: [],
              tokens: { input: 12_500, output: 3_400, cached: 1_250_000 },
              tokensWithChildRuns: { input: '20000', output: '4000', cached: '2000000' }
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(
          [
            'Tokens with Child Runs: 20,000 input, 4,000 output, 2,000,000 cached',
            'Tokens, the Run’s own: 12,500 input, 3,400 output, 1,250,000 cached',
            'Step build: completed (attempt 2)',
            '  Fallback: claude · opus. First choice pi · gpt-6.2-sol: out of quota',
            '  Tokens: 12,500 input, 3,400 output, 1,250,000 cached',
            'Step review: completed (attempt 1)',
            '  Tokens: none reported',
            'Step verify: completed (attempt 1)'
          ].join('\n')
        )
      })
    )
  )

  it.live('prints a fallback’s stored names with their control characters escaped', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [
                {
                  name: 'build',
                  status: 'running',
                  startedAt: '2026-10-09T00:00:00.000Z',
                  fallback: {
                    harness: 'claude\u001b[2K',
                    model: 'opus\rStep build: completed',
                    firstChoice: { harness: 'pi', model: 'gpt\u009b1A', reason: 'out_of_quota' }
                  },
                  attempts: [{ id: 'attempt-1', attempt: 1, status: 'waiting' }]
                }
              ],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(
          '  Fallback: claude\\u001b[2K · opus\\u000dStep build: completed. First choice pi · gpt\\u009b1A: out of quota'
        )
      })
    )
  )

  it.live('prints what a Run’s Child Runs spent when its own Steps reported no tokens', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: [],
              tokensWithChildRuns: { input: '20000', output: '4000', cached: '2000000' }
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(
          [
            'Tokens with Child Runs: 20,000 input, 4,000 output, 2,000,000 cached',
            'Tokens, the Run’s own: none reported'
          ].join('\n')
        )
      })
    )
  )

  it.live('says no Run in the tree reported tokens rather than leaving the totals out', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(
          ['Tokens with Child Runs: none reported', 'Tokens, the Run’s own: none reported'].join('\n')
        )
      })
    )
  )

  it.live('prints a completed Run’s Alignment with its reasons', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: {
                ...run,
                status: 'completed',
                alignment: {
                  verdict: 'not_aligned',
                  reasons: ['Not done: It says hello'],
                  intentVersion: 2,
                  judgedAt: '2026-10-09T01:00:00.000Z'
                }
              },
              display: { state: 'succeeded', retried: false },
              projectedStatus: shownRunStatus('succeeded'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(
          ['Run run-1: Succeeded', 'Alignment: not aligned (Intent v2)', '  Not done: It says hello'].join('\n')
        )
      })
    )
  )
})

describe('kitman run show display', () => {
  it.live('prints the projected status and what now for a failed Run with a retried Step', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: { ...run, status: 'failed', failureSummary: 'verify:2 failed: test' },
              display: { state: 'failed', retried: true, summary: 'verify:2 failed: test' },
              projectedStatus: shownRunStatus('failed', { reason: 'A check failed: test', facts: { retries: 1 } }),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [
                {
                  name: 'verify:2',
                  status: 'failed',
                  startedAt: '2026-10-09T00:00:00.000Z',
                  attempts: [
                    { id: 'attempt-1', attempt: 1, status: 'failed' },
                    { id: 'attempt-2', attempt: 2, status: 'failed' }
                  ]
                }
              ],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(
          ['Run run-1: Failed · A check failed: test · 1 retry', 'Now: verify:2 failed: test'].join('\n')
        )
      })
    )
  )

  it.live('list and show give a succeeded Run with one retry as Succeeded and "1 retry", once', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const succeeded = {
          run: { ...run, status: 'completed' },
          display: { state: 'succeeded', retried: true },
          projectedStatus: shownRunStatus('succeeded', { reason: '1 retry', facts: { retries: 1 } })
        }

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/runs': () =>
            Response.json({
              items: [
                { ...succeeded, loop: { id: 'build', title: 'Build' }, miniGraph: ['succeeded'], steps: ['succeeded'] }
              ]
            }),
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              ...succeeded,
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'list'], api.fetch)
        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        const lines = (yield* logged).split('\n')

        expect(lines[0]).toBe('Succeeded · 1 retry  ✓  Build  run-1')
        expect(lines[1]).toBe('Run run-1: Succeeded · 1 retry')
      })
    )
  )

  it.live('says which sandbox the Run was started in, and which each Step used', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const startedAt = '2026-10-09T00:00:00.000Z'
        const ended = { status: 'succeeded', startedAt, attempts: [] }

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: { ...run, sandbox: 'vm' },
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build' },
              graph: {
                columns: [
                  [
                    {
                      ...ended,
                      id: 'agent_work/implement',
                      name: 'implement',
                      kind: 'agent',
                      agent: { id: 'implementer', sandbox: 'vm' }
                    }
                  ],
                  [{ ...ended, id: 'verify/verify', name: 'verify', kind: 'check', sandbox: 'vm' }],
                  [
                    {
                      ...ended,
                      id: 'agent_work/review',
                      name: 'review',
                      kind: 'agent',
                      agent: { id: 'reviewer', sandbox: 'docker' }
                    }
                  ]
                ],
                needs: []
              },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        const shown = yield* logged
        expect(shown).toContain('Started in: vm\n')
        expect(shown).toContain('Ran in vm: implement, verify')
        expect(shown).toContain('Ran in docker: review')
      })
    )
  )

  it.live('says of a check Runners keep giving back that it waits for one that finishes it, not for a slot', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const givenBack = 'Runners claimed it 9 times in a row and gave it back unfinished each time'

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              display: { state: 'queued', retried: false },
              projectedStatus: shownRunStatus('queued'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [
                {
                  kind: 'queue',
                  name: 'verify',
                  workUnitId: 'unit-1',
                  rank: 'in_progress',
                  position: 1,
                  reason: 'next in line for a free Runner slot',
                  givenBack
                }
              ],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        const shown = yield* logged
        expect(shown).toContain(`Waiting for a Runner that finishes verify: ${givenBack}`)
        expect(shown).not.toContain('Waiting for a Runner slot')
      })
    )
  )

  it.live('says which Run retried a Run into its current attempt, and why', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const reason =
          'Retried once after ChildFailed in review. Child Run review-1 failed: The review agent submitted no Output.'

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: { ...run, status: 'running', attempt: 2, retriedBy: { runId: 'pm-1', reason } },
              display: { state: 'running', retried: true },
              projectedStatus: shownRunStatus('running'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(`Retried by Run pm-1: ${reason}`)
      })
    )
  )

  it.live('prints the Run graph as numbered columns, with parallel review seats on one line', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const node = (
          name: string,
          kind: string,
          status: string,
          attempts: readonly string[] = [],
          startedAt = '2026-10-09T00:00:00.000Z'
        ) => ({
          id: `${kind}/${name}`,
          name,
          kind,
          status,
          startedAt,
          attempts: attempts.map((attemptStatus, index) => ({
            id: `${name}-${index + 1}`,
            attempt: index + 1,
            status: attemptStatus
          }))
        })

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              header: { loopTitle: 'Build' },
              display: { state: 'running', retried: true, summary: 'In fix:1' },
              projectedStatus: shownRunStatus('running', { facts: { retries: 1 } }),
              graph: {
                columns: [
                  [node('implement', 'agent', 'succeeded', ['failed', 'succeeded'])],
                  [
                    node('review:correctness', 'agent', 'succeeded', ['succeeded']),
                    node('review:security', 'agent', 'succeeded', ['succeeded'])
                  ],
                  [
                    node('fix:1', 'agent', 'running', ['running']),
                    node('note/progress', 'activity', 'succeeded'),
                    { ...node('step/climbed', 'activity', 'succeeded'), outcome: 'Kept' }
                  ]
                ],
                needs: []
              },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(
          [
            'Run run-1: Running · 1 retry',
            'Now: In fix:1',
            '1. implement agent Succeeded, 2 attempts',
            '2. review:correctness agent Succeeded · review:security agent Succeeded',
            '3. fix:1 agent Running · note/progress activity Succeeded · step/climbed activity Succeeded, Kept'
          ].join('\n')
        )
      })
    )
  )
})

describe('kitman run show on a Plan Run', () => {
  it.live('prints each wave as one column, with each ticket once and its state', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const startedAt = '2026-10-09T00:00:00.000Z'

        const api = fakeApi({
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run,
              header: { loopTitle: 'Plan' },
              display: { state: 'running', retried: false },
              projectedStatus: shownRunStatus('running'),
              graph: {
                columns: [
                  [
                    {
                      id: 'call/ticketBuilt[api]/buildTried/build',
                      name: 'ticketBuilt[api]/buildTried/build',
                      kind: 'child',
                      status: 'succeeded',
                      startedAt,
                      attempts: []
                    }
                  ]
                ],
                needs: [],
                waves: [
                  [
                    {
                      key: 'api',
                      title: 'Build api',
                      status: 'succeeded',
                      outcome: 'merged',
                      startedAt,
                      endedAt: startedAt,
                      steps: ['call/ticketBuilt[api]/buildTried/build']
                    },
                    { key: 'cli', title: 'Build cli', status: 'needs_you', startedAt, steps: [] }
                  ],
                  [{ key: 'web', title: 'Build web', status: 'stopped', outcome: 'skipped', steps: [] }]
                ]
              },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: []
            })
        })

        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(yield* logged).toContain(['1. Wave 1: api Merged · cli Needs you', '2. Wave 2: web Skipped'].join('\n'))
      })
    )
  )
})

describe('kitman run close', () => {
  const abandoned = {
    kind: 'abandoned',
    reason: 'Dropped idea',
    closedByUserId: 'user-1',
    closedAt: '2026-10-09T01:00:00.000Z'
  }

  const complete = { kind: 'complete', closedByUserId: 'user-1', closedAt: '2026-10-09T02:00:00.000Z' }

  it.live('closes a Run with a reason, and show prints the latest Closure before the earlier ones', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'POST /v1/runs/run-1/close': () => Response.json({ ...run, status: 'canceled', closure: abandoned }),
          'GET /v1/runs/run-1/intent': noIntent,
          'GET /v1/runs/run-1/drift': noDrift,
          'GET /v1/runs/run-1/overview': () =>
            Response.json({
              run: { ...run, status: 'canceled', closure: complete },
              display: { state: 'stopped', retried: false },
              projectedStatus: shownRunStatus('stopped'),
              header: { loopTitle: 'Build' },
              graph: { columns: [], needs: [] },
              steps: [],
              questions: [],
              children: [],
              activities: [],
              artifacts: [],
              findings: [],
              events: [],
              evidence: [],
              steers: [],
              waiting: [],
              closures: [complete, abandoned]
            })
        })

        yield* kitman(['run', 'close', 'run-1', '--abandoned', '--reason', 'Dropped idea'], api.fetch)
        yield* kitman(['run', 'show', 'run-1'], api.fetch)

        expect(api.requests[0]?.body).toEqual({ kind: 'abandoned', reason: 'Dropped idea' })
        expect(yield* logged).toContain(
          [
            'Run run-1: canceled',
            'Closed as abandoned by user-1 at 2026-10-09T01:00:00.000Z: Dropped idea',
            'Run run-1: Stopped',
            'Closed as complete by user-1 at 2026-10-09T02:00:00.000Z',
            'Earlier: Closed as abandoned by user-1 at 2026-10-09T01:00:00.000Z: Dropped idea'
          ].join('\n')
        )
      })
    )
  )

  it.live('needs to be told how the Run ended', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        expect(yield* failureMessage(kitman(['run', 'close', 'run-1'], fakeApi({}).fetch))).toBe(
          'run close requires --complete or --abandoned'
        )
      })
    )
  )
})

describe('kitman run intent', () => {
  const version = (overrides: Record<string, JsonValue>) => ({
    version: 1,
    goal: 'Fix login',
    doneWhen: ['Login works'],
    constraints: [{ id: 'c1', text: 'Keep the API', kind: 'semantic', severity: 'block', source: 'launch' }],
    corrections: true,
    removedConstraintIds: [],
    change: 'Seeded',
    author: { actorType: 'human', actorId: 'user-1' },
    createdAt: '2026-10-09T00:00:00.000Z',
    ...overrides
  })

  const seeded = version({})

  const amended = version({
    version: 2,
    constraints: [
      { id: 'c1', text: 'Keep the API', kind: 'semantic', severity: 'block', source: 'launch' },
      {
        id: 'c2',
        text: 'Do not touch migrations/**',
        kind: 'rule',
        severity: 'block',
        source: 'human',
        rule: { kind: 'protected_paths', globs: ['migrations/**'] }
      }
    ],
    change: 'Added "Do not touch migrations/**"'
  })

  it.live('starts a Task from words with the Task Type named in any case, and refuses an unknown one', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/task-types': () =>
            Response.json({
              items: [
                { id: 'type-feature', name: 'Feature', color: '#5e6ad2', isDefault: true, taskCount: 0 },
                { id: 'type-bug', name: 'Bug', color: '#eb5757', isDefault: false, taskCount: 0 }
              ]
            }),
          'POST /v1/runs/start': () => Response.json({ run, inferred: { trackerKeys: [] } })
        })

        yield* kitman(['run', 'start', 'build', 'Login fails', '--type', 'bug'], api.fetch)

        expect(api.requests.at(-1)?.body).toMatchObject({ loop: 'build', words: 'Login fails', taskTypeId: 'type-bug' })

        const refused = yield* Effect.flip(
          kitman(['run', 'start', 'build', 'Login fails', '--type', 'chore'], api.fetch)
        )

        expect(refused.message).toContain('No Task Type "chore"')
      })
    )
  )

  it.live('starts with constraints, amends the Intent and shows every version', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })

        const api = fakeApi({
          'POST /v1/runs/start': () => Response.json({ run, inferred: { trackerKeys: [] } }),
          'GET /v1/runs/run-1/intent': () => Response.json({ runId: 'run-1', current: seeded, versions: [seeded] }),
          'POST /v1/runs/run-1/intent': () =>
            Response.json({ runId: 'run-1', current: amended, versions: [seeded, amended] })
        })

        yield* kitman(
          [
            'run',
            'start',
            'build',
            'Fix login',
            '--constraint',
            'Keep the API',
            '--constraint',
            'rule:protected_paths:x/**'
          ],
          api.fetch
        )
        yield* kitman(['run', 'intent', 'run-1', '--add-constraint', 'rule:protected_paths:migrations/**'], api.fetch)

        expect(api.requests[0]?.body).toMatchObject({ constraints: ['Keep the API', 'rule:protected_paths:x/**'] })
        expect(api.requests[2]).toMatchObject({
          method: 'POST',
          body: { kind: 'add_constraint', constraint: 'rule:protected_paths:migrations/**' }
        })
        expect(yield* logged).toContain(
          [
            'Intent v2 (corrections on)',
            '  Goal: Fix login',
            '  Done when:',
            '    - Login works',
            '  Constraints:',
            '    c1 [block, launch] Keep the API',
            '    c2 [block, human] Do not touch migrations/**',
            '  Versions:',
            '    v1 Seeded by user-1 at 2026-10-09T00:00:00.000Z',
            '    v2 Added "Do not touch migrations/**" by user-1 at 2026-10-09T00:00:00.000Z'
          ].join('\n')
        )
      })
    )
  )
})

describe('kitman run drift', () => {
  const secretsReport = {
    constraintId: 'c1',
    constraintText: 'Do not touch secrets/**',
    kind: 'rule',
    severity: 'block',
    intentVersion: 1,
    citedPaths: ['secrets/a.txt'],
    truncated: false,
    status: 'open',
    history: [{ status: 'open', intentVersion: 1, at: '2026-10-09T00:00:00.000Z' }]
  }

  const dismissed = {
    ...secretsReport,
    status: 'dismissed',
    history: [
      ...secretsReport.history,
      {
        status: 'dismissed',
        intentVersion: 1,
        at: '2026-10-09T01:00:00.000Z',
        reason: 'A test fixture',
        actor: { actorType: 'human', actorId: 'user-1' }
      }
    ]
  }

  it.live('shows Drift Reports, Judgements and unchecked boundaries, and dismisses a report with a reason', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/drift': () =>
            Response.json({
              runId: 'run-1',
              reports: [secretsReport],
              boundaries: [
                {
                  stepAttemptId: 'attempt-2',
                  stepKey: 'fix:1',
                  uncheckedReason: 'The Runner reported no change for this boundary, so its rules went unchecked',
                  createdAt: '2026-10-09T00:30:00.000Z'
                }
              ],
              judgements: [
                { id: 'judgement-1', final: false, status: 'judged', createdAt: '2026-10-09T00:10:00.000Z' },
                {
                  id: 'judgement-2',
                  final: true,
                  status: 'skipped',
                  skipReason: 'Its Output could not be read',
                  createdAt: '2026-10-09T00:40:00.000Z'
                }
              ]
            }),
          'POST /v1/runs/run-1/drift/c1/dismiss': () =>
            Response.json({ runId: 'run-1', reports: [dismissed], boundaries: [], judgements: [] })
        })

        yield* kitman(['run', 'drift', 'run-1'], api.fetch)
        yield* kitman(['run', 'drift', 'run-1', '--dismiss', 'c1', '--reason', 'A test fixture'], api.fetch)

        expect(api.requests[1]).toMatchObject({ method: 'POST', body: { reason: 'A test fixture' } })
        expect(yield* logged).toContain(
          [
            'Drift Reports (1 open):',
            '  c1 [block, v1] Do not touch secrets/**: open',
            '    Cites secrets/a.txt',
            '    open at 2026-10-09T00:00:00.000Z',
            'Judgement 1: judged',
            'Judgement 2 (final): skipped: Its Output could not be read',
            'Unchecked at fix:1: The Runner reported no change for this boundary, so its rules went unchecked',
            'Drift Reports (0 open):',
            '  c1 [block, v1] Do not touch secrets/**: dismissed',
            '    Cites secrets/a.txt',
            '    open at 2026-10-09T00:00:00.000Z',
            '    dismissed at 2026-10-09T01:00:00.000Z by user-1: A test fixture'
          ].join('\n')
        )
      })
    )
  )
})

describe('kitman inbox and kitman decide', () => {
  const needsYouResponse = {
    header: {
      heldTotal: 3,
      segments: [
        { id: 'q-1', heldCount: 2, missionId: 'mission-1' },
        { id: 'q-2', heldCount: 1 }
      ],
      pmAnsweredSince: { count: 0, since: '2026-10-09T00:00:00.000Z' }
    },
    items: [
      {
        ref: 'question',
        id: 'q-1',
        title: 'Merge PR #42',
        ask: 'Merge PR #42 into master?',
        mission: { id: 'mission-1', name: 'Launch' },
        kind: 'irreversible',
        heldCount: 2,
        askedAt: '2026-10-09T00:00:00.000Z',
        askedBy: { runId: 'run-1', loop: 'build', agent: 'shepherd' }
      },
      {
        ref: 'proposal',
        id: 'p-1',
        title: 'Save taste memory',
        ask: 'Accept this Memory?',
        kind: 'taste',
        heldCount: 0,
        askedAt: '2026-10-09T01:00:00.000Z',
        askedBy: { runId: 'run-2', loop: 'pm-mission' }
      }
    ]
  }

  const decisionQuestionDetail = {
    ref: 'question',
    id: 'q-1',
    title: 'Merge PR #42',
    ask: 'Merge PR #42 into master?',
    mission: { id: 'mission-1', name: 'Launch' },
    kind: 'irreversible',
    askedAt: '2026-10-09T00:00:00.000Z',
    askedBy: { runId: 'run-1', loop: 'build', agent: 'shepherd' },
    acceptsDrafts: true,
    askerWriting: false,
    heldCount: 1,
    heldTasks: [
      {
        id: 'task-1',
        key: 'KIT-42',
        title: 'Ship decision inbox',
        status: shownRunStatus('needs_you', { reason: 'Waiting on your decision' })
      }
    ],
    question: {
      ...question,
      id: 'q-1',
      stepKey: 'merge',
      prompt: 'Merge PR #42 into master?',
      options: undefined,
      answerSchema: {
        type: 'object',
        properties: { deferDays: { type: 'integer', minimum: 1 } },
        required: ['deferDays'],
        additionalProperties: false
      },
      decision: {
        options: [
          { id: 'merge', label: 'Merge it', consequence: 'Merges PR #42 into master.' },
          { id: 'hold', label: 'Hold off', consequence: 'Leaves PR #42 open.' }
        ],
        recommendation: { option: 'merge', why: 'All checks passed.' },
        blocks: [
          { kind: 'image', runFileId: 'file-img', caption: 'Inbox screenshot' },
          { kind: 'artifact', runFileId: 'file-html', title: 'Diff summary HTML' },
          { kind: 'table', columns: ['Check', 'Status'], rows: [['typecheck', 'pass']] }
        ]
      },
      heldTasks: [{ id: 'task-1', key: 'KIT-42' }],
      heldCount: 1
    },
    messages: { items: [] }
  }

  it.live('prints Needs you in ranked order with held Tasks, Mission, kind, and age, and --json returns raw rows', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/decision-inbox/needs-you': () => Response.json(needsYouResponse)
        })

        yield* kitman(['inbox'], api.fetch)

        const printed = yield* logged
        const firstIndex = printed.indexOf('question:q-1')
        const secondIndex = printed.indexOf('proposal:p-1')

        expect(firstIndex).toBeGreaterThanOrEqual(0)
        expect(secondIndex).toBeGreaterThan(firstIndex)
        expect(printed).toContain('Merge PR #42')
        expect(printed).toContain('[irreversible]')
        expect(printed).toContain('Mission: Launch')
        expect(printed).toContain('2 Tasks held')
        expect(printed).toContain('0 Tasks held')
        expect(printed).toMatch(/\d+[smhd] ago|just now/)

        yield* kitman(['inbox', '--json'], api.fetch)

        const jsonOutput = (yield* logged).split('\n').slice(printed.split('\n').length).join('\n')

        expect(decodeJsonStringSync(jsonOutput)).toEqual(needsYouResponse)
      })
    )
  )

  it.live('supports --progress and --closed with optional --filter', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const inProgress = {
          items: [
            {
              runId: 'run-9',
              loop: { id: 'build', title: 'Build' },
              status: shownRunStatus('running'),
              actions: [{ id: 'stop', label: 'Stop', kind: 'stop' }],
              task: { id: 'task-9', key: 'KIT-9', title: 'Add CLI' },
              mission: { id: 'mission-1', name: 'Launch' },
              currentStep: 'implement'
            }
          ]
        }

        const closed = {
          items: [
            {
              ref: 'question',
              id: 'q-old',
              decisionId: 'decision-old',
              title: 'Use flat layout',
              ask: 'Which layout?',
              mission: { id: 'mission-1', name: 'Launch' },
              kind: 'taste',
              status: 'answered',
              settledAt: '2026-10-09T02:00:00.000Z',
              askedAt: '2026-10-09T00:00:00.000Z',
              askedBy: { runId: 'run-3', loop: 'build' },
              chosenBy: { pm: { level: 'mission', runId: 'pm-1' } },
              precedent: { decision: 'd-0', title: 'Minimal UI' },
              writeBacks: [],
              overturnable: true
            }
          ]
        }

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/decision-inbox/in-progress': () => Response.json(inProgress),
          'GET /v1/workspaces/workspace-1/decision-inbox/closed': () => Response.json(closed)
        })

        yield* kitman(['inbox', '--progress'], api.fetch)
        yield* kitman(['inbox', '--closed', '--filter', 'pm'], api.fetch)

        expect(api.requests.map(request => `${request.method} ${request.url}`)).toEqual([
          `GET ${apiUrl}/v1/workspaces/workspace-1/decision-inbox/in-progress`,
          `GET ${apiUrl}/v1/workspaces/workspace-1/decision-inbox/closed?filter=pm`
        ])

        const output = yield* logged

        expect(output).toContain('run-9  Build')
        expect(output).toContain('KIT-9')
        expect(output).toContain('Step: implement')
        expect(output).toContain('question:q-old  Use flat layout')
        expect(output).toContain('by PM (mission)')
        expect(output).toContain('precedent: Minimal UI')
        expect(output).toContain('(overturn: decision-old)')
      })
    )
  )

  it.live('shows removed inbox subcommands such as snooze as unknown commands', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({})

        for (const old of ['snooze', 'read', 'unread', 'done', 'undone', 'unsnooze', 'unsubscribe', 'my-teams']) {
          expect(yield* failureMessage(kitman(['inbox', old], api.fetch))).toContain(`Unknown command: inbox ${old}`)
        }
      })
    )
  )

  it.live('shows decision blocks as text with Run File links for image and artifact blocks', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/decision-inbox/decisions/question/q-1': () =>
            Response.json(decisionQuestionDetail),
          'POST /v1/runs/run-1/files/urls': () =>
            Response.json({
              urls: [
                { id: 'file-img', url: 'https://files.kitman.test/img.png', expiresAt: '2026-12-31T00:00:00.000Z' },
                { id: 'file-html', url: 'https://files.kitman.test/diff.html', expiresAt: '2026-12-31T00:00:00.000Z' }
              ]
            })
        })

        yield* kitman(['decide', 'question:q-1'], api.fetch)

        const output = yield* logged

        expect(output).toContain('Merge PR #42 into master?')
        expect(output).toContain('Image: Inbox screenshot')
        expect(output).toContain('https://files.kitman.test/img.png')
        expect(output).toContain('Artifact: Diff summary HTML')
        expect(output).toContain('https://files.kitman.test/diff.html')
        expect(output).toContain('Check | Status')
        expect(output).toContain('typecheck | pass')
        expect(output).toContain('[merge] Merge it  (recommended)')
        expect(output).toContain('Merges PR #42 into master.')
        expect(output).toContain('Why: All checks passed.')
        expect(output).toContain('[hold] Hold off')
        expect(output).toContain('Leaves PR #42 open.')
      })
    )
  )

  it.live(
    'answers a decision by option id, supports --answer <json>, and refuses a label naming valid option ids',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn

          const api = fakeApi({
            'GET /v1/workspaces/workspace-1/decision-inbox/decisions/question/q-1': () =>
              Response.json(decisionQuestionDetail),
            'POST /v1/runs/run-1/answer': () =>
              Response.json({ ...decisionQuestionDetail.question, status: 'answered' })
          })

          const refused = yield* failureMessage(kitman(['decide', 'question:q-1', 'Merge it'], api.fetch))

          expect(refused).toContain('"Merge it" is a label, not an option id')
          expect(refused).toContain('merge, hold')
          expect(api.requests.filter(request => request.method === 'POST')).toHaveLength(0)

          yield* kitman(['decide', 'question:q-1', 'merge'], api.fetch)
          expect(api.requests.at(-1)?.body).toMatchObject({ value: 'merge', question: 'q-1' })

          yield* kitman(['decide', 'question:q-1', '--answer', '{"deferDays":3}'], api.fetch)
          expect(api.requests.at(-1)?.body).toMatchObject({ value: '{"deferDays":3}', question: 'q-1' })
        })
      )
  )

  it.live('sends a reply with --reply and overturns a PM Decision with --overturn', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const overturned = {
          ...decisionQuestionDetail.question,
          id: 'q-overturn',
          stepKey: 'overturn:decision-1',
          overturns: { decisionId: 'decision-1', optionId: 'hold' }
        }

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/decision-inbox/decisions/question/q-1': () =>
            Response.json(decisionQuestionDetail),
          'POST /v1/runs/run-1/questions/q-1/replies': () =>
            Response.json({
              id: 'msg-1',
              questionId: 'q-1',
              author: { kind: 'person', userId: 'user-1' },
              words: 'Did staging pass?',
              createdAt: '2026-10-09T01:00:00.000Z'
            }),
          'POST /v1/decisions/decision-1/overturn': () => Response.json(overturned)
        })

        yield* kitman(['decide', 'question:q-1', '--reply', 'Did staging pass?'], api.fetch)
        expect(api.requests.at(-1)?.url).toBe(`${apiUrl}/v1/runs/run-1/questions/q-1/replies`)
        expect(api.requests.at(-1)?.body).toMatchObject({ words: 'Did staging pass?' })
        expect(yield* logged).toContain('Replied to question:q-1')

        yield* kitman(['decide', 'decision-1', '--overturn'], api.fetch)
        expect(api.requests.at(-1)?.url).toBe(`${apiUrl}/v1/decisions/decision-1/overturn`)
        expect(yield* logged).toContain('Overturned Decision decision-1')
        expect(yield* logged).toContain('question:q-overturn')
      })
    )
  )

  it.live(
    'on a terminal, kitman decide and kitman run answer refuse a label and accept an option id on decision-schema Questions',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn

          const answerOnTty = (
            args: readonly string[],
            replies: readonly string[],
            routes: Record<string, () => Response>
          ) => {
            const api = fakeApi(routes)
            let index = 0

            const terminal = Terminal.make({
              columns: Effect.succeed(80),
              rows: Effect.succeed(24),
              size: Effect.die('not interactive'),
              display: () => Effect.void,
              readInput: Effect.die('unused'),
              readLine: Effect.sync(() => replies[index++] ?? '')
            })

            return kitman(args, api.fetch).pipe(
              Effect.provide(
                Stdio.layerTest({ stdinIsTerminal: Effect.succeed(true), stdoutIsTerminal: Effect.succeed(true) })
              ),
              Effect.provideService(Terminal.Terminal, terminal),
              Effect.as(api.requests)
            )
          }

          const decideRequests = yield* answerOnTty(['decide', 'question:q-1'], ['Merge it', 'hold'], {
            'GET /v1/workspaces/workspace-1/decision-inbox/decisions/question/q-1': () =>
              Response.json(decisionQuestionDetail),
            'POST /v1/runs/run-1/answer': () =>
              Response.json({ ...decisionQuestionDetail.question, status: 'answered' })
          })

          expect(decideRequests.filter(request => request.method === 'POST').at(-1)?.body).toMatchObject({
            value: 'hold',
            question: 'q-1'
          })

          const decideOutput = yield* logged

          expect(decideOutput).toContain('"Merge it" is a label, not an option id. Valid option ids: merge, hold.')

          const runAnswerRequests = yield* answerOnTty(['run', 'answer', 'run-1'], ['Hold off', 'merge'], {
            'GET /v1/runs/run-1/overview': () =>
              Response.json({
                run,
                steps: [],
                questions: [decisionQuestionDetail.question],
                children: [],
                steers: [],
                waiting: []
              }),
            'POST /v1/runs/run-1/answer': () =>
              Response.json({ ...decisionQuestionDetail.question, status: 'answered' })
          })

          expect(runAnswerRequests.filter(request => request.method === 'POST').at(-1)?.body).toMatchObject({
            value: 'merge',
            question: 'q-1'
          })
          expect(yield* logged).toContain('"Hold off" is a label, not an option id. Valid option ids: merge, hold.')
        })
      )
  )

  it.live('answers and replies on a proposal decision, refusing labels', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const proposalDetail = {
          ref: 'proposal',
          id: 'p-1',
          title: 'Save taste memory',
          ask: 'Accept this Memory?',
          kind: 'taste',
          askedAt: '2026-10-09T01:00:00.000Z',
          askedBy: { runId: 'run-2', loop: 'pm-mission' },
          acceptsDrafts: false,
          askerWriting: false,
          heldCount: 0,
          heldTasks: [],
          proposal: {
            ref: { ref: 'proposal', id: 'p-1' },
            question: 'Accept this Memory?',
            options: [
              { id: 'accept', label: 'Accept', consequence: 'Saves this Memory.' },
              { id: 'reject', label: 'Reject', consequence: 'Rejects this Memory.' }
            ],
            answerSchema: Answer.describe(
              Answer.struct({
                decision: Answer.literal('reject'),
                reason: Answer.string({ minLength: 1, maxLength: 4000 })
              }),
              'Reject with a reason'
            ),
            recommendation: { option: 'accept', why: 'Consistent with past choices.' },
            blocks: [{ kind: 'table', columns: ['Field', 'After'], rows: [['Memory', 'Use flat layout']] }],
            acceptsDrafts: false,
            askerWriting: false
          },
          messages: { items: [] }
        }

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/decision-inbox/decisions/proposal/p-1': () => Response.json(proposalDetail),
          'POST /v1/proposals/p-1/decide': () =>
            Response.json({ proposal: { id: 'p-1' }, decision: 'reject', revisionId: 'rev-1' }),
          'POST /v1/proposals/p-1/replies': () =>
            Response.json({
              id: 'pm-1',
              proposalId: 'p-1',
              author: { kind: 'person', userId: 'user-1' },
              words: 'Which Mission does this apply to?',
              createdAt: '2026-10-09T01:05:00.000Z'
            })
        })

        const refused = yield* failureMessage(kitman(['decide', 'proposal:p-1', 'Accept'], api.fetch))

        expect(refused).toContain('"Accept" is a label, not an option id')
        expect(refused).toContain('accept, reject')

        yield* kitman(['decide', 'proposal:p-1', '--answer', '{"decision":"reject","reason":"Outdated"}'], api.fetch)
        expect(api.requests.at(-1)?.url).toBe(`${apiUrl}/v1/proposals/p-1/decide`)
        expect(api.requests.at(-1)?.body).toEqual({ decision: 'reject', reason: 'Outdated' })

        yield* kitman(['decide', 'proposal:p-1', '--reply', 'Which Mission does this apply to?'], api.fetch)
        expect(api.requests.at(-1)?.url).toBe(`${apiUrl}/v1/proposals/p-1/replies`)
        expect(api.requests.at(-1)?.body).toEqual({ words: 'Which Mission does this apply to?' })
      })
    )
  )
})

describe('kitman verify and kitman constraint', () => {
  it.live.each([
    [
      ['verify', 'add', 'typecheck', 'bun run typecheck'],
      "Unknown verify command: add. A repository's checks come from its kitman.config.ts or conventional tasks."
    ],
    [
      ['verify', 'remove', 'typecheck'],
      "Unknown verify command: remove. A repository's checks come from its kitman.config.ts or conventional tasks."
    ],
    [['constraint', 'add', 'Keep it short'], 'Unknown command: constraint add Keep it short']
  ] as const)('refuses kitman %s, sending nothing to Kitman', ([args, expected]) =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
        const api = fakeApi({})

        expect(yield* failureMessage(kitman([...args], api.fetch))).toContain(expected)
        expect(api.requests).toEqual([])
      })
    )
  )
})

describe('kitman task assign', () => {
  const task = {
    id: 'task-1',
    key: 'KIT-7',
    workspaceId: 'workspace-1',
    team: { id: 'team-1', key: 'KIT', name: 'Kitman' },
    number: 7,
    title: 'Login fails',
    acceptanceCriteria: [],
    state: { id: 'todo', name: 'Todo', category: 'unstarted', position: 1, color: '#94a3b8', agentPickup: false },
    priority: 'none',
    assigneeId: 'bob',
    creator: { type: 'human', id: 'bob' },
    origin: { kind: 'manual' },
    teamId: 'team-1',
    labels: [],
    type: { id: 'type-bug', name: 'Bug', color: '#eb5757', outcome: 'bug', defaultLoop: 'build' },
    sortKey: '0000000007',
    createdAt: '2026-10-09T00:00:00.000Z',
    updatedAt: '2026-10-09T00:00:00.000Z',
    revision: 1
  }

  const loopNamed = (id: string) => ({
    id,
    title: id,
    layer: 'workspace',
    digest: `sha256:${id}`,
    offers: [],
    publishedAt: '2026-10-09T00:00:00.000Z',
    kit: 'kitman-engineering'
  })

  const routes = {
    'GET /v1/workspaces/workspace-1/tasks/KIT-7': () => Response.json(task),
    'GET /v1/workspaces/workspace-1/program-loops': () =>
      Response.json({ items: [loopNamed('build'), loopNamed('research')] }),
    'POST /v1/workspaces/workspace-1/tasks/task-1/agent': () =>
      Response.json({
        run: { ...run, taskId: 'task-1' },
        task: { id: 'task-1', taskKey: 'KIT-7' },
        inferred: { trackerKeys: [] }
      }),
    'GET /v1/workspaces/workspace-1/teams/team-1': () =>
      Response.json({
        members: [{ id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' }],
        nonMembers: [{ id: 'bob', name: 'Bob', email: 'bob@example.com' }]
      }),
    'PUT /v1/workspaces/workspace-1/tasks/task-1/assignee': () => Response.json({ ...task, assigneeId: 'ada' })
  }

  it.live("starts a Run of the Loop on the Task, checked against the Task's Team, and prints its id", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi(routes)

        yield* kitman(['task', 'assign', 'KIT-7', '--loop', 'build'], api.fetch)

        expect(api.requests.map(request => request.url)).toContain(
          `${apiUrl}/v1/workspaces/workspace-1/program-loops?teamId=team-1`
        )
        expect(api.requests.at(-1)).toEqual({
          method: 'POST',
          url: `${apiUrl}/v1/workspaces/workspace-1/tasks/task-1/agent`,
          body: { loop: 'build' }
        })
        expect(yield* logged).toContain('Started Run run-1 of build for KIT-7')
      })
    )
  )

  it.live('refuses --fresh, which assigning cannot take, and points to run start', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi(routes)

        const message = yield* failureMessage(
          kitman(['task', 'assign', 'KIT-7', '--loop', 'build', '--fresh'], api.fetch)
        )

        expect(message).toContain('kitman run start build <task> --fresh')
        expect(api.requests.some(request => request.method === 'POST')).toBe(false)
      })
    )
  )

  it.live('prints the started Run as JSON with --json', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        yield* kitman(['task', 'assign', 'KIT-7', '--loop', 'build', '--json'], fakeApi(routes).fetch)

        expect(decodeJsonStringSync(yield* logged)).toMatchObject({ run: { id: 'run-1' } })
      })
    )
  )

  it.live("refuses a Loop the Task's Team does not have, naming the Loops it has, and starts nothing", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi(routes)

        const message = yield* failureMessage(kitman(['task', 'assign', 'KIT-7', '--loop', 'deploy'], api.fetch))

        expect(message).toContain('deploy')
        expect(message).toContain('build, research')
        expect(api.requests.some(request => request.method === 'POST')).toBe(false)
      })
    )
  )

  it.live('sets the assignee to the person named by email, name or id', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        for (const person of ['ada@example.com', 'ada lovelace', 'ada']) {
          const api = fakeApi(routes)

          yield* kitman(['task', 'assign', 'KIT-7', '--to', person], api.fetch)

          expect(api.requests.at(-1)).toEqual({
            method: 'PUT',
            url: `${apiUrl}/v1/workspaces/workspace-1/tasks/task-1/assignee`,
            body: { assigneeId: 'ada' }
          })
        }

        expect(yield* logged).toContain('Assigned KIT-7 to Ada Lovelace')
      })
    )
  )

  it.live('refuses a person who is not in the Workspace', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi(routes)

        const message = yield* failureMessage(kitman(['task', 'assign', 'KIT-7', '--to', 'eve'], api.fetch))

        expect(message).toContain('eve')
        expect(api.requests.some(request => request.method === 'PUT')).toBe(false)
      })
    )
  )
})

const runFile = (fields: { readonly id: string; readonly name: string; readonly sha256: string }) => ({
  runId: 'run-1',
  step: 'screenshots',
  madeBy: 'program',
  kind: 'image',
  contentType: 'image/png',
  byteSize: 5,
  status: 'available',
  createdAt: '2026-10-25T00:00:00.000Z',
  ...fields
})

// The SHA-256 of "hello".
const helloDigest = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'

describe('kitman task mission', () => {
  const task = {
    id: 'task-1',
    key: 'KIT-7',
    workspaceId: 'workspace-1',
    team: { id: 'team-1', key: 'KIT', name: 'Kitman' },
    number: 7,
    title: 'Login fails',
    acceptanceCriteria: [],
    state: { id: 'todo', name: 'Todo', category: 'unstarted', position: 1, color: '#94a3b8', agentPickup: false },
    priority: 'none',
    creator: { type: 'human', id: 'bob' },
    origin: { kind: 'manual' },
    teamId: 'team-1',
    labels: [],
    type: { id: 'type-bug', name: 'Bug', color: '#eb5757', outcome: 'bug', defaultLoop: 'build' },
    sortKey: '0000000007',
    createdAt: '2026-10-09T00:00:00.000Z',
    updatedAt: '2026-10-09T00:00:00.000Z',
    revision: 1
  }

  const routes = {
    'GET /v1/workspaces/workspace-1/tasks/KIT-7': () => Response.json(task),
    'GET /v1/workspaces/workspace-1/missions': () =>
      Response.json({ items: [{ id: 'mission-1', name: '0.11.0 - Loop stability' }] }),
    'POST /v1/workspaces/workspace-1/tasks/batch': () => Response.json({ items: [task] })
  }

  it.live('moves the Task into the Mission named, by name or id', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi(routes)

        yield* kitman(['task', 'mission', 'KIT-7', '0.11.0 - loop stability'], api.fetch)
        yield* kitman(['task', 'mission', 'KIT-7', 'mission-1'], api.fetch)

        const batches = api.requests.filter(request => request.method === 'POST')

        expect(batches.map(request => request.body)).toEqual([
          { taskIds: ['task-1'], command: { kind: 'setMission', missionId: 'mission-1' } },
          { taskIds: ['task-1'], command: { kind: 'setMission', missionId: 'mission-1' } }
        ])
        expect(yield* logged).toContain('Moved KIT-7 into Mission 0.11.0 - Loop stability')
      })
    )
  )

  it.live('takes the Task out of its Mission with none', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi(routes)

        yield* kitman(['task', 'mission', 'KIT-7', 'none'], api.fetch)

        expect(api.requests.at(-1)).toEqual({
          method: 'POST',
          url: `${apiUrl}/v1/workspaces/workspace-1/tasks/batch`,
          body: { taskIds: ['task-1'], command: { kind: 'setMission' } }
        })
        expect(yield* logged).toContain('Took KIT-7 out of its Mission')
      })
    )
  )

  it.live('refuses a Mission the Workspace does not have, and moves nothing', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi(routes)

        expect(yield* failureMessage(kitman(['task', 'mission', 'KIT-7', 'Nowhere'], api.fetch))).toContain(
          'No Mission named Nowhere'
        )
        expect(api.requests.some(request => request.method === 'POST')).toBe(false)
      })
    )
  )
})

describe('kitman run files', () => {
  it.live(
    'prints each file with its maker, kind, size and status, and a refused one with why, in the shared words',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn

          const api = fakeApi({
            'GET /v1/runs/run-1/files': () =>
              Response.json({
                files: [
                  runFile({ id: 'file-1', name: 'after.png', sha256: helloDigest }),
                  {
                    ...runFile({ id: 'file-2', name: 'trace.json', sha256: 'b'.repeat(64) }),
                    status: 'refused',
                    reason: 'type'
                  },
                  {
                    ...runFile({ id: 'file-3', name: 'run.webm', sha256: 'c'.repeat(64) }),
                    byteSize: 3 * 1024 ** 3,
                    status: 'refused',
                    reason: 'too_large',
                    limit: 2 * 1024 ** 3,
                    actual: 3 * 1024 ** 3
                  },
                  { ...runFile({ id: 'file-4', name: 'test.log', sha256: helloDigest }), verificationAttempt: 2 }
                ]
              })
          })

          yield* kitman(['run', 'files', 'run-1', '--step', 'screenshots'], api.fetch)

          expect(api.requests.map(request => request.url)).toEqual([`${apiUrl}/v1/runs/run-1/files?step=screenshots`])
          expect(yield* logged).toContain('file-1  after.png  program  image  5 B  available')
          expect(yield* logged).toContain(
            'file-2  trace.json  program  image  5 B  refused: Kitman keeps images, videos, HTML, text, logs, PDFs and archives as Run Files; return structured data in an Output or an artifact'
          )
          expect(yield* logged).toContain(
            'file-3  run.webm  program  image  3.0 GiB  refused: Over 2 GiB per file: 3 GiB'
          )
          expect(yield* logged).toContain('file-4  test.log  try 2  program  image  5 B  available')
        })
      )
  )
})

describe('kitman run file get', () => {
  const fileApi = (sha256: string, name = 'after.png') =>
    fakeApi({
      'GET /v1/runs/run-1/files': () => Response.json({ files: [runFile({ id: 'file-1', name, sha256 })] }),
      'POST /v1/runs/run-1/files/urls': () =>
        Response.json({
          urls: [
            { id: 'file-1', url: 'https://storage.kitman.test/kitman/file-1', expiresAt: '2026-10-25T00:15:00.000Z' }
          ]
        }),
      'GET /kitman/file-1': () => new Response('hello')
    })

  it.live('writes a download whose SHA-256 matches the record', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* loggedIn
        const out = join(root, 'after.png')
        const api = fileApi(helloDigest)

        yield* kitman(['run', 'file', 'get', 'run-1', 'file-1', '--out', out], api.fetch)

        expect(api.requests[1]).toMatchObject({ method: 'POST', body: { ids: ['file-1'], use: 'download' } })
        expect(yield* readText(out)).toBe('hello')
      })
    )
  )

  it.live('writes the text of a file Kitman stored as zstd, having checked the stored bytes', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* loggedIn
        const out = join(root, 'platform-quality.log')
        const content = '@kitman/web:test > test | ✓ src/run-files.test.ts (12 tests)\n'

        const frames = yield* Stream.runCollect(
          makeCompression().zstd.compressFramed({ frameBytes: 16 })(Stream.make(new TextEncoder().encode(content)))
        )

        const stored = new Uint8Array(
          yield* Effect.promise(() => new Blob(frames.map(frame => frame.slice())).arrayBuffer())
        )

        const api = fakeApi({
          'GET /v1/runs/run-1/files': () =>
            Response.json({
              files: [
                {
                  ...runFile({ id: 'file-1', name: 'platform-quality.log', sha256: digestSha256(stored, 'hex') }),
                  encoding: 'zstd',
                  contentBytes: new TextEncoder().encode(content).byteLength
                }
              ]
            }),
          'POST /v1/runs/run-1/files/urls': () =>
            Response.json({
              urls: [
                {
                  id: 'file-1',
                  url: 'https://storage.kitman.test/kitman/file-1',
                  expiresAt: '2026-10-25T00:15:00.000Z'
                }
              ]
            }),
          'GET /kitman/file-1': () => new Response(stored)
        })

        yield* kitman(['run', 'file', 'get', 'run-1', 'file-1', '--out', out], api.fetch)

        expect(yield* readText(out)).toBe(content)
        expect(yield* exists(`${out}.zst`)).toBe(false)
      })
    )
  )

  it.live("keeps a download without --out in the working directory, whatever path the file's name holds", () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* loggedIn
        const work = join(root, 'work')
        yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.makeDirectory(work))
        yield* chdirScoped(work)

        yield* kitman(['run', 'file', 'get', 'run-1', 'file-1'], fileApi(helloDigest, '../escape.txt').fetch)

        expect(yield* exists(join(root, 'escape.txt'))).toBe(false)
        expect(yield* readText(join(work, 'escape.txt'))).toBe('hello')
      })
    )
  )

  it.live("refuses to keep a download whose SHA-256 differs from the record's", () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* loggedIn
        const out = join(root, 'after.png')

        const message = yield* failureMessage(
          kitman(['run', 'file', 'get', 'run-1', 'file-1', '--out', out], fileApi('c'.repeat(64)).fetch)
        )

        expect(message).toContain('SHA-256')
        expect(yield* exists(out)).toBe(false)
        expect(yield* exists(`${out}.partial`)).toBe(false)
      })
    )
  )

  it.live("pads parallel commands' prefixes again when --align is passed to kitman run file get", () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* loggedIn
        const out = join(root, 'aligned.log')
        const normalized = 'bun run a      | ok\nbun run test:b | ok\nbun run a | done\nbun run test:b | done\n'
        const encoded = new TextEncoder().encode(normalized)

        const api = fakeApi({
          'GET /v1/runs/run-1/files': () =>
            Response.json({
              files: [runFile({ id: 'file-1', name: 'platform-quality.log', sha256: digestSha256(encoded, 'hex') })]
            }),
          'POST /v1/runs/run-1/files/urls': () =>
            Response.json({
              urls: [
                {
                  id: 'file-1',
                  url: 'https://storage.kitman.test/kitman/file-1',
                  expiresAt: '2026-10-25T00:15:00.000Z'
                }
              ]
            }),
          'GET /kitman/file-1': () => new Response(encoded)
        })

        yield* kitman(['run', 'file', 'get', 'run-1', 'file-1', '--out', out, '--align'], api.fetch)

        expect(yield* readText(out)).toBe(
          'bun run a      | ok\nbun run test:b | ok\nbun run a      | done\nbun run test:b | done\n'
        )
      })
    )
  )
})

describe('kitman run file read, search, and test-failures', () => {
  it.live('aligns a read from inside a log with the prefixes its start printed', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const head = 'bun run a      | ok\nbun run test:b | ok\n'
        const tail = 'bun run a | done\nbun run test:b | done\n'
        const offset = new TextEncoder().encode(head).byteLength
        const file = runFile({ id: 'file-1', name: 'platform-quality.log', sha256: helloDigest })

        const api = fakeApi({
          'GET /v1/runs/run-1/files/file-1/text': () =>
            new URL(api.requests.at(-1)?.url ?? apiUrl).searchParams.get('offset') === '0'
              ? Response.json({ file, offset: 0, end: offset, text: head })
              : Response.json({ file, offset, end: offset + tail.length, text: tail })
        })

        yield* kitman(['run', 'file', 'read', 'run-1', 'file-1', '--offset', String(offset), '--align'], api.fetch)

        expect(api.requests.map(request => new URL(request.url).search)).toEqual([
          `?offset=${offset}`,
          `?offset=0&length=${offset}`
        ])
        expect(yield* logged).toContain('bun run a      | done')
      })
    )
  )

  it.live('reads a Run File at an offset and length through Kitman', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/files/file-1/text': () =>
            Response.json({
              file: runFile({ id: 'file-1', name: 'platform-quality.log', sha256: helloDigest }),
              offset: 128,
              end: 170,
              text: '@kitman/core:test > a | slice\n'
            })
        })

        yield* kitman(['run', 'file', 'read', 'run-1', 'file-1', '--offset', '128', '--length', '512'], api.fetch)

        expect(api.requests[0]?.url).toBe(`${apiUrl}/v1/runs/run-1/files/file-1/text?offset=128&length=512`)
        expect(yield* logged).toContain('@kitman/core:test > a | slice')
      })
    )
  )

  it.live('searches Run Files across Runs with regex and filters, printing file, line, and link', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/run-files/search': () =>
            Response.json({
              matches: [
                {
                  file: {
                    id: 'file-1',
                    runId: 'run-1',
                    name: 'platform-quality.log',
                    step: 'verify:1',
                    verificationAttempt: 2,
                    madeBy: 'check',
                    contentType: 'text/x-log',
                    byteSize: 1024,
                    createdAt: '2026-12-18T10:00:00.000Z'
                  },
                  run: { id: 'run-1', loopId: 'build', status: 'completed', taskKey: 'KIT-1004' },
                  check: { name: 'platform:quality', status: 'failed', evidenceId: 'ev-1' },
                  lineNumber: 77,
                  byteOffset: 4096,
                  line: 'FAIL: timeout waiting for server',
                  link: '/runs/run-1?tab=files&file=file-1&line=77&offset=4096'
                }
              ],
              filesScanned: 4,
              hasMore: false
            })
        })

        yield* kitman(
          [
            'run',
            'file',
            'search',
            'timeout.*',
            '--regex',
            '--task',
            'KIT-1004',
            '--check',
            'platform:quality',
            '--status',
            'failed',
            '--limit',
            '250'
          ],
          api.fetch
        )

        const url = new URL(api.requests[0]?.url ?? 'https://invalid.test')

        expect(url.pathname).toBe('/v1/workspaces/workspace-1/run-files/search')
        expect(url.searchParams.get('q')).toBe('timeout.*')
        expect(url.searchParams.get('mode')).toBe('regex')
        expect(url.searchParams.get('task')).toBe('KIT-1004')
        expect(url.searchParams.get('check')).toBe('platform:quality')
        expect(url.searchParams.get('status')).toBe('failed')
        expect(url.searchParams.get('limit')).toBe('250')

        const out = yield* logged

        expect(out).toContain('platform-quality.log:77  try 2  ')
        expect(out).toContain('FAIL: timeout waiting for server')
        expect(out).toContain('/runs/run-1?tab=files&file=file-1&line=77&offset=4096')
      })
    )
  )

  it.live('lists aggregated check test failures across Runs', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/checks/test-failures': () =>
            Response.json({
              failures: [
                {
                  testName: 'storage > frees expired bytes',
                  checkName: 'test',
                  failureCount: 5,
                  runCount: 3,
                  firstFailedAt: '2026-12-14T10:00:00.000Z',
                  lastFailedAt: '2026-12-18T10:00:00.000Z',
                  latestRunId: 'run-5',
                  latestLink: '/runs/run-5?tab=files&file=junit-5',
                  recent: []
                }
              ],
              totalRuns: 3
            })
        })

        yield* kitman(['run', 'test-failures', '--task', 'KIT-1004', '--check', 'test', '--limit', '20'], api.fetch)

        const url = new URL(api.requests[0]?.url ?? 'https://invalid.test')

        expect(url.pathname).toBe('/v1/workspaces/workspace-1/checks/test-failures')
        expect(url.searchParams.get('task')).toBe('KIT-1004')
        expect(url.searchParams.get('check')).toBe('test')
        expect(url.searchParams.get('limit')).toBe('20')

        const out = yield* logged

        expect(out).toContain('storage > frees expired bytes')
        expect(out).toContain('5 failures (3 runs)')
        expect(out).toContain('since 2026-12-14T10:00:00.000Z')
      })
    )
  )
})
