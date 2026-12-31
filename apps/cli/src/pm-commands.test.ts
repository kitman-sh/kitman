import { describe, expect, it } from '@effect/vitest'
import type { JsonObject } from '@kitman/core/runtime-type'
import type { PmShow } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { pmShowLines } from './pm-commands'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const base = '/v1/workspaces/workspace-1'

type Recorded = { readonly method: string; readonly path: string; readonly body?: JsonObject }

const fakeApi = () => {
  const requests: Recorded[] = []

  const routes = new Map([
    [`GET ${base}/visions`, () => Response.json({ items: [{ id: 'vision-1', name: 'Growth' }] })],
    [`GET ${base}/missions`, () => Response.json({ items: [{ id: 'mission-1', name: 'Launch' }] })],
    [
      `GET ${base}/visions/vision-1/pm`,
      () =>
        Response.json({
          state: 'running',
          runId: 'run-pm-1',
          actions: {
            items: [
              {
                v: 1,
                at: '2026-12-10T10:05:00.000Z',
                kind: 'retried',
                subject: { type: 'run', id: 'build-1' },
                reason: 'Retried once after AgentBackendRefusal in implement',
                runId: 'run-child-1'
              },
              {
                v: 1,
                at: '2026-12-10T10:04:00.000Z',
                kind: 'retried',
                subject: { type: 'run', id: 'build-2' },
                reason: 'Retried once after ChildFailed in rallied/reviewed/review',
                failure: { runId: 'review-child-1', summary: 'The review agent submitted no Output.' },
                runId: 'run-child-1'
              }
            ],
            nextCursor: 'next-page'
          },
          spend: {
            tokens: { input: '1234567', output: '2000', cached: '0' },
            unreportedAttempts: 1,
            releasedTasks: 2,
            perTask: { input: '617283', output: '1000', cached: '0', incomplete: true }
          },
          interruptions: { asked: 4, rated: 3, mine: 2 }
        })
    ],
    [
      `GET ${base}/missions/mission-1/pm`,
      () =>
        Response.json({
          state: 'off',
          runId: null,
          actions: { items: [] },
          spend: {
            tokens: { input: '0', output: '0', cached: '0' },
            unreportedAttempts: 0,
            releasedTasks: 0,
            perTask: 'none yet'
          },
          interruptions: { asked: 0, rated: 0, mine: 0 }
        })
    ],
    [`POST ${base}/visions/vision-1/pm`, () => Response.json({ runId: 'run-pm-1', status: 'pending' })],
    [`DELETE ${base}/visions/vision-1/pm`, () => Response.json({ runId: 'run-pm-1', status: 'canceled' })],
    [`POST ${base}/visions/vision-1/pm/shape`, () => Response.json({ eventId: 'vision-shape-requested:vision-1:1' })],
    [`POST ${base}/missions/mission-1/pm`, () => Response.json({ runId: 'run-pm-2', status: 'pending' })],
    [`DELETE ${base}/missions/mission-1/pm`, () => Response.json({ runId: 'run-pm-2', status: 'canceled' })]
  ])

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const path = new URL(url).pathname
    const body = jsonBody(init)

    requests.push({ method, path, ...(body === undefined ? undefined : { body }) })

    return routes.get(`${method} ${path}`)?.() ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman pm', () => {
  it.live("turns a Vision's PM on with an idempotency key, and off", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(['pm', 'on', 'growth'], api.fetch)

        const started = api.requests.find(request => request.method === 'POST')

        expect(started).toEqual({
          method: 'POST',
          path: `${base}/visions/vision-1/pm`,
          body: { idempotencyKey: expect.any(String) }
        })
        expect(yield* logged).toContain('PM on for Vision Growth: Run run-pm-1')

        yield* kitman(['pm', 'off', 'Growth'], api.fetch)

        expect(api.requests.at(-1)).toEqual({ method: 'DELETE', path: `${base}/visions/vision-1/pm` })
        expect(yield* logged).toContain('PM off for Vision Growth: Run run-pm-1 canceled')
      })
    )
  )

  it.live("turns a standalone Mission's PM on and off", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(['pm', 'on', 'Launch'], api.fetch)
        yield* kitman(['pm', 'off', 'mission-1'], api.fetch)

        expect(
          api.requests.filter(request => request.method !== 'GET').map(request => `${request.method} ${request.path}`)
        ).toEqual([`POST ${base}/missions/mission-1/pm`, `DELETE ${base}/missions/mission-1/pm`])
      })
    )
  )

  it.live("asks a Vision's PM to shape, and refuses to for a Mission", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(['pm', 'shape', 'Growth'], api.fetch)

        expect(api.requests.at(-1)).toEqual({ method: 'POST', path: `${base}/visions/vision-1/pm/shape` })
        expect(yield* logged).toContain('Asked the PM of Vision Growth to shape')
        expect(yield* failureMessage(kitman(['pm', 'shape', 'Launch'], api.fetch))).toBe(
          "Only a Vision's PM shapes; Launch is a Mission"
        )
      })
    )
  )

  it.live("shows a Vision's PM: its state, spend per released Task marked incomplete, and its actions", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(['pm', 'show', 'Growth', '--limit', '1', '--cursor', 'page-2'], api.fetch)

        expect(api.requests.at(-1)?.path).toBe(`${base}/visions/vision-1/pm`)

        const printed = yield* logged

        for (const line of [
          'PM of Vision Growth: running (Run run-pm-1)',
          'Spend: 1,234,567 input, 2,000 output, 0 cached; incomplete: 1 Step attempt reported no tokens',
          'Tasks released while a PM was on: 2',
          'PM interruptions: 4 asked, 3 rated, 2 of 3 yours',
          'Per released Task: 617,283 input, 1,000 output, 0 cached (incomplete)',
          '  2026-12-10T10:05:00.000Z  retried  run build-1: Retried once after AgentBackendRefusal in implement',
          '  2026-12-10T10:04:00.000Z  retried  run build-2: Retried once after ChildFailed in rallied/reviewed/review',
          '    Original failure: Child Run review-child-1: The review agent submitted no Output.',
          'More: repeat this command with --cursor next-page'
        ])
          expect(printed).toContain(line)
      })
    )
  )

  it('escapes control characters in an original failure, and prints no line for an empty one', () => {
    const retried = (failure: { readonly runId?: string; readonly summary?: string }) => ({
      v: 1 as const,
      at: '2026-12-10T10:04:00.000Z',
      kind: 'retried',
      subject: { type: 'run' as const, id: 'build-2' },
      reason: 'Retried once after ChildFailed in review',
      failure,
      runId: 'run-child-1'
    })

    const lines = pmShowLines(
      { kind: 'Mission', name: 'Launch' },
      {
        state: 'running',
        runId: 'run-pm-1',
        actions: { items: [retried({ summary: 'Red \u001b[31malert\u001b[0m.' }), retried({})] },
        spend: {
          tokens: { input: '0', output: '0', cached: '0' },
          unreportedAttempts: 0,
          releasedTasks: 0,
          perTask: 'none yet'
        },
        interruptions: { asked: 0, rated: 0, mine: 0 }
      }
    )

    expect(lines.filter(line => line.includes('Original failure'))).toEqual([
      '    Original failure: Red \\u001b[31malert\\u001b[0m.'
    ])
  })

  it("prints a typed fact as a sentence, with the PM agent's own words after it", () => {
    const lines = pmShowLines(
      { kind: 'Mission', name: 'Launch' },
      {
        state: 'running',
        runId: 'run-pm-1',
        actions: {
          items: [
            {
              v: 1,
              at: '2026-12-10T10:04:00.000Z',
              kind: 'answered',
              subject: { type: 'question', id: 'question-1' },
              reason: 'Its Task needs saved carts',
              fact: { kind: 'answered', questionId: 'question-1', runId: 'build-2' },
              refs: [{ id: 'build-2', kind: 'run', name: 'Build', taskKey: 'KIT-2' }],
              runId: 'run-child-1'
            }
          ]
        },
        spend: {
          tokens: { input: '0', output: '0', cached: '0' },
          unreportedAttempts: 0,
          releasedTasks: 0,
          perTask: 'none yet'
        }
      }
    )

    expect(lines).toContain(
      '  2026-12-10T10:04:00.000Z  answered  question question-1: PM answered a question of the Build Run on KIT-2: Its Task needs saved carts'
    )
  })

  it('prints the commands that open what a sentence names, and an action from before facts as its sentence', () => {
    const lines = pmShowLines(
      { kind: 'Mission', name: 'Search' },
      {
        state: 'running',
        runId: 'run-pm-1',
        actions: {
          items: [
            {
              v: 1,
              at: '2026-12-10T10:04:00.000Z',
              kind: 'not_retried',
              subject: { type: 'run', id: 'build-1' },
              reason: '',
              fact: {
                kind: 'not_retried',
                runId: 'build-1',
                taskId: 'task-1',
                cause: { kind: 'host-failed', hostCause: 'disk_full', runnerId: 'runner-1' }
              },
              refs: [
                { id: 'build-1', kind: 'run', name: 'Build', taskKey: 'KIT-1' },
                { id: 'task-1', kind: 'task', key: 'KIT-1', name: 'Fix login' },
                { id: 'runner-1', kind: 'runner', name: 'build-box' }
              ],
              runId: 'run-child-1'
            },
            {
              v: 1,
              at: '2026-12-10T10:03:00.000Z',
              kind: 'mission_activated',
              subject: { type: 'mission', id: 'mission-1' },
              reason: '',
              fact: { kind: 'mission_activated', missionId: 'mission-1', runId: 'plan-1' },
              refs: [
                { id: 'mission-1', kind: 'mission', name: 'Search' },
                { id: 'plan-1', kind: 'run', name: null, hidden: true }
              ],
              runId: 'run-pm-1'
            },
            {
              v: 1,
              at: '2026-12-10T10:02:00.000Z',
              kind: 'mission_activated',
              subject: { type: 'mission', id: 'mission-1' },
              reason: '',
              fact: { kind: 'legacy', text: 'Its Plan Run plan-0 filed its Tasks' },
              refs: [{ id: 'mission-1', kind: 'mission', name: 'Search' }],
              runId: 'run-pm-1'
            }
          ]
        },
        spend: {
          tokens: { input: '0', output: '0', cached: '0' },
          unreportedAttempts: 0,
          releasedTasks: 0,
          perTask: 'none yet'
        }
      }
    )

    expect(lines.slice(lines.indexOf('Actions:') + 1)).toEqual([
      "  2026-12-10T10:04:00.000Z  not_retried  run build-1: PM did not retry the Build Run on KIT-1: build-box's disk is full",
      '    Open: kitman run show build-1, kitman runner show runner-1',
      '  2026-12-10T10:03:00.000Z  mission_activated  mission mission-1: PM set the Mission Search active: a Run filed its Tasks and gate Task',
      '    Open: kitman mission show mission-1',
      '  2026-12-10T10:02:00.000Z  mission_activated  mission mission-1: Its Plan Run plan-0 filed its Tasks'
    ])
  })

  it('prints why Kitman refused beneath the sentence', () => {
    const lines = pmShowLines(
      { kind: 'Mission', name: 'Search' },
      {
        state: 'running',
        runId: 'run-pm-1',
        actions: {
          items: [
            {
              v: 1,
              at: '2026-12-10T10:04:00.000Z',
              kind: 'not_released',
              subject: { type: 'mission', id: 'mission-1' },
              reason: '',
              fact: {
                kind: 'not_released',
                missionId: 'mission-1',
                cause: { kind: 'refused', detail: 'Its Team has no Ready state' }
              },
              refs: [{ id: 'mission-1', kind: 'mission', name: 'Search' }],
              runId: 'run-child-1'
            }
          ]
        },
        spend: {
          tokens: { input: '0', output: '0', cached: '0' },
          unreportedAttempts: 0,
          releasedTasks: 0,
          perTask: 'none yet'
        }
      }
    )

    const at = lines.findIndex(line => line.includes('PM could not release the Backlog of the Mission Search'))

    expect(lines[at + 1]).toBe('    Open: kitman mission show mission-1')
    expect(lines[at + 2]).toBe('    Details: Its Team has no Ready state')
  })

  it('shows the Loop version each PM Run and Child Run is on, and flags one behind the latest', () => {
    const lines = pmShowLines(
      { kind: 'Vision', name: 'Checkout' },
      {
        state: 'running',
        runId: 'run-pm-1',
        runs: [
          { runId: 'run-pm-1', loop: 'pm', version: '1.0.0', latestVersion: '1.0.0', behind: false },
          {
            runId: 'run-child-1',
            loop: 'pm-mission',
            missionId: 'mission-1',
            version: '1.0.0',
            latestVersion: '1.1.0',
            behind: true
          },
          {
            runId: 'run-child-2',
            loop: 'pm-mission',
            missionId: 'mission-2',
            version: '1.0.0',
            latestVersion: '1.1.0',
            behind: true,
            heldBack: 'this server cannot run it yet'
          }
        ],
        actions: { items: [] },
        spend: {
          tokens: { input: '0', output: '0', cached: '0' },
          unreportedAttempts: 0,
          releasedTasks: 0,
          perTask: 'none yet'
        },
        interruptions: { asked: 0, rated: 0, mine: 0 }
      }
    )

    expect(lines.slice(1, 5)).toEqual([
      'Loop versions:',
      '  PM Run run-pm-1: pm 1.0.0',
      '  Child Run for Mission mission-1 run-child-1: pm-mission 1.0.0 (behind: 1.1.0 is released; it moves at its next turn)',
      '  Child Run for Mission mission-2 run-child-2: pm-mission 1.0.0 (behind: 1.1.0 is released; held back: this server cannot run it yet)'
    ])
  })

  it('leaves the PM interruptions out when an older server does not send them', () => {
    const lines = pmShowLines(
      { kind: 'Mission', name: 'Launch' },
      {
        state: 'running',
        runId: 'run-pm-1',
        actions: { items: [] },
        spend: {
          tokens: { input: '0', output: '0', cached: '0' },
          unreportedAttempts: 0,
          releasedTasks: 0,
          perTask: 'none yet'
        }
      }
    )

    expect(lines).toContain('Tasks released while a PM was on: 0')
    expect(lines.join('\n')).not.toContain('PM interruptions')
  })

  it('lists each Question whose PM turn lapsed unanswered with its age, and nothing when none did', () => {
    const spend = {
      tokens: { input: '0', output: '0', cached: '0' },
      unreportedAttempts: 0,
      releasedTasks: 0,
      perTask: 'none yet' as const
    }

    const shown = (lapsedTurns: PmShow['lapsedTurns']) =>
      pmShowLines(
        { kind: 'Mission', name: 'Launch' },
        {
          state: 'running',
          runId: 'run-pm-1',
          actions: { items: [] },
          spend,
          interruptions: { asked: 0, rated: 0, mine: 0 },
          ...(lapsedTurns === undefined ? undefined : { lapsedTurns })
        }
      )

    expect(
      shown([
        {
          questionId: 'question-1',
          runId: 'build-1',
          askedAt: '2026-12-16T01:24:00.000Z',
          lapsedAt: '2026-12-16T15:40:00.000Z',
          ageSeconds: 51_360
        },
        {
          questionId: 'question-2',
          runId: 'build-2',
          askedAt: '2026-12-16T15:20:00.000Z',
          lapsedAt: '2026-12-16T15:35:30.000Z',
          ageSeconds: 930
        }
      ]).slice(-3)
    ).toEqual([
      'Questions whose PM turn lapsed unanswered, now with people:',
      '  2026-12-16T15:40:00.000Z  question question-1 of run build-1: lapsed after 14h 16m',
      '  2026-12-16T15:35:30.000Z  question question-2 of run build-2: lapsed after 15m'
    ])
    expect(shown([]).join('\n')).not.toContain('lapsed')
    expect(shown(undefined).join('\n')).not.toContain('lapsed')
  })

  it('names the active Missions with no running PM and since when, and nothing when all have one', () => {
    const shown = (undrivenMissions: PmShow['undrivenMissions']) =>
      pmShowLines(
        { kind: 'Vision', name: 'Growth' },
        {
          state: 'running',
          runId: 'run-pm-1',
          actions: { items: [] },
          spend: {
            tokens: { input: '0', output: '0', cached: '0' },
            unreportedAttempts: 0,
            releasedTasks: 0,
            perTask: 'none yet'
          },
          ...(undrivenMissions === undefined ? undefined : { undrivenMissions })
        }
      )

    expect(
      shown([{ missionId: 'mission-7', name: 'Stable API', since: '2026-12-26T03:32:00.000Z' }]).slice(0, 3)
    ).toEqual([
      'PM of Vision Growth: running (Run run-pm-1)',
      'Active Missions with no running PM:',
      '  Stable API (mission-7): since 2026-12-26T03:32:00.000Z'
    ])
    expect(shown([]).join('\n')).not.toContain('no running PM')
    expect(shown(undefined).join('\n')).not.toContain('no running PM')
  })

  it.live("shows a Mission's PM that is off, with spend per released Task none yet", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        yield* kitman(['pm', 'show', 'Launch'], fakeApi().fetch)

        const printed = yield* logged

        expect(printed).toContain('PM of Mission Launch: off')
        expect(printed).toContain('Per released Task: none yet')
        expect(printed).toContain('Actions: none')
      })
    )
  )

  it.live('refuses a name no Vision or Mission has', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        expect(yield* failureMessage(kitman(['pm', 'on', 'Nothing'], fakeApi().fetch))).toBe(
          'No Vision or Mission named Nothing'
        )
      })
    )
  )
})
