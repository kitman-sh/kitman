import { describe, expect, it } from '@effect/vitest'
import type { Budget, BudgetRevision } from '@kitman/core'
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

describe('kitman budget commands', () => {
  it('documents budget commands in help text', () => {
    const help = commandHelp(['budget', '--help'])

    expect(help).toBeDefined()
    expect(help).toContain('kitman budget list')
    expect(help).toContain('kitman budget set')
    expect(help).toContain('kitman budget delete')
    expect(help).toContain('kitman budget history')
  })

  it.effect('round-trips kitman budget set, list, show, history, and delete (AC #4)', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const stored = new Map<string, Budget>()
        const revisions = new Map<string, BudgetRevision[]>()
        const putPayloads: RuntimeType.JsonObject[] = []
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

          if (url.pathname === '/v1/workspaces/ws-2/budgets' && method === 'GET') {
            return Response.json({
              workspaceId: 'ws-2',
              items: [...stored.values()]
            })
          }

          const budgetMatch = /^\/v1\/workspaces\/ws-2\/budgets\/([^/]+)$/u.exec(url.pathname)

          if (budgetMatch !== null) {
            const name = decodeURIComponent(budgetMatch[1] ?? '')

            if (method === 'PUT') {
              putContentTypes.push(new Headers(init?.headers).get('content-type'))
              const raw = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : {}
              const body = RuntimeType.isJsonObject(raw) ? raw : {}

              putPayloads.push(body)
              const prev = stored.get(name)
              const nextRev = (prev?.revision ?? 0) + 1
              const amountUsd = RuntimeType.isNumber(body.amountUsd) ? body.amountUsd : 0
              const period = body.period === 'week' || body.period === 'month' ? body.period : 'day'

              const match = RuntimeType.isJsonObject(body.match)
                ? {
                    ...(RuntimeType.isString(body.match.agent) ? { agent: body.match.agent } : undefined),
                    ...(body.match.exact === true ? { exact: true } : undefined),
                    ...(RuntimeType.isString(body.match.loop) ? { loop: body.match.loop } : undefined)
                  }
                : undefined

              const budget: Budget = {
                id: `b-${name}`,
                owner: {
                  workspaceId: 'ws-2',
                  ...(RuntimeType.isString(body.teamId) ? { teamId: body.teamId } : undefined)
                },
                name,
                amountUsd,
                period,
                ...(match === undefined ? undefined : { match }),
                revision: nextRev,
                status: {
                  periodStart: '2027-01-06T00:00:00.000Z',
                  periodEnd: '2027-01-07T00:00:00.000Z',
                  spentUsd: 0,
                  remainingUsd: amountUsd,
                  spentShare: 0,
                  complete: true,
                  unpriced: 0,
                  priced: 0
                },
                createdBy: 'user-1',
                createdAt: '2027-01-06T10:00:00.000Z',
                updatedAt: '2027-01-06T10:00:00.000Z'
              }

              stored.set(name, budget)
              const list = revisions.get(name) ?? []

              list.push({
                id: `rev-${nextRev}`,
                budgetId: budget.id,
                owner: budget.owner,
                name,
                revision: nextRev,
                action: prev === undefined ? 'created' : 'updated',
                amountUsd,
                period,
                ...(match === undefined ? undefined : { match }),
                createdBy: 'user-1',
                createdAt: '2027-01-06T10:00:00.000Z'
              })
              revisions.set(name, list)

              return Response.json(budget)
            }

            if (method === 'GET') {
              const budget = stored.get(name)

              return budget === undefined ? new Response('Not found', { status: 404 }) : Response.json(budget)
            }

            if (method === 'DELETE') {
              const budget = stored.get(name)

              if (budget === undefined) return new Response('Not found', { status: 404 })
              stored.delete(name)

              return Response.json({
                id: budget.id,
                owner: budget.owner,
                name,
                revision: budget.revision + 1,
                deleted: true,
                createdBy: 'user-1',
                createdAt: '2027-01-06T11:00:00.000Z'
              })
            }
          }

          const historyMatch = /^\/v1\/workspaces\/ws-2\/budgets\/([^/]+)\/history$/u.exec(url.pathname)

          if (historyMatch !== null && method === 'GET') {
            const name = decodeURIComponent(historyMatch[1] ?? '')

            return Response.json({
              budgetId: `b-${name}`,
              owner: { workspaceId: 'ws-2' },
              name,
              deleted: !stored.has(name),
              items: revisions.get(name) ?? []
            })
          }

          return new Response(`Unexpected ${method} ${url.pathname}`, { status: 404 })
        })

        // Round-trip set
        yield* kitman(
          [
            'budget',
            'set',
            'daily-build',
            '--amount',
            '25',
            '--period',
            'day',
            '--agent',
            'coder',
            '--exact',
            '--loop',
            'build',
            '--team',
            'backend'
          ],
          fetch
        )
        expect(putContentTypes).toEqual(['application/json'])
        expect(putPayloads[0]).toEqual({
          teamId: 'team-be',
          amountUsd: 25,
          period: 'day',
          match: { agent: 'coder', exact: true, loop: 'build' }
        })

        // List & show & history & delete
        yield* kitman(['budget', 'list'], fetch)
        const listOut = yield* loggedLines

        expect(listOut.join('\n')).toContain('daily-build')
        expect(listOut.join('\n')).toContain('$25.00')

        yield* kitman(['budget', 'show', 'daily-build'], fetch)
        const showOut = yield* loggedLines

        expect(showOut.join('\n')).toContain('complete')

        yield* kitman(['budget', 'history', 'daily-build'], fetch)
        const histOut = yield* loggedLines

        expect(histOut.join('\n')).toContain('created')

        yield* kitman(['budget', 'delete', 'daily-build'], fetch)
        const delOut = yield* loggedLines

        expect(delOut.join('\n')).toContain('Deleted budget "daily-build"')

        // Invalid amount rejected locally
        const zeroExit = yield* Effect.exit(kitman(['budget', 'set', 'bad', '--amount', '0', '--period', 'day'], fetch))

        expect(zeroExit._tag).toBe('Failure')

        const badPeriodExit = yield* Effect.exit(
          kitman(['budget', 'set', 'bad', '--amount', '10', '--period', 'year'], fetch)
        )

        expect(badPeriodExit._tag).toBe('Failure')
      })
    )
  )
})
