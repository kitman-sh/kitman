// #region test
import { expect, test } from 'bun:test'
import { testLoop } from '@kitman-sh/sdk/loop'
import type { CallableLoop } from '@kitman/core/kit-declarations'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import routeProject from './route-project'

const errand: CallableLoop = {
  id: 'errand',
  title: 'Errand',
  input: [{ name: 'words', description: 'What to do.', type: 'string', required: true }],
  inputSchema: { type: 'object', properties: { words: { type: 'string' } }, required: ['words'] },
  output: { type: 'object' },
  ends: [{ statuses: ['done'] }],
  capabilities: ['agent_work']
}

test('calls the Loop the router picked for each Task, by id', async () => {
  const run = await Effect.runPromise(
    testLoop(routeProject, {
      input: { projectId: 'project-1' },
      activities: { loopCatalog: { callable: () => Effect.succeed({ loops: [errand] }) } },
      outputs: {
        pick: {
          picks: [
            { taskId: 'task-1', loop: 'errand', input: { words: 'Rename the flag' }, why: 'A small change' },
            { taskId: 'task-2', loop: 'nowhere', input: {}, why: 'Not listed' }
          ]
        }
      },
      children: { 'run:task-1': { status: 'done' } }
    })
  )

  expect(run.result).toEqual(Exit.succeed({ routed: [{ taskId: 'task-1', loop: 'errand', ended: 'done' }] }))
  expect(run.childLaunches.map(launch => launch.input)).toEqual([{ words: 'Rename the flag', taskId: 'task-1' }])
})
// #endregion
