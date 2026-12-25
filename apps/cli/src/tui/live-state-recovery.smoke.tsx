import { testRender } from '@opentui/solid'
import { createLiveProjectionState } from '@kitman/live'
import type { Task } from '@kitman/core'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { CliError } from '../errors'
import { KitmanTuiApp, type KitmanTuiRuntime } from './app'
import type { TuiLiveAdapter } from './live-adapter'
import { waitForFrame } from './smoke-support'

const firstTask = task({ id: 'task-1', title: 'First live Task' })

const secondTask = task({ id: 'task-2', title: 'Second live Task' })

let syncCount = 0

// The first sync fails; the next one succeeds and must clear the degraded state.
const liveAdapter: TuiLiveAdapter = {
  state: () => 'caught_up',
  snapshot: () => ({ state: 'caught_up', projections: createLiveProjectionState(), subscriptionScopes: [] }),
  sync: () =>
    Effect.suspend(() => {
      syncCount += 1

      return syncCount === 1 ? Effect.fail(new CliError({ message: 'temporary live failure' })) : Effect.void
    }),
  dispose: Effect.void
}

const runtime: KitmanTuiRuntime = {
  loadTeam: () =>
    Effect.succeed({
      apiUrl: 'https://api.kitman.test',
      workspaceId: 'ws_1',
      teamId: 'team-1',
      tasks: [firstTask, secondTask]
    }),
  loadDetails: taskId =>
    Effect.succeed({
      task: taskId === secondTask.id ? secondTask : firstTask,
      threadEntries: [],
      links: [],
      assets: [],
      sessions: []
    }),
  answerQuestion: () => Effect.void,
  loadAgents: () => Effect.succeed({ defaultProfileId: 'custom', localProfiles: [], remoteAgents: [] }),
  connectLive: () => Effect.succeed(liveAdapter)
}

const program = Effect.gen(function* () {
  const renderResult = yield* Effect.acquireRelease(
    Effect.promise(() => testRender(() => <KitmanTuiApp runtime={runtime} />, { width: 120, height: 32 })),
    result => Effect.sync(() => result.renderer.destroy())
  )

  yield* waitForFrame(renderResult, 'Live degraded')
  yield* Effect.promise(() => renderResult.mockInput.pressKeys(['j']))
  yield* waitForFrame(renderResult, 'Second live Task')
  yield* waitForFrame(renderResult, 'Live caught up')
  yield* Console.log('KitmanTuiApp live recovery ok')
})

await Effect.runPromise(Effect.scoped(program))

function task(overrides: Pick<Task, 'id' | 'title'>): Task {
  return {
    id: overrides.id,
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    number: 1,
    priority: 'none',
    creator: { type: 'human', id: 'user-1' },
    origin: { kind: 'manual' },
    revision: 1,
    title: overrides.title,
    state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' },
    projectedStatus: shownTaskStatus({ name: 'Todo', category: 'unstarted' }),
    acceptanceCriteria: [],
    labels: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
}
