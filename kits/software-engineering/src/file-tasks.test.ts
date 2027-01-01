import { InputInvalid, testLoop, type CreateTasksRequest, type TestLoopScript } from '@kitman-sh/sdk/loop'
import { describe, expect, it } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import fileTasks from './file-tasks'
import { missionWithPromise } from './mission-gate.test-support'

const ticket = (key: string, blockedBy: readonly string[] = []) => ({
  key,
  title: `Build ${key}`,
  body: `What ${key} needs`,
  promise: `${key} is built`,
  outOfScope: [`Everything but ${key}`],
  acceptanceCriteria: [`${key} works`],
  blockedBy
})

const tickets = [ticket('api'), ticket('web', ['api'])]

const filing = (script: TestLoopScript) =>
  Effect.gen(function* () {
    const requests: (typeof CreateTasksRequest.Type)[] = []

    const run = yield* testLoop(fileTasks, {
      ...script,
      activities: {
        createTasks: {
          run: request =>
            Effect.sync(() => {
              requests.push(request)

              return { tasks: request.tickets.map(({ key }) => ({ key, taskId: `task-${key}` })) }
            })
        }
      }
    })

    return { run, requests }
  })

describe('file-tasks', () => {
  it('files tickets the plan reviewer has no concerns about, in the given Project', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, requests } = yield* filing({
          input: { tickets, missionId: 'project-1' },
          outputs: { 'plan-review': { concerns: [] } }
        })

        expect(run.result).toEqual(
          Exit.succeed({
            tasks: [
              { key: 'api', taskId: 'task-api' },
              { key: 'web', taskId: 'task-web' }
            ],
            concerns: []
          })
        )
        expect(requests).toEqual([{ tickets, missionId: 'project-1', planReviewed: true }])
        expect(run.agentLaunches.map(({ step, agent }) => [step, agent])).toEqual([['plan-review', 'plan-reviewer']])

        const prompt = run.agentLaunches[0]?.prompt ?? ''

        for (const part of [
          'One Promise',
          'One Domain',
          '200k',
          '### web: Build web',
          'Promise: web is built',
          '- Everything but web',
          'Blocked by: api'
        ])
          expect(prompt).toContain(part)

        expect(prompt).not.toContain('UI work')
      })
    ))

  it('forwards each ticket domain to plan-review and createTasks', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const domainTickets = [
          { ...ticket('api'), domain: 'backend' as const },
          { ...ticket('web', ['api']), domain: 'frontend' as const }
        ]

        const { run, requests } = yield* filing({
          input: { tickets: domainTickets },
          outputs: { 'plan-review': { concerns: [] } }
        })

        expect(requests).toEqual([{ tickets: domainTickets, planReviewed: true }])

        const [, api, web] = (run.agentLaunches[0]?.prompt ?? '').split('### ')

        expect(api).toContain('Domain: backend')
        expect(web).toContain('Domain: frontend')
      })
    ))

  it('forwards each ticket planned paths to plan-review and createTasks, and refuses invalid paths before review', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const pathTickets = [
          { ...ticket('api'), paths: ['apps/api/src/routes/team-tasks.ts', 'packages/core/src/task.ts'] },
          ticket('web', ['api'])
        ]

        const { run, requests } = yield* filing({
          input: { tickets: pathTickets },
          outputs: { 'plan-review': { concerns: [] } }
        })

        expect(requests).toEqual([{ tickets: pathTickets, planReviewed: true }])

        const [, api, web] = (run.agentLaunches[0]?.prompt ?? '').split('### ')

        expect(api).toContain('Planned paths:\n- apps/api/src/routes/team-tasks.ts\n- packages/core/src/task.ts')
        expect(web).not.toContain('Planned paths:')

        for (const badPath of ['/abs.ts', 'src/../escape.ts', 'src/dir/', 'src/*.ts', 'src/{a,b}.ts']) {
          const invalid = yield* filing({ input: { tickets: [{ ...ticket('bad'), paths: [badPath] }] } })

          expect(Exit.findErrorOption(invalid.run.result)).toMatchObject({
            _tag: 'Some',
            value: expect.any(InputInvalid)
          })
          expect(invalid.run.agentLaunches).toEqual([])
          expect(invalid.requests).toEqual([])
        }
      })
    ))

  it('leaves the Project to the Task’s when none is given', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { requests } = yield* filing({ input: { tickets }, outputs: { 'plan-review': { concerns: [] } } })

        expect(requests).toEqual([{ tickets, planReviewed: true }])
      })
    ))

  it('reviews and files a ticket that names no repository for the given one, and keeps the one a ticket names', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const elsewhere = { ...ticket('web', ['api']), repoBindingId: 'repo-web' }

        const { run, requests } = yield* filing({
          input: { tickets: [ticket('api'), elsewhere], repoBindingId: 'repo-api' },
          outputs: { 'plan-review': { concerns: [] } }
        })

        expect(requests).toEqual([
          { tickets: [{ ...ticket('api'), repoBindingId: 'repo-api' }, elsewhere], planReviewed: true }
        ])

        const [, api, web] = (run.agentLaunches[0]?.prompt ?? '').split('### ')

        expect(api).toContain('Repository (repoBindingId): repo-api')
        expect(web).toContain('Repository (repoBindingId): repo-web')
      })
    ))

  it('files nothing when the reviewer has concerns, and returns each by its ticket after one review', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const concerns = [
          { ticket: 'api', concern: 'It promises both login and logout; split it.' },
          { ticket: 'web', concern: 'It leaves the form library to the implementer.' },
          { ticket: 'web', concern: 'It does not need api.' }
        ]

        const { run, requests } = yield* filing({ input: { tickets }, outputs: { 'plan-review': { concerns } } })

        expect(run.result).toEqual(Exit.succeed({ tasks: [], concerns }))
        expect(requests).toEqual([])
        expect(run.agentLaunches.map(({ step }) => step)).toEqual(['plan-review'])
      })
    ))

  for (const [about, concern] of [
    ['names no ticket', { concern: 'No ticket changes the CLI.' }],
    ['names a ticket it was not given', { ticket: 'cli', concern: 'It is too large.' }]
  ] as const)
    it(`files nothing on a concern that ${about}`, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, requests } = yield* filing({
            input: { tickets },
            outputs: { 'plan-review': { concerns: [concern] } }
          })

          expect(Exit.isFailure(run.result)).toBe(true)
          expect(requests).toEqual([])
        })
      ))

  for (const field of ['promise', 'outOfScope'] as const)
    it(`refuses a ticket without ${field}, before any review`, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { [field]: _, ...bare } = ticket('web')

          const { run, requests } = yield* filing({ input: { tickets: [ticket('api'), bare] } })

          expect(Exit.findErrorOption(run.result)).toMatchObject({
            _tag: 'Some',
            value: expect.any(InputInvalid)
          })
          expect(Exit.findErrorOption(run.result)).toMatchObject({
            value: { message: expect.stringContaining(`["tickets"][1]["${field}"]`) }
          })
          expect(run.agentLaunches).toEqual([])
          expect(requests).toEqual([])
        })
      ))

  it('refuses a ticket with a blank Promise', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, requests } = yield* filing({ input: { tickets: [{ ...ticket('api'), promise: ' \n' }] } })

        expect(Exit.findErrorOption(run.result)).toMatchObject({
          _tag: 'Some',
          value: expect.any(InputInvalid)
        })
        expect(requests).toEqual([])
      })
    ))

  it('takes an empty Out of scope list', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const bounded = { ...ticket('api'), outOfScope: [] }

        const { requests } = yield* filing({
          input: { tickets: [bounded] },
          outputs: { 'plan-review': { concerns: [] } }
        })

        expect(requests).toEqual([{ tickets: [bounded], planReviewed: true }])
      })
    ))

  it('reviews nothing when there are no tickets', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run } = yield* filing({ input: { tickets: [] } })

        expect(run.result).toEqual(Exit.succeed({ tasks: [], concerns: [] }))
        expect(run.agentLaunches).toEqual([])
      })
    ))

  it('reviews with a read checkout', () => {
    expect(fileTasks.checkout).toBe('read')
  })

  it('files nothing when the reviewer finds a criterion of another promise, and returns the concern', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const concern = { ticket: 'api', concern: 'Auditing is its own change', criterion: 'api works' }

        const { run, requests } = yield* filing({
          input: { tickets },
          outputs: { 'plan-review': { concerns: [concern] } }
        })

        expect(run.result).toEqual(Exit.succeed({ tasks: [], concerns: [concern] }))
        expect(requests).toEqual([])
        expect(run.agentLaunches[0]?.prompt).toContain("Every acceptance criterion serves the ticket's Promise")
      })
    ))

  describe('into a Mission with a Promise', () => {
    const reviewed = { 'plan-review': { concerns: [] } }

    it('relates its Tasks as blockers of the existing gate and appends its criteria, filing no second gate, and a replay appends nothing', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const mission = missionWithPromise({ promise: 'People sign in', gate: { criteria: ['Shown live'] } })
          const input = { tickets, missionId: 'mission-1', afterMerge: ['Sign-ins are measured'] }

          const run = yield* testLoop(fileTasks, { input, outputs: reviewed, activities: mission.activities })

          expect(Exit.isSuccess(run.result)).toBe(true)
          expect(mission.requests).toEqual([
            { tickets, missionId: 'mission-1', planReviewed: true, afterMerge: ['Sign-ins are measured'] }
          ])
          expect(mission.gates().map(gate => gate.key)).toEqual(['existing-gate'])
          expect(mission.gate()?.criteria).toEqual([
            'Shown live',
            "The Mission's Promise holds: People sign in",
            'Sign-ins are measured'
          ])
          expect([...(mission.gate()?.blockedBy ?? [])].sort()).toEqual(['task-api', 'task-web'])
          expect(mission.tasks.get('api')?.state).toBe('pickup')

          const criteria = mission.gate()?.criteria

          yield* testLoop(fileTasks, { input, outputs: reviewed, activities: mission.activities })

          expect(mission.gate()?.criteria).toEqual(criteria)
          expect(mission.gates()).toHaveLength(1)
        })
      ))

    it('files the ticket keyed gate held as the gate, blocked by every other ticket', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const mission = missionWithPromise({ promise: 'People sign in' })
          const gate = { ...ticket('gate'), acceptanceCriteria: ['Shown live'] }

          const run = yield* testLoop(fileTasks, {
            input: { tickets: [...tickets, gate], missionId: 'mission-1', afterMerge: ['Sign-ins are measured'] },
            outputs: reviewed,
            activities: mission.activities
          })

          expect(Exit.isSuccess(run.result)).toBe(true)
          expect(mission.requests[0]?.tickets.find(each => each.key === 'gate')).toEqual({ ...gate, hold: true })
          expect(mission.gates().map(each => each.key)).toEqual(['gate'])
          expect(mission.gate()).toMatchObject({
            state: 'backlog',
            criteria: ['Shown live', 'Sign-ins are measured', "The Mission's Promise holds: People sign in"]
          })
          expect([...(mission.gate()?.blockedBy ?? [])].sort()).toEqual(['task-api', 'task-web'])
        })
      ))

    it('appends the gate ticket’s criteria to the gate the Mission has instead of filing it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const mission = missionWithPromise({ promise: 'People sign in', gate: { criteria: [] } })

          yield* testLoop(fileTasks, {
            input: {
              tickets: [...tickets, { ...ticket('gate'), acceptanceCriteria: ['Shown live'] }],
              missionId: 'mission-1'
            },
            outputs: reviewed,
            activities: mission.activities
          })

          expect(mission.tasks.has('gate')).toBe(false)
          expect(mission.gates().map(each => each.key)).toEqual(['existing-gate'])
          expect(mission.gate()?.criteria).toEqual(["The Mission's Promise holds: People sign in", 'Shown live'])
        })
      ))

    it('refuses a ticket blocked by the gate before filing anything', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const mission = missionWithPromise({ promise: 'People sign in' })

          const run = yield* testLoop(fileTasks, {
            input: { tickets: [ticket('gate'), ticket('api', ['gate'])], missionId: 'mission-1' },
            outputs: reviewed,
            activities: mission.activities
          })

          expect(Exit.isFailure(run.result) && Exit.findErrorOption(run.result)).toMatchObject({
            value: expect.any(InputInvalid)
          })
          expect(mission.requests).toEqual([])
        })
      ))
  })
})
