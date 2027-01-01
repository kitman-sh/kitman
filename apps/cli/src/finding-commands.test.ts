import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const findings = {
  items: [
    {
      reviewLineage: 'cr-1',
      findingId: 'src/app.ts:42',
      reviewRunId: 'run-1',
      changeRequestId: 'cr-1',
      raisedBy: ['att-1', 'att-2'],
      seats: ['code-review', 'quality'],
      severity: 'major',
      blocking: true,
      fate: 'open',
      fateHistory: [{ fate: 'open', at: '2026-12-30T10:00:00.000Z', source: 'run-1' }]
    }
  ]
}

const fakeApi = () => {
  const requests: string[] = []

  const fetch = fakeFetch(requested => {
    requests.push(requested)
    const url = new URL(requested)

    if (url.pathname === '/v1/findings') return Response.json(findings)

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

describe('finding CLI command', () => {
  it.live('prints findings with fates and raising attempts for --change-request', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['finding', 'list', '--change-request', 'cr-1'], api.fetch)

        const out = yield* logged
        expect(api.requests).toEqual([`${apiUrl}/v1/findings?changeRequestId=cr-1`])
        expect(out).toContain('src/app.ts:42')
        expect(out).toContain('open')
        expect(out).toContain('att-1,att-2')
        expect(out).toContain('code-review,quality')
      })
    )
  )

  it.live('supports --run and --json and requires exactly one selector', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['finding', 'list', '--run', 'run-1', '--json'], api.fetch)

        const out = yield* logged
        expect(api.requests).toEqual([`${apiUrl}/v1/findings?runId=run-1`])
        expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(out)).toEqual(findings)

        const missing = yield* failureMessage(kitman(['finding', 'list'], api.fetch))
        expect(missing).toContain('Usage: kitman finding list --run <run> | --change-request <cr> [--json]')

        const both = yield* failureMessage(
          kitman(['finding', 'list', '--run', 'run-1', '--change-request', 'cr-1'], api.fetch)
        )

        expect(both).toContain('Usage: kitman finding list --run <run> | --change-request <cr> [--json]')
      })
    )
  )
})
