import { describe, expect, it } from '@effect/vitest'
import { MODEL_PRICE_CATALOGUE_VERSION, type ModelPriceOverrideRevision } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { commandHelp } from './command-help'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, fakeFetch, loggedLines, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'ws-2' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman price commands', () => {
  it('documents price commands in help text', () => {
    const help = commandHelp(['price', '--help'])

    expect(help).toBeDefined()
    expect(help).toContain('kitman price list')
    expect(help).toContain('kitman price set')
    expect(help).toContain('kitman price history')
  })

  it.effect('round-trips kitman price list, set (including 0 and partial fields), and history (AC #7)', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const revisions: ModelPriceOverrideRevision[] = []
        const listHarnessParams: (string | null)[] = []
        const putContentTypes: (string | null)[] = []

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'

          if (url.pathname === '/v1/workspaces/ws-2/teams' && method === 'GET') {
            return Response.json({
              items: [
                {
                  id: 'team-be',
                  key: 'BACKEND',
                  name: 'backend',
                  organizationId: 'ws-2',
                  visibility: 'workspace',
                  createdAt: '2027-01-02T00:00:00.000Z'
                }
              ]
            })
          }

          if (url.pathname === '/v1/workspaces/ws-2/prices' && method === 'GET') {
            listHarnessParams.push(url.searchParams.get('harness'))

            return Response.json({
              workspaceId: 'ws-2',
              catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION,
              items: [
                {
                  id: 'antigravity/gemini-4-neon',
                  harness: 'antigravity',
                  model: 'gemini-4-neon',
                  aliases: ['gemini-4-neon-high'],
                  contextWindow: 1_000_000,
                  asOf: '2027-01-02',
                  source: 'https://ai.google.dev/gemini-api/docs/pricing',
                  catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION,
                  effective: {
                    input: { usdPerMillion: 2, layer: 'catalogue', catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION },
                    output: { usdPerMillion: 12, layer: 'catalogue', catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION },
                    cache: { usdPerMillion: 0.2, layer: 'catalogue', catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION }
                  },
                  hasOverrides: false
                }
              ]
            })
          }

          if (url.pathname === '/v1/workspaces/ws-2/prices/gemini-4-neon' && method === 'PUT') {
            putContentTypes.push(new Headers(init?.headers).get('content-type'))
            const raw = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : {}
            const body = RuntimeType.isJsonObject(raw) ? raw : {}

            const rev: ModelPriceOverrideRevision = {
              id: `rev-${revisions.length + 1}`,
              overrideId: 'ovr-1',
              owner: {
                workspaceId: 'ws-2',
                ...(RuntimeType.isString(body.teamId) ? { teamId: body.teamId } : undefined)
              },
              ...(RuntimeType.isString(body.profile) ? { profileName: body.profile } : undefined),
              model: 'gemini-4-neon',
              prices: {
                ...(RuntimeType.isNumber(body.input) ? { input: body.input } : undefined),
                ...(RuntimeType.isNumber(body.output) ? { output: body.output } : undefined),
                ...(RuntimeType.isNumber(body.cache) ? { cache: body.cache } : undefined)
              },
              revision: revisions.length + 1,
              createdBy: 'user-1',
              createdAt: '2027-01-02T10:00:00.000Z'
            }

            revisions.push(rev)

            return Response.json({
              workspaceId: 'ws-2',
              ...(RuntimeType.isString(body.teamId) ? { teamId: body.teamId } : undefined),
              model: 'gemini-4-neon',
              canonicalModel: 'gemini-4-neon',
              catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION,
              effective: {
                input:
                  rev.prices.input === undefined
                    ? { usdPerMillion: 2, layer: 'catalogue', catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION }
                    : { usdPerMillion: rev.prices.input, layer: 'team_model', overrideRevisionId: rev.id },
                output:
                  rev.prices.output === undefined
                    ? { usdPerMillion: 12, layer: 'catalogue', catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION }
                    : { usdPerMillion: rev.prices.output, layer: 'team_model', overrideRevisionId: rev.id },
                cache:
                  rev.prices.cache === undefined
                    ? { usdPerMillion: 0.2, layer: 'catalogue', catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION }
                    : { usdPerMillion: rev.prices.cache, layer: 'team_model', overrideRevisionId: rev.id }
              },
              overrides: []
            })
          }

          if (url.pathname === '/v1/workspaces/ws-2/prices/gemini-4-neon/history' && method === 'GET') {
            return Response.json({
              workspaceId: 'ws-2',
              model: 'gemini-4-neon',
              canonicalModel: 'gemini-4-neon',
              items: revisions
            })
          }

          return new Response(null, { status: 404 })
        })

        yield* kitman(['price', 'list', '--harness', 'antigravity'], fetch)
        const listLines = yield* loggedLines

        expect(listHarnessParams).toEqual(['antigravity'])
        expect(listLines.join('\n')).toContain('gemini-4-neon')

        yield* kitman(['price', 'set', 'gemini-4-neon', '--input', '0', '--output', '7.5', '--team', 'backend'], fetch)
        const setLines = yield* loggedLines

        expect(setLines.join('\n')).toContain('$0/1M')
        expect(setLines.join('\n')).toContain('$7.5/1M')
        expect(setLines.join('\n')).toContain('rev-1')
        expect(putContentTypes).toEqual(['application/json'])

        yield* kitman(['price', 'history', 'gemini-4-neon'], fetch)
        const historyLines = yield* loggedLines

        expect(historyLines.join('\n')).toContain('rev-1')
        expect(historyLines.join('\n')).toContain('$7.5')

        const negExit = yield* Effect.exit(kitman(['price', 'set', 'gemini-4-neon', '--input', '-1'], fetch))

        expect(negExit._tag).toBe('Failure')
      })
    )
  )
})
