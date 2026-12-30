import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { AsyncResult, type Atom, AtomRegistry } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { describe, expect, it } from '@effect/vitest'
import { vi } from 'vitest'
import { invalidateKeysAtom, kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'
import {
  applyTaskChange,
  changeListedTaskAtom,
  changeTaskAtom,
  changeTeamTasksAtom,
  myTasksAtom,
  taskAtom,
  teamBoardAtom,
  teamBoardPagesAtom,
  teamTasksAtom,
  teamTasksPagesAtom
} from './task-atoms'
import { missionsAtom } from './missions'
import { savedViewTasksAtom } from './saved-view-atoms'
import { triageAtom } from './triage-atoms'

const task: TeamTask = {
  id: 'task-1',
  key: 'PLA-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: 'Ship it',
  description: 'All of it',
  acceptanceCriteria: [],
  state: { id: 's2', name: 'Backlog', category: 'backlog', position: 1, color: '#94a3b8', agentPickup: false },
  projectedStatus: shownTaskStatus({ name: 'Backlog', category: 'backlog' }),
  priority: 'none',
  assigneeId: 'user-1',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [{ id: 'label-bug', name: 'Bug', color: '#eb5757' }],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  revision: 4
}

/** The atom's first value, now or later, that `ready` accepts. */
const settled = <A>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<A>, ready: (value: A) => boolean) =>
  Effect.callback<A>(resume => {
    let done = false

    const stop = registry.subscribe(
      atom,
      value => {
        if (done || !ready(value)) return

        done = true
        queueMicrotask(() => stop())
        resume(Effect.succeed(value))
      },
      { immediate: true }
    )
  })

const titleOf = (result: AsyncResult.AsyncResult<TeamTask, unknown>) =>
  AsyncResult.isSuccess(result) ? result.value.title : undefined

