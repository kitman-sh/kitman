import { AsyncResult, AtomRegistry } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { auditTaskTitlesAtom } from './audit-atoms'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'

const notFound = () =>
  new Response(encodeJsonStringSync({ error: { code: 'NotFound', message: 'Task not found.' } }), { status: 404 })

describe('the Audit log Task titles', () => {
  it.effect(
    'read each named Task through the Workspace, whatever its Team, and leave out ones the person cannot read',
    () =>
      Effect.gen(function* () {
        const requests: string[] = []

        const titles = new Map([
          ['task-1', { team: 'team-a', title: 'Ship it' }],
          ['task-2', { team: 'team-b', title: 'Fix login' }]
        ])

        const fetchFake = (input: RequestInfo | URL) => {
          const path = new URL(input instanceof Request ? input.url : String(input)).pathname

          const taskId = path.split('/').at(-1) ?? ''
          const task = titles.get(taskId)

          requests.push(path)

          return Promise.resolve(
            task === undefined ? notFound() : new Response(encodeJsonStringSync({ id: taskId, title: task.title }))
          )
        }

        const registry = AtomRegistry.make({
          initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
        })

        const read = auditTaskTitlesAtom('ws-1')('task-1,task-2,task-private')

        registry.mount(read)
        const result = yield* AtomRegistry.getResult(registry, read, { suspendOnWaiting: true })

        expect(result).toEqual([
          { taskId: 'task-1', title: 'Ship it' },
          { taskId: 'task-2', title: 'Fix login' }
        ])
        expect(requests.toSorted()).toEqual([
          '/v1/workspaces/ws-1/tasks/task-1',
          '/v1/workspaces/ws-1/tasks/task-2',
          '/v1/workspaces/ws-1/tasks/task-private'
        ])
        expect(AsyncResult.isSuccess(registry.get(read))).toBe(true)
      })
  )
})
