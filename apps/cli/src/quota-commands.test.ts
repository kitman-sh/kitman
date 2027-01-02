import { describe, expect, it } from '@effect/vitest'
import type { QuotaView } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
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

describe('kitman quota command (AC4)', () => {
  it('documents kitman quota in help text', () => {
    const help = commandHelp(['quota', '--help'])

    expect(help).toBeDefined()
    expect(help).toContain('kitman quota')
    expect(help).toContain('--harness')
  })

  it.effect('prints rows for kitman quota --harness antigravity', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const seenQueries: string[] = []

        const payload: QuotaView = {
          workspaceId: 'ws-2',
          accountGrouping: 'per Runner',
          accountIdentity: 'unavailable',
          items: [
            {
              runnerId: 'r-1',
              runnerName: 'alpha-box',
              harness: 'antigravity',
              model: 'gemini-4-neon',
              account: { label: 'per Runner', identity: 'unavailable' },
              currentHold: {
                harness: 'antigravity',
                model: 'gemini-4-neon',
                reason: 'out_of_quota',
                until: '2027-01-09T12:00:00.000Z',
                quotaResetsAt: '2027-01-09T12:00:00.000Z'
              },
              recentResets: [
                {
                  id: 'hre-1',
                  runnerId: 'r-1',
                  harness: 'antigravity',
                  model: 'gemini-4-neon',
                  reason: 'out_of_quota',
                  reportedResetAt: '2027-01-09T12:00:00.000Z',
                  reportedAt: '2027-01-02T11:00:00.000Z',
                  attemptId: 'att-1'
                }
              ],
              estimatedWindow: {
                lengthMs: 7 * 24 * 60 * 60 * 1000,
                label: 'estimated',
                gapCount: 1
              },
              usageSinceLastReset: {
                inputTokens: 300,
                outputTokens: 100,
                cachedTokens: 0,
                totalTokens: 400,
                priceUsd: 0.1234,
                pricedAttempts: 1,
                unpricedAttempts: 0,
                attemptCount: 1
              }
            }
          ]
        }

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())

          if (url.pathname === '/v1/workspaces/ws-2/quota' && (init?.method ?? 'GET') === 'GET') {
            seenQueries.push(url.search)

            return Response.json(payload)
          }

          return new Response(null, { status: 404 })
        })

        yield* kitman(['quota', '--harness', 'antigravity'], fetch)
        const lines = yield* loggedLines
        const output = lines.join('\n')

        expect(seenQueries).toEqual(['?harness=antigravity'])
        expect(output).toContain('alpha-box')
        expect(output).toContain('per Runner')
        expect(output).toContain('unavailable')
        expect(output).toContain('antigravity')
        expect(output).toContain('gemini-4-neon')
        expect(output).toContain('2027-01-09T12:00:00.000Z')
        expect(output).toContain('7d estimated')
        expect(output).toContain('400')
        expect(output).toContain('$0.1234')

        yield* kitman(['quota', '--harness', 'antigravity', '--json'], fetch)
        const jsonLines = (yield* loggedLines).slice(lines.length)

        expect(decodeJsonStringSync(jsonLines.join('\n'))).toEqual(payload)
      })
    )
  )
})
