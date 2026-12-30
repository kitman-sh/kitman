import { describe, expect, it } from '@effect/vitest'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

type Recorded = { readonly method: string; readonly path: string; readonly body?: JsonObject }

const vision = {
  id: 'vision-1',
  name: 'Growth',
  status: 'active',
  progress: { completed: 0, total: 0 },
  health: { off_track: 0, at_risk: 0, on_track: 0, no_update: 0 },
  projects: [],
  removedVisionLinks: [],
  visibility: 'workspace',
  memberIds: [],
  revision: 1
}

const users = {
  id: 'measure-1',
  visionId: 'vision-1',
  name: 'Weekly users',
  unit: 'users',
  direction: 'up',
  target: 100,
  source: 'recorded',
  latest: {
    value: 40,
    at: '2026-12-01T00:00:00.000Z',
    recordedAt: '2026-12-01T00:00:00.000Z',
    recorder: { type: 'human', id: 'ada' }
  },
  values: [
    {
      value: 40,
      at: '2026-12-01T00:00:00.000Z',
      recordedAt: '2026-12-01T00:00:00.000Z',
      recorder: { type: 'human', id: 'ada' }
    }
  ]
}

const openBugsCounts = 'Open bugs in the Vision’s Projects'

const { latest: _latest, ...valueless } = { ...users, values: [] }

const openBugs = {
  ...valueless,
  id: 'measure-2',
  name: 'Open bugs',
  unit: 'bugs',
  direction: 'down',
  target: 5,
  source: 'open_bugs',
  counts: openBugsCounts
}

/** The value as kept; one dated before the latest leaves the latest as it was. */
const recordedAs = (measure: typeof users, body: JsonObject | undefined) => {
  const given = body?.['at']
  const at = RuntimeType.isString(given) ? given : '2026-12-03T00:00:00.000Z'
  const recorded = { ...measure.latest, value: body?.['value'], at, recordedAt: '2026-12-03T00:00:00.000Z' }

  return Response.json({ recorded, measure: at < measure.latest.at ? measure : { ...measure, latest: recorded } })
}

