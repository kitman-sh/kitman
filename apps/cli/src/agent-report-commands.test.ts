import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, logged, loggedLines, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const report = {
  since: '2026-12-01T00:00:00.000Z',
  agent: 'reviewer',
  by: ['model'],
  groups: [
    {
      key: { model: 'claude-opus-5-5' },
      attempts: 1,
      served: 1,
      failed: 0,
      failedByReason: {},
      tokens: { input: 1200, output: 300, cached: 400, reported: 1, unknown: 0 },
      latency: { medianMs: 12000, p90Ms: 12000, reported: 1, unknown: 0 },
      reportedModels: ['claude-opus-5-5-20261201'],
      findingFates: { fixed: 1 }
    },
    {
      key: { model: 'gpt-6.2-sol' },
      attempts: 1,
      served: 0,
      failed: 1,
      failedByReason: { out_of_quota: 1 },
      tokens: { reported: 0, unknown: 1 },
      latency: { reported: 0, unknown: 1 },
      reportedModels: [],
      findingFates: {}
    }
  ],
  steps: [
    {
      key: { model: 'gpt-6.2-sol' },
      steps: 1,
      servedSteps: 1,
      fallenBackSteps: 1,
      fallbackUnknownSteps: 0,
      fallbackRate: 1,
      attemptsToServe: { median: 2, p90: 2, mean: 2, reported: 1 },
      skipsByReason: { out_of_quota: 1 }
    }
  ]
}

const fakeApi = () => {
  const requests: string[] = []

  const fetch = fakeFetch(requested => {
    requests.push(requested)
    const url = new URL(requested)

    if (url.pathname === '/v1/workspaces/workspace-1/agents/report') return Response.json(report)

    return new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('agent report CLI command', () => {
  it.live('prints one row per model and then Step measures', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['agent', 'report', 'reviewer', '--since', '2026-12-01', '--by', 'model'], api.fetch)

        const lines = yield* loggedLines
        expect(api.requests).toEqual([
          `${apiUrl}/v1/workspaces/workspace-1/agents/report?since=2026-12-01T00%3A00%3A00.000Z&agent=reviewer&by=model`
        ])

        const opusRow = lines.find(line => line.startsWith('model=claude-opus-5-5  '))
        const solRow = lines.find(line => line.startsWith('model=gpt-6.2-sol  '))
        const stepsIndex = lines.indexOf('Steps:')
        const solStepRow = lines.slice(stepsIndex + 1).find(line => line.startsWith('model=gpt-6.2-sol  '))

        expect(opusRow).toContain('attempts 1')
        expect(opusRow).toContain('served 1')
        expect(opusRow).toContain('reported claude-opus-5-5-20261201')
        expect(opusRow).toContain('findings fixed=1')
        expect(solRow).toContain('failed 1 (out_of_quota=1)')
        expect(solRow).toContain('tokens unknown')
        expect(solRow).toContain('latency unknown')
        expect(stepsIndex).toBeGreaterThan(0)
        expect(solStepRow).toContain('fallback 100% (1/1)')
        expect(solStepRow).toContain('attemptsToServe p50=2 p90=2')
        expect(solStepRow).toContain('skips out_of_quota=1')
      })
    )
  )

  it.live('prints raw JSON with --json and forwards optional filters', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(
          [
            'agent',
            'report',
            'reviewer',
            '--exact',
            '--loop',
            'review',
            '--team',
            'ENG',
            '--since',
            '2026-12-01',
            '--until',
            '2026-12-15',
            '--by',
            'harness,model',
            '--json'
          ],
          api.fetch
        )

        const out = yield* logged
        const request = new URL(api.requests[0] ?? '')
        expect(request.pathname).toBe('/v1/workspaces/workspace-1/agents/report')
        expect(request.searchParams.get('teamId')).toBe('ENG')
        expect(request.searchParams.get('agent')).toBe('reviewer')
        expect(request.searchParams.get('exact')).toBe('true')
        expect(request.searchParams.get('loop')).toBe('review')
        expect(request.searchParams.get('since')).toBe('2026-12-01T00:00:00.000Z')
        expect(request.searchParams.get('until')).toBe('2026-12-15T00:00:00.000Z')
        expect(request.searchParams.get('by')).toBe('harness,model')
        expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(out)).toEqual(report)
      })
    )
  )

  it.live('refuses a call without --since or with an unknown --by dimension', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        const missingSince = yield* failureMessage(kitman(['agent', 'report', 'reviewer'], api.fetch))
        expect(missingSince).toContain('requires --since <time>')

        const badBy = yield* failureMessage(
          kitman(['agent', 'report', 'reviewer', '--since', '2026-12-01', '--by', 'model,bogus'], api.fetch)
        )

        expect(badBy).toContain('Unknown --by dimension "bogus"')
        expect(api.requests).toEqual([])
      })
    )
  )
})
