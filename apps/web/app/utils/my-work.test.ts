import type { RunDisplayState, RunListItem } from '@kitman/core'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { describe, expect, test } from 'vitest'
import { myWork } from './my-work'

type State = TeamTask['state']

const state = (id: string, name: string, category: State['category'], position: number): State => ({
  id,
  name,
  category,
  position,
  color: '#888888',
  agentPickup: false
})

const task = (key: string, taskState: State): TeamTask => ({
  id: `id-${key}`,
  key,
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: key,
  acceptanceCriteria: [],
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2' },
  state: taskState,
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  sortKey: 'a',
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  revision: 1
})

const run = (id: string, displayState: RunDisplayState, requestedByUserId?: string): RunListItem => ({
  run: {
    id,
    workspaceId: 'ws-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'running',
    trigger: {
      event: 'manual.requested',
      eventId: `event-${id}`,
      occurredAt: '2026-10-14T00:00:00.000Z',
      metadata: requestedByUserId === undefined ? {} : { requestedByUserId }
    },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-10-14T00:00:00.000Z',
    updatedAt: '2026-10-14T00:00:00.000Z'
  },
  loop: { id: 'build', title: 'Build' },
  display: { state: displayState, retried: false },
  miniGraph: []
})

describe('My work', () => {
  test('groups the Tasks by state, work under way first, and lists the Runs the person owns that still work after them', () => {
    const doing = state('doing', 'In Progress', 'started', 3)
    const review = state('review', 'In Review', 'started', 4)
    const todo = state('todo', 'Todo', 'unstarted', 2)
    const otherTeamTodo = state('web-todo', 'Todo', 'unstarted', 1)
    const backlog = state('backlog', 'Backlog', 'backlog', 1)
    const done = state('done', 'Done', 'completed', 5)

    const sections = myWork(
      [
        task('PLA-1', done),
        task('PLA-2', todo),
        task('PLA-3', review),
        task('PLA-4', doing),
        task('WEB-5', otherTeamTodo),
        task('PLA-6', backlog),
        task('PLA-7', doing)
      ],
      [
        run('run-mine', 'running', 'ada'),
        run('run-asks', 'needs_you', 'ada'),
        run('run-theirs', 'running', 'bob'),
        run('run-done', 'succeeded', 'ada'),
        run('run-nobody', 'queued')
      ],
      'ada'
    )

    expect(
      sections.map(section =>
        section.kind === 'state'
          ? [section.state.name, section.tasks.map(entry => entry.key)]
          : ['runs', section.runs.map(entry => entry.run.id)]
      )
    ).toEqual([
      ['In Progress', ['PLA-4', 'PLA-7']],
      ['In Review', ['PLA-3']],
      ['Todo', ['PLA-2', 'WEB-5']],
      ['Backlog', ['PLA-6']],
      ['Done', ['PLA-1']],
      ['runs', ['run-mine', 'run-asks']]
    ])
  })

  test('leaves out the Runs section when the person owns no working Run, and is empty with nothing at all', () => {
    expect(
      myWork([task('PLA-1', state('todo', 'Todo', 'unstarted', 1))], [run('run-done', 'failed', 'ada')], 'ada')
    ).toMatchObject([{ kind: 'state', state: { name: 'Todo' } }])
    expect(myWork([], [], 'ada')).toEqual([])
  })
})
