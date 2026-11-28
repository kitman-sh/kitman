import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, logged, loggedLines, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const reason = "Reading a Transcript needs access to the content of its Run's repositories"

const run = (status: string) => ({
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loopId: 'loop-1',
  resourceVersion: 1,
  status,
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-10-25T00:00:00.000Z' },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: '2026-10-25T00:00:00.000Z',
  updatedAt: '2026-10-25T00:00:00.000Z'
})

const attempt = (id: string, stepKey: string, number: number) => ({
  id,
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey,
  sequence: number,
  required: true,
  attempt: number,
  status: 'completed',
  inputManifest: { contractVersion: 'step-attempt-input.v1', items: [] },
  execution: { contractVersion: 'step-attempt-execution.v1', runtimeKind: 'herdr', metadata: {} },
  reviewEvidence: [],
  createdAt: '2026-10-25T00:00:00.000Z',
  updatedAt: '2026-10-25T00:00:00.000Z'
})

const attempts = [attempt('attempt-1', 'draft', 1), attempt('attempt-2', 'draft', 2), attempt('attempt-3', 'review', 1)]

const entry = (stepAttemptId: string, sequence: number, text: string) => ({
  stepAttemptId,
  sequence,
  event: { kind: 'message', role: 'assistant', text },
  createdAt: '2026-10-25T00:00:00.000Z'
})

type Route = (url: URL) => Response

/** A fake Kitman API answering from `routes` by method and path; it records each request's path and query. */
const fakeApi = (routes: Record<string, Route>) => {
  const requests: string[] = []

  const fetch = fakeFetch((url, init) => {
    const parsed = new URL(url)
    requests.push(`${init?.method ?? 'GET'} ${parsed.pathname}${parsed.search}`)

    return routes[`${init?.method ?? 'GET'} ${parsed.pathname}`]?.(parsed) ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const refused = () => Response.json({ error: { code: 'forbidden', message: reason } }, { status: 403 })

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

const transcriptOf = (stepAttemptId: string) => `GET /v1/runs/run-1/step-attempts/${stepAttemptId}/transcript`

describe('kitman transcript', () => {
  it.live("prints every page of the asked Step's latest attempt, or the attempt asked for", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/step-attempts': () => Response.json({ items: attempts }),
          [transcriptOf('attempt-1')]: () => Response.json({ items: [entry('attempt-1', 1, 'First try')] }),
          [transcriptOf('attempt-2')]: url =>
            Response.json(
              url.searchParams.get('after') === '1'
                ? { items: [entry('attempt-2', 2, 'Drafted it')] }
                : { items: [entry('attempt-2', 1, 'Reading the brief')], next: 1 }
            )
        })

        yield* kitman(['transcript', 'run-1', '--step', 'draft'], api.fetch)

        expect(yield* loggedLines).toEqual([
          'Step draft, attempt 2',
          '1 assistant: Reading the brief',
          '2 assistant: Drafted it'
        ])
        expect(api.requests.filter(request => request.includes('/transcript'))).toEqual([
          `${transcriptOf('attempt-2')}`,
          `${transcriptOf('attempt-2')}?after=1`
        ])

        yield* kitman(['transcript', 'run-1', '--step', 'draft', '--attempt', '1', '--json'], api.fetch)

        expect(decodeJsonStringSync((yield* loggedLines).slice(3).join('\n'))).toEqual({
          items: [
            { stepKey: 'draft', attempt: 1, stepAttemptId: 'attempt-1', entries: [entry('attempt-1', 1, 'First try')] }
          ]
        })
      })
    )
  )

  it.live('prints the reason and no entry when the Transcript is refused', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/runs/run-1/step-attempts': () => Response.json({ items: attempts }),
          [transcriptOf('attempt-3')]: refused
        })

        expect(yield* failureMessage(kitman(['transcript', 'run-1', '--step', 'review'], api.fetch))).toContain(reason)
        expect(
          yield* failureMessage(kitman(['transcript', 'run-1', '--step', 'review', '--json'], api.fetch))
        ).toContain(reason)
        expect(yield* loggedLines).toEqual([])
      })
    )
  )
})

describe('kitman run follow', () => {
  it.live('prints entries as they arrive, and exits when the Run settles', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        let polls = 0

        const api = fakeApi({
          'GET /v1/runs/run-1': () => Response.json(run(++polls < 3 ? 'running' : 'completed')),
          'GET /v1/runs/run-1/step-attempts': () => Response.json({ items: [attempt('attempt-1', 'draft', 1)] }),
          [transcriptOf('attempt-1')]: url =>
            Response.json(
              url.searchParams.get('after') === null
                ? { items: [entry('attempt-1', 1, 'Reading the brief')] }
                : url.searchParams.get('after') === '1' && polls >= 2
                  ? { items: [entry('attempt-1', 2, 'Drafted it')] }
                  : { items: [] }
            )
        })

        yield* kitman(['run', 'follow', 'run-1', '--poll-interval-ms', '1'], api.fetch)

        expect(yield* loggedLines).toEqual([
          'Run run-1: running',
          'draft #1 1 assistant: Reading the brief',
          'draft #1 2 assistant: Drafted it',
          'Run run-1: completed'
        ])

        polls = 0
        yield* kitman(['run', 'follow', 'run-1', '--poll-interval-ms', '1', '--json'], api.fetch)

        expect((yield* loggedLines).slice(4).map(line => decodeJsonStringSync(line))).toEqual([
          { run: { id: 'run-1', status: 'running' } },
          { stepKey: 'draft', attempt: 1, ...entry('attempt-1', 1, 'Reading the brief') },
          { stepKey: 'draft', attempt: 1, ...entry('attempt-1', 2, 'Drafted it') },
          { run: { id: 'run-1', status: 'completed' } }
        ])
      })
    )
  )

  it.live("prints the reason and the Run's progress, and no entry, when the Transcript is refused", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        let polls = 0

        const api = fakeApi({
          'GET /v1/runs/run-1': () => Response.json(run(++polls < 3 ? 'running' : 'completed')),
          'GET /v1/runs/run-1/step-attempts': () => Response.json({ items: [attempt('attempt-1', 'draft', 1)] }),
          [transcriptOf('attempt-1')]: refused
        })

        yield* kitman(['run', 'follow', 'run-1', '--poll-interval-ms', '1'], api.fetch)

        expect(yield* loggedLines).toEqual(['Run run-1: running', `draft #1: ${reason}`, 'Run run-1: completed'])

        polls = 0
        yield* kitman(['run', 'follow', 'run-1', '--poll-interval-ms', '1', '--json'], api.fetch)

        expect((yield* loggedLines).slice(3).map(line => decodeJsonStringSync(line))).toEqual([
          { run: { id: 'run-1', status: 'running' } },
          { stepKey: 'draft', attempt: 1, stepAttemptId: 'attempt-1', refused: reason },
          { run: { id: 'run-1', status: 'completed' } }
        ])
        expect(yield* logged).not.toContain('assistant')
      })
    )
  )
})