const fakeApi = (measures: readonly JsonObject[] = [users]) => {
  const requests: Recorded[] = []
  const base = '/v1/workspaces/workspace-1/visions'

  const routes = {
    [`GET ${base}`]: () => Response.json({ items: [vision] }),
    [`GET ${base}/vision-1/measures`]: () => Response.json({ items: measures }),
    [`POST ${base}/vision-1/measures`]: body =>
      Response.json(
        body?.['source'] === 'open_bugs'
          ? { ...openBugs, ...body, noValue: 'no_change' }
          : { ...valueless, ...body, noValue: 'unrecorded' }
      ),
    [`POST ${base}/vision-1/measures/measure-1/values`]: body => recordedAs(users, body),
    [`POST ${base}/vision-1/measures/measure-2/values`]: body => recordedAs({ ...users, id: 'measure-2' }, body)
  } satisfies Record<string, (body: JsonObject | undefined) => Response>

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const path = new URL(url).pathname
    const body = jsonBody(init)
    requests.push({ method, path, ...(body === undefined ? undefined : { body }) })

    const route: ((body: JsonObject | undefined) => Response) | undefined = Object.entries(routes).find(
      ([key]) => key === `${method} ${path}`
    )?.[1]

    return route?.(body) ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman vision measure', () => {
  it.live('lists a Vision’s measures with their latest value, target and direction', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(['vision', 'measure', 'list', 'growth'], api.fetch)

        expect(yield* logged).toContain('Weekly users: 40 users, target 100, higher is better, 1 value since active')
      })
    )
  )

  it.live('lists what a catalog measure counts beside its value', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi([users, { ...openBugs, latest: users.latest, values: users.values }])

        yield* kitman(['vision', 'measure', 'list', 'Growth'], api.fetch)

        expect((yield* logged).trim().split('\n')).toEqual([
          'Weekly users: 40 users, target 100, higher is better, 1 value since active',
          `Open bugs: 40 bugs, target 5, lower is better, recorded by Kitman (open_bugs), counts: ${openBugsCounts}, 1 value since active`
        ])
      })
    )
  )

  for (const { state, measure, status } of [
    {
      state: 'overdue with a reason',
      measure: { ...openBugs, noValue: 'overdue', overdueReason: 'Kitman recorded no value for a change' },
      status: 'overdue (Kitman recorded no value for a change)'
    },
    {
      state: 'overdue without a reason',
      measure: { ...openBugs, noValue: 'overdue' },
      status: 'overdue (A value is overdue because Kitman should have recorded one.)'
    },
    { state: 'no_change', measure: { ...openBugs, noValue: 'no_change' }, status: 'no counted change yet' },
    {
      state: 'awaiting_schedule',
      measure: { ...openBugs, noValue: 'awaiting_schedule' },
      status: 'awaiting recording schedule'
    },
    {
      state: 'hidden',
      measure: { ...openBugs, noValue: 'hidden' },
      status: 'values hidden from some Vision readers'
    }
  ])
    it.live(`lists why a catalog measure has no value: ${state}`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn
          yield* kitman(['vision', 'measure', 'list', 'Growth'], fakeApi([measure]).fetch)

          expect((yield* logged).trim()).toBe(
            `Open bugs: ${status}, target 5, lower is better, recorded by Kitman (open_bugs), counts: ${openBugsCounts}, 0 values since active`
          )
        })
      )
    )

  for (const { state, measure } of [
    { state: 'unrecorded', measure: { ...valueless, noValue: 'unrecorded' } },
    { state: 'no reason given', measure: valueless }
  ])
    it.live(`lists a recorded measure without a value as having none yet: ${state}`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn
          yield* kitman(['vision', 'measure', 'list', 'Growth'], fakeApi([measure]).fetch)

          expect((yield* logged).trim()).toBe(
            'Weekly users: no value yet, target 100, higher is better, 0 values since active'
          )
        })
      )
    )

  it.live('lists measures as JSON with what they count and why they have no value', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const measures = [
          users,
          { ...valueless, noValue: 'unrecorded' },
          { ...openBugs, noValue: 'overdue', overdueReason: 'Kitman recorded no value for a change' },
          { ...openBugs, noValue: 'no_change' }
        ]

        yield* kitman(['vision', 'measure', 'list', 'Growth', '--json'], fakeApi(measures).fetch)

        expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(yield* logged)).toEqual({
          items: measures
        })
      })
    )
  )

  it.live('adds a catalog measure, saying what it counts', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(
          ['vision', 'measure', 'add', 'Growth', 'Open bugs', '--source', 'open_bugs', '--target', '5'],
          api.fetch
        )

        expect((yield* logged).trim()).toBe(
          `Added to Growth: Open bugs: no counted change yet, target 5, lower is better, recorded by Kitman (open_bugs), counts: ${openBugsCounts}, 0 values since active`
        )
      })
    )
  )

  it.live('adds a measure with its unit, direction, target and baseline', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(
          [
            'vision',
            'measure',
            'add',
            'Growth',
            'Churn',
            '--unit',
            '%',
            '--direction',
            'down',
            '--target',
            '2',
            '--baseline',
            '5'
          ],
          api.fetch
        )

        expect(api.requests.at(-1)).toEqual({
          method: 'POST',
          path: '/v1/workspaces/workspace-1/visions/vision-1/measures',
          body: { name: 'Churn', unit: '%', direction: 'down', target: 2, baseline: 5 }
        })
        expect(yield* logged).toContain(
          'Added to Growth: Churn: no value yet, target 2, lower is better, baseline 5, 0 values since active'
        )
      })
    )
  )

  it.live('records a value of a measure by name, as at a time when given', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(
          ['vision', 'measure', 'record', 'Growth', 'weekly users', '55', '--at', '2026-12-02T09:00:00Z'],
          api.fetch
        )

        expect(api.requests.at(-1)).toEqual({
          method: 'POST',
          path: '/v1/workspaces/workspace-1/visions/vision-1/measures/measure-1/values',
          body: { value: 55, at: '2026-12-02T09:00:00.000Z' }
        })
        expect(yield* logged).toContain('Recorded 55 users for Weekly users as at 2026-12-02T09:00:00.000Z')
        expect(yield* logged).not.toContain('still the latest')
      })
    )
  )

  it.live('confirms a backdated value as given, saying which value is still the latest', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(
          ['vision', 'measure', 'record', 'Growth', 'Weekly users', '30', '--at', '2026-11-01T00:00:00Z'],
          api.fetch
        )

        expect(yield* logged).toContain(
          'Recorded 30 users for Weekly users as at 2026-11-01T00:00:00.000Z; 40 users is still the latest'
        )
      })
    )
  )

  it.live('records on the measure named exactly, and refuses a name that matches several ignoring case', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi([
          { ...users, name: 'Sales' },
          { ...users, id: 'measure-2', name: 'sales' },
          { ...users, id: 'measure-3', name: 'SALES' }
        ])

        yield* kitman(['vision', 'measure', 'record', 'Growth', 'sales', '5'], api.fetch)

        expect(api.requests.at(-1)?.path).toBe('/v1/workspaces/workspace-1/visions/vision-1/measures/measure-2/values')
        yield* kitman(['vision', 'measure', 'record', 'Growth', 'Sales', '5'], api.fetch)

        expect(api.requests.at(-1)?.path).toBe('/v1/workspaces/workspace-1/visions/vision-1/measures/measure-1/values')
        expect(
          yield* failureMessage(kitman(['vision', 'measure', 'record', 'Growth', 'sAlEs', '5'], api.fetch))
        ).toContain('More than one measure is named sAlEs')
      })
    )
  )

  it.live('refuses a Vision name that matches several Visions', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        const fetch = fakeFetch((url, init) =>
          new URL(url).pathname === '/v1/workspaces/workspace-1/visions'
            ? Response.json({ items: [vision, { ...vision, id: 'vision-2' }] })
            : api.fetch(url, init)
        )

        expect(yield* failureMessage(kitman(['vision', 'measure', 'list', 'Growth'], fetch))).toContain(
          'More than one Vision is named Growth'
        )
      })
    )
  )

  it.live('refuses malformed arguments before reading or writing anything', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()
        const add = ['vision', 'measure', 'add', 'Growth', 'Churn', '--direction', 'down', '--target', '2']

        for (const [args, message] of [
          [[...add, '--unit', '--json'], '--unit requires a value'],
          [add, 'Use kitman vision measure'],
          [[...add, '--unit', '%', 'extra'], 'Use kitman vision measure'],
          [[...add, '--unit', '%', '--at', '2026-12-01'], '--at does not apply to kitman vision measure add'],
          [['vision', 'measure', 'list', 'Growth', 'extra'], 'Use kitman vision measure'],
          [
            ['vision', 'measure', 'list', 'Growth', '--unit', '%'],
            '--unit does not apply to kitman vision measure list'
          ],
          [
            ['vision', 'measure', 'record', 'Growth', 'Weekly users', '5', '--at', '2026-02-31T09:00'],
            '--at requires a calendar time'
          ],
          [['vision', 'measure', 'record', 'Growth', 'Weekly users', '5', '6'], 'Use kitman vision measure']
        ] as const)
          expect(yield* failureMessage(kitman(args, api.fetch))).toContain(message)

        expect(api.requests).toEqual([])
      })
    )
  )

  it.live('refuses a value that is not a number and a direction that is neither up nor down', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        expect(
          yield* failureMessage(kitman(['vision', 'measure', 'record', 'Growth', 'Weekly users', 'lots'], api.fetch))
        ).toContain('value must be a number')
        expect(
          yield* failureMessage(
            kitman(['vision', 'measure', 'add', 'Growth', 'X', '--direction', 'sideways', '--target', '1'], api.fetch)
          )
        ).toContain('Use kitman vision measure')
        expect(api.requests.filter(request => request.method === 'POST')).toEqual([])
      })
    )
  )
})
