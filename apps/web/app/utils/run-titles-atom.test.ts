import { AtomRegistry } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'
import { runTitlesAtom } from './task-atoms'

const at = '2026-11-14T14:00:00.000Z'

const overview = (runId: string, loopTitle: string) => ({
  run: {
    id: runId,
    workspaceId: 'ws-1',
    loopId: 'plan',
    resourceVersion: 1,
    status: 'succeeded',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: at,
    updatedAt: at
  },
  header: { loopTitle },
  display: { state: 'succeeded', retried: false },
  graph: { columns: [], needs: [] },
  steps: [],
  questions: [],
  children: [],
  activities: [],
  artifacts: [],
  findings: [],
  events: [],
  evidence: [],
  steers: [],
  waiting: [],
  closures: []
})

describe('the Loop titles of the Runs an Activity names', () => {
  it.effect('reads each Run by id, and leaves out a Run the reader may not read', () =>
    Effect.gen(function* () {
      const requests: string[] = []

      const fetchFake = (input: RequestInfo | URL) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname

        requests.push(path)

        return Promise.resolve(
          path === '/v1/runs/run-plan/overview'
            ? new Response(encodeJsonStringSync(overview('run-plan', 'Plan')))
            : Response.json({ error: { code: 'Forbidden', message: 'No' } }, { status: 403 })
        )
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const titles = runTitlesAtom('run-hidden,run-plan')

      registry.mount(titles)

      const read = yield* AtomRegistry.getResult(registry, titles, { suspendOnWaiting: true })

      expect(read).toEqual(new Map([['run-plan', 'Plan']]))
      expect(requests.toSorted()).toEqual(['/v1/runs/run-hidden/overview', '/v1/runs/run-plan/overview'])
    })
  )
})