describe('Task atoms', () => {
  it.effect('show an edit at once, and drop it when the API refuses it', () =>
    Effect.gen(function* () {
      const refusal = Promise.withResolvers<undefined>()

      const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== 'PATCH') return Promise.resolve(new Response(encodeJsonStringSync(task)))

        return refusal.promise.then(
          () =>
            new Response(
              encodeJsonStringSync({
                error: {
                  code: 'TaskChanged',
                  _tag: 'TaskChanged',
                  message: 'Changed by someone else since you read it'
                }
              }),
              { status: 409 }
            )
        )
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const read = taskAtom('ws-1')('PLA-1')
      const change = changeTaskAtom('ws-1')('PLA-1')

      registry.mount(read)
      registry.mount(change)
      yield* AtomRegistry.getResult(registry, read, { suspendOnWaiting: true })

      registry.set(change, { task, change: { kind: 'edit', edit: { title: 'Ship half' } } })

      expect(titleOf(registry.get(read))).toBe('Ship half')

      refusal.resolve(undefined)
      const outcome = yield* Effect.exit(AtomRegistry.getResult(registry, change, { suspendOnWaiting: true }))

      expect(Exit.isFailure(outcome)).toBe(true)
      expect(titleOf(registry.get(read))).toBe('Ship it')
    })
  )

  it.effect("send a change of a Task's Labels as the Labels added and those taken off", () =>
    Effect.gen(function* () {
      const requests: string[] = []

      const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = await new Response(init?.body).text()

        requests.push(
          `${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : input).pathname} ${body}`
        )

        return new Response(encodeJsonStringSync(task))
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const labels = [{ id: 'label-ux', name: 'UX', color: '#26b5ce' }]

      expect(applyTaskChange(task, { kind: 'labels', labels }).labels).toEqual(labels)

      registry.set(changeListedTaskAtom, { task, change: { kind: 'labels', labels } })
      yield* AtomRegistry.getResult(registry, changeListedTaskAtom, { suspendOnWaiting: true })

      expect(requests).toEqual([
        'POST /v1/workspaces/ws-1/tasks/task-1/labels/add {"labelIds":["label-ux"]}',
        'POST /v1/workspaces/ws-1/tasks/task-1/labels/remove {"labelIds":["label-bug"]}'
      ])
    })
  )

  it.effect('send a plan of a Task as its Mission and Milestone, or nothing to take it out', () =>
    Effect.gen(function* () {
      const requests: string[] = []

      const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = await new Response(init?.body).text()

        requests.push(
          `${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : input).pathname} ${body}`
        )

        return new Response(encodeJsonStringSync(task))
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const planned = applyTaskChange(task, { kind: 'plan', projectId: 'launch', milestoneId: 'alpha' })

      expect(planned).toMatchObject({ projectId: 'launch', milestoneId: 'alpha' })
      expect(applyTaskChange(planned, { kind: 'plan' })).not.toHaveProperty('projectId')
      expect(applyTaskChange(planned, { kind: 'plan' })).not.toHaveProperty('milestoneId')

      registry.set(changeListedTaskAtom, {
        task,
        change: { kind: 'plan', projectId: 'launch', milestoneId: 'alpha' }
      })
      yield* AtomRegistry.getResult(registry, changeListedTaskAtom, { suspendOnWaiting: true })
      registry.set(changeListedTaskAtom, { task: planned, change: { kind: 'plan' } })
      yield* AtomRegistry.getResult(registry, changeListedTaskAtom, { suspendOnWaiting: true })

      expect(requests).toEqual([
        'PUT /v1/workspaces/ws-1/tasks/task-1/plan {"projectId":"launch","milestoneId":"alpha"}',
        'PUT /v1/workspaces/ws-1/tasks/task-1/plan {}'
      ])
    })
  )

  it.effect('read a Task by key again when a change to its id lands', () =>
    Effect.gen(function* () {
      const requests: string[] = []

      const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(`${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : input).pathname}`)

        return Promise.resolve(new Response(encodeJsonStringSync(task)))
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const read = taskAtom('ws-1')('ENG-1')

      registry.mount(read)
      yield* AtomRegistry.getResult(registry, read, { suspendOnWaiting: true })

      registry.set(changeListedTaskAtom, { task, change: { kind: 'priority', priority: 'high' } })
      yield* AtomRegistry.getResult(registry, changeListedTaskAtom, { suspendOnWaiting: true })
      yield* AtomRegistry.getResult(registry, read, { suspendOnWaiting: true })

      expect(requests).toEqual([
        'GET /v1/workspaces/ws-1/tasks/ENG-1',
        'POST /v1/workspaces/ws-1/tasks/task-1/priority',
        'GET /v1/workspaces/ws-1/tasks/ENG-1'
      ])
    })
  )

  it.effect('read a Task by key once more when a change to its id lands during a read', () =>
    Effect.gen(function* () {
      const answers: (() => void)[] = []

      const fetchFake = () =>
        new Promise<Response>(resolve => answers.push(() => resolve(new Response(encodeJsonStringSync(task)))))

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const reads = (count: number) => Effect.promise(() => vi.waitFor(() => expect(answers).toHaveLength(count)))
      const change = () => registry.set(invalidateKeysAtom, ['task:task-1'])
      const read = taskAtom('ws-1')('ENG-1')

      registry.mount(read)
      yield* reads(1)
      answers[0]?.()
      yield* AtomRegistry.getResult(registry, read, { suspendOnWaiting: true })

      change()
      yield* reads(2)
      change()
      answers[1]?.()
      yield* reads(3)
    })
  )

  it.effect("show a row's change in its list at once, and drop it when the API refuses it", () =>
    Effect.gen(function* () {
      const refusal = Promise.withResolvers<undefined>()

      const fetchFake = (_input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === 'POST'
          ? refusal.promise.then(
              () =>
                new Response(encodeJsonStringSync({ error: { code: 'TaskNotFound', message: 'No such Task' } }), {
                  status: 404
                })
            )
          : Promise.resolve(new Response(encodeJsonStringSync({ states: [task.state], items: [task] })))

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const list = teamTasksAtom('ws-1')('team-1')('active')
      const change = changeTeamTasksAtom('ws-1')('team-1')('active')

      const priorities = () => {
        const result = registry.get(list)

        return AsyncResult.isSuccess(result) ? result.value.items.map(item => item.priority) : undefined
      }

      registry.mount(list)
      registry.mount(change)
      yield* AtomRegistry.getResult(registry, list, { suspendOnWaiting: true })

      registry.set(change, { task, change: { kind: 'priority', priority: 'urgent' } })

      expect(priorities()).toEqual(['urgent'])

      refusal.resolve(undefined)
      const outcome = yield* Effect.exit(AtomRegistry.getResult(registry, change, { suspendOnWaiting: true }))

      expect(Exit.isFailure(outcome)).toBe(true)
      expect(priorities()).toEqual(['none'])
    })
  )

  it.effect("keep a list's later pages through a row's change, its refusal and a read again", () =>
    Effect.gen(function* () {
      const refusal = Promise.withResolvers<undefined>()
      const later = { ...task, id: 'task-2', key: 'PLA-2' }

      const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST')
          return refusal.promise.then(
            () =>
              new Response(encodeJsonStringSync({ error: { code: 'TaskChanged', message: 'Changed' } }), {
                status: 409
              })
          )

        const page = new URL(input instanceof Request ? input.url : input).searchParams.has('cursor')
          ? encodeJsonStringSync({ states: [task.state], items: [later] })
          : encodeJsonStringSync({ states: [task.state], items: [task], nextCursor: 'after-1' })

        return Promise.resolve(new Response(page))
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const list = teamTasksAtom('ws-1')('team-1')('active')
      const change = changeTeamTasksAtom('ws-1')('team-1')('active')

      const priorities = () => {
        const result = registry.get(list)

        return AsyncResult.isSuccess(result) ? result.value.items.map(item => item.priority) : undefined
      }

      registry.mount(list)
      registry.mount(change)
      yield* AtomRegistry.getResult(registry, list, { suspendOnWaiting: true })
      registry.set(teamTasksPagesAtom('team-1')('active'), 2)
      yield* settled(registry, list, () => priorities()?.length === 2)

      registry.set(change, { task: later, change: { kind: 'priority', priority: 'urgent' } })

      expect(priorities()).toEqual(['none', 'urgent'])

      refusal.resolve(undefined)
      yield* Effect.exit(AtomRegistry.getResult(registry, change, { suspendOnWaiting: true }))
      registry.set(invalidateKeysAtom, ['team:team-1:tasks'])
      yield* AtomRegistry.getResult(registry, invalidateKeysAtom, { suspendOnWaiting: true })
      const read = yield* settled(registry, list, result => AsyncResult.isSuccess(result) && !result.waiting)

      expect([AsyncResult.isSuccess(read) && read.value.items.map(item => item.id), priorities()]).toEqual([
        ['task-1', 'task-2'],
        ['none', 'none']
      ])
    })
  )

  it.effect("keep a board column's later cards in the board, where its moves apply", () =>
    Effect.gen(function* () {
      const later = { ...task, id: 'task-2', key: 'PLA-2' }

      const fetchFake = (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input)

        const body = url.pathname.endsWith('/board')
          ? encodeJsonStringSync({ columns: [{ state: task.state, items: [task], nextCursor: 'after-1' }] })
          : encodeJsonStringSync({ states: [task.state], items: [later] })

        return Promise.resolve(new Response(body))
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const board = teamBoardAtom('ws-1')('team-1')('active')

      registry.mount(board)
      yield* AtomRegistry.getResult(registry, board, { suspendOnWaiting: true })
      registry.set(teamBoardPagesAtom('team-1')('active'), new Map([[task.state.id, 2]]))

      const read = yield* settled(
        registry,
        board,
        result => AsyncResult.isSuccess(result) && result.value.columns[0]?.nextCursor === undefined
      )

      expect(
        AsyncResult.isSuccess(read) &&
          read.value.columns.map(column => [column.items.map(item => item.id), column.nextCursor])
      ).toEqual([[['task-1', 'task-2'], undefined]])
    })
  )

  it.effect("read My tasks again when a live event invalidates the person's lists or the Workspace's scope", () =>
    Effect.gen(function* () {
      const requests: string[] = []

      const fetchFake = (input: RequestInfo | URL) => {
        requests.push(new URL(input instanceof Request ? input.url : input).pathname)

        return Promise.resolve(new Response(encodeJsonStringSync({ items: [task] })))
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const read = myTasksAtom('ws-1')('user-1')('assigned')

      registry.mount(read)
      yield* AtomRegistry.getResult(registry, read, { suspendOnWaiting: true })
      requests.length = 0

      for (const [key, reads] of [
        ['user:user-1:tasks', ['/v1/workspaces/ws-1/my-tasks/assigned']],
        ['user:someone-else:tasks', []],
        ['workspace:ws-1', ['/v1/workspaces/ws-1/my-tasks/assigned']]
      ] as const) {
        registry.set(invalidateKeysAtom, [key])
        // The answer comes at once, and one asked for before it came would wait for it.
        yield* Effect.promise(() => new Promise(resolve => setTimeout(resolve, 20)))
        expect(requests.splice(0)).toEqual(reads)
      }
    })
  )

  it.effect('read the views that cross Teams and people again when any Task in the Workspace changes', () =>
    Effect.gen(function* () {
      const requests: string[] = []

      const fetchFake = (input: RequestInfo | URL) => {
        requests.push(new URL(input instanceof Request ? input.url : input).pathname)

        return Promise.resolve(new Response(encodeJsonStringSync({ items: [] })))
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const follow = <A, E>(read: Atom.Atom<AsyncResult.AsyncResult<A, E>>) => {
        registry.mount(read)

        return Effect.ignore(AtomRegistry.getResult(registry, read, { suspendOnWaiting: true }))
      }

      const settled = Effect.all([
        follow(triageAtom('ws-1')('')(false)),
        follow(missionsAtom('ws-1')),
        follow(savedViewTasksAtom('ws-1')('view-1')('')),
        follow(myTasksAtom('ws-1')('user-1')('subscribed')),
        follow(myTasksAtom('ws-1')('user-1')('assigned'))
      ])

      yield* settled
      requests.length = 0
      registry.set(invalidateKeysAtom, ['workspace:ws-1:tasks'])
      yield* AtomRegistry.getResult(registry, invalidateKeysAtom, { suspendOnWaiting: true })
      yield* settled

      expect(requests.toSorted()).toEqual([
        '/v1/workspaces/ws-1/missions',
        '/v1/workspaces/ws-1/my-tasks/subscribed',
        '/v1/workspaces/ws-1/saved-views/view-1/tasks',
        '/v1/workspaces/ws-1/triage'
      ])
    })
  )

  it('applies each change to the Task as it will be', () => {
    expect(applyTaskChange(task, { kind: 'edit', edit: { description: '', expectedRevision: 4 } })).not.toHaveProperty(
      'description'
    )
    const scoped = { ...task, promise: 'It ships.', outOfScope: ['PDF'] }

    expect(applyTaskChange(scoped, { kind: 'edit', edit: { title: 'Ship' } })).toMatchObject({
      title: 'Ship',
      promise: 'It ships.',
      outOfScope: ['PDF']
    })
    expect(applyTaskChange(scoped, { kind: 'edit', edit: { promise: 'It sails.', outOfScope: [] } })).toMatchObject({
      promise: 'It sails.',
      outOfScope: []
    })
    expect(applyTaskChange(scoped, { kind: 'edit', edit: { promise: '' } })).not.toHaveProperty('promise')
    expect(applyTaskChange(task, { kind: 'assignee' })).not.toHaveProperty('assigneeId')
    expect(applyTaskChange(task, { kind: 'repository', repoBindingId: 'web' })).toMatchObject({ repoBindingId: 'web' })
    expect(applyTaskChange(task, { kind: 'priority', priority: 'high' })).toMatchObject({ priority: 'high' })
  })
})
