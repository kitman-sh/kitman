import { describe, expect, test } from 'vitest'
import { buildMyTeams, type MyTeamsSnapshot } from './my-teams'
import type { ReadQuestion, Run } from './loop'
import { shownRunStatus } from './run-status.test-support'

type MyTeamsRun = MyTeamsSnapshot['runs'][number]

const now = '2026-10-09T12:00:00.000Z'

/** A Run of Task `task-<id>`, or of no Task when `fields.taskId` is null. */
const run = (
  id: string,
  status: Run['status'],
  { taskId = `task-${id}`, ...fields }: Omit<Partial<MyTeamsRun>, 'taskId'> & { readonly taskId?: string | null } = {}
): MyTeamsRun => ({
  id,
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  ...(taskId === null ? undefined : { taskId }),
  loopId: 'build',
  resourceVersion: 1,
  status,
  trigger: { event: 'manual', eventId: 'event-1', occurredAt: '2026-10-09T10:00:00.000Z', metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: '2026-10-09T10:00:00.000Z',
  updatedAt: '2026-10-09T11:00:00.000Z',
  display: { state: 'running', retried: false },
  projectedStatus: shownRunStatus(),
  ...fields
})

const question = (
  id: string,
  runId: string,
  taskId: string,
  status: ReadQuestion['status'] = 'open'
): ReadQuestion => ({
  id,
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskId,
  runId,
  stepKey: 'scope',
  waitId: id,
  prompt: 'Which scope?',
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status,
  heldTasks: [],
  heldCount: 0,
  createdAt: '2026-10-09T11:30:00.000Z',
  updatedAt: '2026-10-09T11:30:00.000Z'
})

const task = (
  id: string,
  fields: Partial<MyTeamsSnapshot['tasks'][number]> = {}
): MyTeamsSnapshot['tasks'][number] => ({
  id,
  teamId: 'team-1',
  title: `Task ${id}`,
  key: `ENG-${id.replace(/\D/g, '') || '1'}`,
  team: { id: 'team-1', key: 'ENG', name: 'Engineering' },
  state: { name: 'Todo', category: 'unstarted' },
  ...fields
})

const snapshot = (fields: Partial<MyTeamsSnapshot>): MyTeamsSnapshot => ({
  now,
  tasks: [],
  runs: [],
  questions: [],
  changeRequests: [],
  proposals: [],
  escalatedRunIds: [],
  ...fields
})

const sectionOf = (myTeams: ReturnType<typeof buildMyTeams>, cardId: string) =>
  (['needsYou', 'waitingOnYou', 'working', 'finished'] as const).find(section =>
    myTeams[section].some(card => card.id === cardId)
  )

describe('buildMyTeams', () => {
  test('places each card by what it waits on', () => {
    const myTeams = buildMyTeams(
      snapshot({
        tasks: ['asked', 'failed', 'stopped', 'review', 'proposal', 'running', 'pending', 'done', 'old'].map(id =>
          task(`task-${id}`)
        ),
        runs: [
          run('asked', 'running'),
          run('failed', 'failed', { failureSummary: 'Lint failed' }),
          run('stopped', 'canceled'),
          run('review', 'completed', { completedAt: '2026-10-09T11:00:00.000Z' }),
          run('running', 'running', { waiting: [{ kind: 'clock', name: 'nap', firesAt: now }] }),
          run('pending', 'pending'),
          run('done', 'completed', { completedAt: '2026-10-08T12:00:00.000Z' }),
          run('old', 'completed', { completedAt: '2026-09-01T12:00:00.000Z' })
        ],
        questions: [question('question-1', 'asked', 'task-asked')],
        changeRequests: [
          { id: 'cr-1', taskId: 'task-review', title: 'Fix it', url: 'https://code/1', status: 'open', updatedAt: now },
          { id: 'cr-2', taskId: 'task-done', title: 'Merged', url: 'https://code/2', status: 'merged', updatedAt: now }
        ],
        proposals: [{ id: 'proposal-1', taskId: 'task-proposal', title: 'Raise the limit' }]
      })
    )

    expect({
      asked: sectionOf(myTeams, 'task-asked'),
      failed: sectionOf(myTeams, 'task-failed'),
      stopped: sectionOf(myTeams, 'task-stopped'),
      review: sectionOf(myTeams, 'task-review'),
      proposal: sectionOf(myTeams, 'task-proposal'),
      running: sectionOf(myTeams, 'task-running'),
      pending: sectionOf(myTeams, 'task-pending'),
      done: sectionOf(myTeams, 'task-done'),
      old: sectionOf(myTeams, 'task-old')
    }).toEqual({
      asked: 'needsYou',
      failed: 'needsYou',
      stopped: 'needsYou',
      review: 'waitingOnYou',
      proposal: 'waitingOnYou',
      running: 'working',
      pending: 'working',
      done: 'finished',
      old: undefined
    })
  })

  test('gives a Task one card carrying its Runs, placed by its latest Run', () => {
    const myTeams = buildMyTeams(
      snapshot({
        tasks: [task('task-1')],
        runs: [
          run('first', 'failed', { taskId: 'task-1', createdAt: '2026-10-09T09:00:00.000Z' }),
          run('retry', 'running', { taskId: 'task-1', createdAt: '2026-10-09T10:30:00.000Z' })
        ]
      })
    )

    expect(myTeams.needsYou).toEqual([])
    expect(myTeams.working.map(card => card.runs.map(entry => entry.id))).toEqual([['retry', 'first']])
  })

  test('leaves Needs you as soon as the Question is answered, with nothing to acknowledge', () => {
    const asked = snapshot({
      tasks: [task('task-1')],
      runs: [run('run-1', 'running', { taskId: 'task-1' })],
      questions: [question('question-1', 'run-1', 'task-1')]
    })

    expect(sectionOf(buildMyTeams(asked), 'task-1')).toBe('needsYou')
    expect(sectionOf(buildMyTeams({ ...asked, questions: [] }), 'task-1')).toBe('working')
  })

  test('shows a Run in no Team on a card in no Team', () => {
    const { teamId: _task, ...unplaced } = task('task-1')
    const { teamId: _run, ...outside } = run('run-1', 'running', { taskId: 'task-1' })
    const teamless = snapshot({ tasks: [unplaced], runs: [outside] })

    expect(buildMyTeams(teamless).working).toMatchObject([{ id: 'task-1' }])
    expect(buildMyTeams(teamless).working[0]).not.toHaveProperty('teamId')
  })

  test('puts a done or canceled Task in Finished, not Working, though its latest Run is still unsettled', () => {
    const myTeams = buildMyTeams(
      snapshot({
        tasks: [
          task('task-done', { state: { name: 'Done', category: 'completed' } }),
          task('task-canceled', { state: { name: 'Canceled', category: 'canceled' } }),
          task('task-old', { state: { name: 'Done', category: 'completed' } })
        ],
        runs: [
          run('done', 'pending', { display: { state: 'queued', retried: false } }),
          run('canceled', 'running'),
          run('old', 'pending', { updatedAt: '2026-09-01T12:00:00.000Z' })
        ]
      })
    )

    expect({
      done: sectionOf(myTeams, 'task-done'),
      canceled: sectionOf(myTeams, 'task-canceled'),
      old: sectionOf(myTeams, 'task-old')
    }).toEqual({ done: 'finished', canceled: 'finished', old: undefined })
  })

  test('gives a Run with no Task a card of its own', () => {
    const myTeams = buildMyTeams(snapshot({ runs: [run('review-1', 'running', { taskId: null })] }))

    expect(myTeams.working).toMatchObject([{ id: 'run:review-1', runs: [{ id: 'review-1' }] }])
    expect(myTeams.working[0]?.task).toBeUndefined()
  })

  test('puts a closed Run in Finished while its Closure is recent, whatever it was waiting on', () => {
    const closure = (kind: 'complete' | 'abandoned', closedAt: string) => ({
      kind,
      closedByUserId: 'user-1',
      closedAt
    })

    const myTeams = buildMyTeams(
      snapshot({
        tasks: [task('task-failed'), task('task-review'), task('task-old')],
        runs: [
          run('failed', 'failed', { closure: closure('complete', '2026-10-09T11:30:00.000Z') }),
          run('review', 'completed', {
            completedAt: '2026-10-09T11:00:00.000Z',
            closure: closure('abandoned', '2026-10-09T11:30:00.000Z')
          }),
          run('old', 'failed', { closure: closure('abandoned', '2026-09-01T12:00:00.000Z') })
        ],
        changeRequests: [
          { id: 'cr-1', taskId: 'task-review', title: 'Fix it', url: 'https://code/1', status: 'open', updatedAt: now }
        ]
      })
    )

    expect({
      failed: sectionOf(myTeams, 'task-failed'),
      review: sectionOf(myTeams, 'task-review'),
      old: sectionOf(myTeams, 'task-old')
    }).toEqual({ failed: 'finished', review: 'finished', old: undefined })
  })

  test('keeps a Task with an open ChangeRequest in Waiting on you once nothing else places it', () => {
    const closure = { kind: 'complete', closedByUserId: 'user-1', closedAt: '2026-09-01T12:00:00.000Z' } as const
    const changed = '2026-09-02T12:00:00.000Z'

    const open = (taskId: string) =>
      ({
        id: `cr-${taskId}`,
        taskId,
        title: 'Fix it',
        url: 'https://code/1',
        status: 'open',
        updatedAt: changed
      }) as const

    const myTeams = buildMyTeams(
      snapshot({
        tasks: [task('task-runless'), task('task-old'), task('task-closed'), task('task-merged')],
        runs: [
          run('old', 'completed', { completedAt: '2026-09-01T12:00:00.000Z', updatedAt: '2026-09-01T12:00:00.000Z' }),
          run('closed', 'completed', { completedAt: '2026-09-01T11:00:00.000Z', closure }),
          run('merged', 'completed', { completedAt: '2026-09-01T12:00:00.000Z' })
        ],
        changeRequests: [
          open('task-runless'),
          open('task-old'),
          open('task-closed'),
          { ...open('task-merged'), status: 'merged' }
        ]
      })
    )

    expect({
      runless: sectionOf(myTeams, 'task-runless'),
      old: sectionOf(myTeams, 'task-old'),
      closed: sectionOf(myTeams, 'task-closed'),
      merged: sectionOf(myTeams, 'task-merged')
    }).toEqual({ runless: 'waitingOnYou', old: 'waitingOnYou', closed: 'waitingOnYou', merged: undefined })
    expect(myTeams.waitingOnYou.find(card => card.id === 'task-runless')).toMatchObject({
      task: { id: 'task-runless' },
      runs: [],
      changeRequests: [{ id: 'cr-task-runless' }],
      updatedAt: changed
    })
  })

  test('puts a completed Run that is not aligned in Needs you, unless a person closed it', () => {
    const alignment = (verdict: 'aligned' | 'not_aligned' | 'unverified') => ({
      verdict,
      reasons: verdict === 'not_aligned' ? ['Not done: Admins log in'] : [],
      intentVersion: 1,
      judgedAt: '2026-10-09T11:10:00.000Z'
    })

    const completed = (id: string, fields: Partial<Run>) =>
      run(id, 'completed', { completedAt: '2026-10-09T11:00:00.000Z', ...fields })

    const myTeams = buildMyTeams(
      snapshot({
        tasks: [
          task('task-drifted'),
          task('task-review'),
          task('task-aligned'),
          task('task-unverified'),
          task('task-closed')
        ],
        runs: [
          completed('drifted', { alignment: alignment('not_aligned') }),
          completed('review', { alignment: alignment('not_aligned') }),
          completed('aligned', { alignment: alignment('aligned') }),
          completed('unverified', { alignment: alignment('unverified') }),
          completed('closed', {
            alignment: alignment('not_aligned'),
            closure: { kind: 'complete', closedByUserId: 'user-1', closedAt: '2026-10-09T11:30:00.000Z' }
          })
        ],
        changeRequests: [
          { id: 'cr-1', taskId: 'task-review', title: 'Fix it', url: 'https://code/1', status: 'open', updatedAt: now }
        ]
      })
    )

    expect({
      drifted: sectionOf(myTeams, 'task-drifted'),
      review: sectionOf(myTeams, 'task-review'),
      aligned: sectionOf(myTeams, 'task-aligned'),
      unverified: sectionOf(myTeams, 'task-unverified'),
      closed: sectionOf(myTeams, 'task-closed')
    }).toEqual({
      drifted: 'needsYou',
      review: 'needsYou',
      aligned: 'finished',
      unverified: 'finished',
      closed: 'finished'
    })
    expect(myTeams.needsYou.find(card => card.id === 'task-drifted')?.runs[0]?.alignment?.reasons).toEqual([
      'Not done: Admins log in'
    ])
  })

  test('puts a card whose latest Run has escalated drift in Needs you, unless a person closed it', () => {
    const closure = { kind: 'complete', closedByUserId: 'user-1', closedAt: '2026-10-09T11:30:00.000Z' } as const

    const myTeams = buildMyTeams(
      snapshot({
        tasks: [task('task-working'), task('task-done'), task('task-closed'), task('task-superseded')],
        runs: [
          run('working', 'running'),
          run('done', 'completed', { completedAt: '2026-10-09T11:00:00.000Z' }),
          run('closed', 'completed', { completedAt: '2026-10-09T11:00:00.000Z', closure }),
          run('superseded', 'completed', { createdAt: '2026-10-09T09:00:00.000Z' }),
          run('rerun', 'running', { taskId: 'task-superseded', createdAt: '2026-10-09T10:00:00.000Z' })
        ],
        escalatedRunIds: ['working', 'done', 'closed', 'superseded']
      })
    )

    expect({
      working: sectionOf(myTeams, 'task-working'),
      done: sectionOf(myTeams, 'task-done'),
      closed: sectionOf(myTeams, 'task-closed'),
      superseded: sectionOf(myTeams, 'task-superseded')
    }).toEqual({ working: 'needsYou', done: 'needsYou', closed: 'finished', superseded: 'working' })
  })

  test('puts the most recently moved card first', () => {
    const myTeams = buildMyTeams(
      snapshot({
        tasks: [task('task-a'), task('task-b')],
        runs: [
          run('a', 'running', { updatedAt: '2026-10-09T11:00:00.000Z' }),
          run('b', 'running', { updatedAt: '2026-10-09T11:50:00.000Z' })
        ]
      })
    )

    expect(myTeams.working.map(card => card.id)).toEqual(['task-b', 'task-a'])
  })
})
