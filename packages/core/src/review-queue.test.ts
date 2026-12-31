import { describe, expect, test } from 'vitest'
import type { ReadQuestion } from './loop'
import type { Memory } from './memory'
import { buildReviewQueue, type ReviewQueueSnapshot } from './review-queue'
import { shownRunStatus } from './run-status.test-support'
import { shownTaskStatus } from './task-status.test-support'

const question = (id: string, runId: string, createdAt: string, fields: Partial<ReadQuestion> = {}): ReadQuestion => ({
  id,
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  runId,
  stepKey: 'scope',
  waitId: id,
  prompt: `Question ${id}?`,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['ada'], allowWorkspaceAdmins: true },
  status: 'open',
  heldTasks: [],
  heldCount: 0,
  createdAt,
  updatedAt: createdAt,
  ...fields
})

const memory = (id: string, createdAt: string, fields: Partial<Memory> = {}): Memory => ({
  id,
  workspaceId: 'workspace-1',
  scopeType: 'workspace',
  scopeId: 'workspace-1',
  kind: 'rule',
  content: `Memory ${id}`,
  status: 'proposed',
  confidence: 'medium',
  createdByActorType: 'human',
  createdByActorId: 'bob',
  createdAt,
  updatedAt: createdAt,
  ...fields
})

const buildStatus = shownRunStatus('needs_you')

const taskStatus = shownTaskStatus({ name: 'In Progress', category: 'started' })

const snapshot = (fields: Partial<ReviewQueueSnapshot>): ReviewQueueSnapshot => ({
  tasks: [{ id: 'task-1', key: 'ENG-1', title: 'Add the queue' }],
  runs: [
    { id: 'build-1', loopId: 'build', loopTitle: 'Build', taskId: 'task-1', requestedByUserId: 'ada' },
    { id: 'plan-1', loopId: 'plan', loopTitle: 'Plan', requestedByUserId: 'bob' }
  ],
  statuses: { tasks: new Map([['task-1', taskStatus]]), runs: new Map([['build-1', buildStatus]]) },
  people: [
    { id: 'ada', name: 'Ada Lovelace' },
    { id: 'bob', name: 'Bob Smith' }
  ],
  questions: [],
  planRunIds: [],
  changeRequests: [],
  memories: [],
  ...fields
})

describe('buildReviewQueue', () => {
  test('lists every kind of item that waits on a person, oldest first', () => {
    const queue = buildReviewQueue(
      snapshot({
        questions: [
          question('q-build', 'build-1', '2026-11-20T10:00:00.000Z'),
          question('q-plan', 'plan-1', '2026-11-20T08:00:00.000Z')
        ],
        planRunIds: ['plan-1'],
        changeRequests: [
          {
            runId: 'build-1',
            askedAt: '2026-11-20T09:00:00.000Z',
            head: 'abc123',
            changeRequest: { id: 'cr-1', title: 'KIT-1 Add the queue', url: 'https://forge.test/mr/1', status: 'open' },
            reviews: []
          }
        ],
        memories: [memory('m-1', '2026-11-20T07:00:00.000Z')]
      })
    )

    expect(queue.items.map(item => [item.kind, item.key])).toEqual([
      ['memory', 'memory:m-1'],
      ['plan', 'question:q-plan'],
      ['change_request', 'change_request:cr-1'],
      ['question', 'question:q-build']
    ])
  })

  test("names each item's Task, Run, age and who asked", () => {
    const queue = buildReviewQueue(
      snapshot({
        changeRequests: [
          {
            runId: 'build-1',
            askedAt: '2026-11-20T09:00:00.000Z',
            head: 'abc123',
            changeRequest: { id: 'cr-1', title: 'KIT-1 Add the queue', url: 'https://forge.test/mr/1', status: 'open' },
            reviews: []
          }
        ]
      })
    )

    expect(queue.items[0]).toEqual({
      key: 'change_request:cr-1',
      kind: 'change_request',
      title: 'KIT-1 Add the queue',
      subject: { run: buildStatus, task: taskStatus },
      task: { id: 'task-1', key: 'ENG-1', title: 'Add the queue' },
      run: { id: 'build-1', loopId: 'build', loopTitle: 'Build' },
      askedBy: { kind: 'run', name: 'Build', onBehalfOf: 'Ada Lovelace' },
      askedAt: '2026-11-20T09:00:00.000Z',
      changeRequest: {
        id: 'cr-1',
        title: 'KIT-1 Add the queue',
        url: 'https://forge.test/mr/1',
        status: 'open',
        head: 'abc123'
      }
    })
  })

  test('a ChangeRequest no Run waits on is asked by the Run or the person that opened it, with its own Task', () => {
    const changeRequest = (id: string) => ({
      id,
      title: id,
      url: `https://forge.test/mr/${id}`,
      status: 'open' as const
    })

    const queue = buildReviewQueue(
      snapshot({
        tasks: [
          { id: 'task-1', key: 'ENG-1', title: 'Add the queue' },
          { id: 'task-2', key: 'ENG-2', title: 'Fix the queue' }
        ],
        changeRequests: [
          {
            runId: 'build-1',
            taskId: 'task-2',
            askedAt: '2026-11-20T09:00:00.000Z',
            changeRequest: changeRequest('cr-run'),
            reviews: []
          },
          {
            openedByUserId: 'bob',
            askedAt: '2026-11-20T10:00:00.000Z',
            changeRequest: changeRequest('cr-person'),
            reviews: []
          }
        ]
      })
    )

    expect(queue.items.map(item => [item.key, item.task?.key, item.run?.id, item.askedBy])).toEqual([
      ['change_request:cr-run', 'ENG-2', 'build-1', { kind: 'run', name: 'Build', onBehalfOf: 'Ada Lovelace' }],
      ['change_request:cr-person', undefined, undefined, { kind: 'person', name: 'Bob Smith' }]
    ])
  })

  test('a person approving or requesting changes at the head under review takes a ChangeRequest out of the queue', () => {
    const waiting = (id: string, fields: Partial<ReviewQueueSnapshot['changeRequests'][number]>) => ({
      askedAt: '2026-11-20T09:00:00.000Z',
      changeRequest: { id, title: id, url: `https://forge.test/mr/${id}`, status: 'open' as const },
      reviews: [],
      ...fields
    })

    const queue = buildReviewQueue(
      snapshot({
        changeRequests: [
          waiting('changes-at-awaited', {
            head: 'abc123',
            reviews: [{ outcome: 'changes_requested', headCommitSha: 'ABC123', createdAt: '2026-11-20T09:30:00.000Z' }]
          }),
          waiting('approved-at-current', {
            currentHead: 'def456',
            reviews: [{ outcome: 'approved', headCommitSha: 'def456', createdAt: '2026-11-20T09:30:00.000Z' }]
          }),
          waiting('reviewed-an-older-head', {
            currentHead: 'def456',
            reviews: [{ outcome: 'changes_requested', headCommitSha: 'abc123', createdAt: '2026-11-20T09:30:00.000Z' }]
          }),
          waiting('pushed-past-the-awaited-head', {
            head: 'abc123',
            currentHead: 'def456',
            reviews: [{ outcome: 'changes_requested', headCommitSha: 'abc123', createdAt: '2026-11-20T09:30:00.000Z' }]
          }),
          waiting('reviewed-the-current-head-a-run-has-not-reached', {
            head: 'abc123',
            currentHead: 'def456',
            reviews: [{ outcome: 'changes_requested', headCommitSha: 'def456', createdAt: '2026-11-20T09:30:00.000Z' }]
          }),
          waiting('only-commented', {
            currentHead: 'def456',
            reviews: [{ outcome: 'commented', headCommitSha: 'def456', createdAt: '2026-11-20T09:30:00.000Z' }]
          }),
          waiting('no-head-reviewed-since', {
            reviews: [{ outcome: 'changes_requested', createdAt: '2026-11-20T09:30:00.000Z' }]
          })
        ]
      })
    )

    expect(queue.items.map(item => item.key)).toEqual([
      'change_request:only-commented',
      'change_request:pushed-past-the-awaited-head',
      'change_request:reviewed-an-older-head'
    ])
  })

  test("a Question in a Run that stored a plan reviews the plan; the Run's Task is the Question's", () => {
    const queue = buildReviewQueue(
      snapshot({
        questions: [question('q-1', 'build-1', '2026-11-20T10:00:00.000Z')],
        planRunIds: ['build-1']
      })
    )

    expect(queue.items[0]).toMatchObject({
      kind: 'plan',
      title: 'Question q-1?',
      task: { key: 'ENG-1' },
      askedBy: { kind: 'run', name: 'Build', onBehalfOf: 'Ada Lovelace' },
      question: { id: 'q-1' }
    })
  })

  test('a Memory names the person who proposed it, or the Run that did, and its Task when it is about one', () => {
    const queue = buildReviewQueue(
      snapshot({
        memories: [
          memory('m-person', '2026-11-20T07:00:00.000Z', { scopeType: 'task', scopeId: 'task-1' }),
          memory('m-run', '2026-11-20T08:00:00.000Z', {
            createdByActorType: 'agent',
            createdByActorId: 'agent-1',
            sourceType: 'run',
            sourceId: 'plan-1'
          }),
          memory('m-agent', '2026-11-20T09:00:00.000Z', { createdByActorType: 'agent', createdByActorId: 'agent-1' })
        ]
      })
    )

    expect(queue.items.map(item => [item.key, item.task?.key, item.run?.id, item.askedBy])).toEqual([
      ['memory:m-person', 'ENG-1', undefined, { kind: 'person', name: 'Bob Smith' }],
      ['memory:m-run', undefined, 'plan-1', { kind: 'run', name: 'Plan', onBehalfOf: 'Bob Smith' }],
      ['memory:m-agent', undefined, undefined, { kind: 'agent', name: 'An agent' }]
    ])
  })

  test('gives each item the status of its Run and Task, and a Memory none', () => {
    const queue = buildReviewQueue(
      snapshot({
        questions: [
          question('q-build', 'build-1', '2026-11-20T07:00:00.000Z'),
          question('q-unread', 'unread-run', '2026-11-20T08:00:00.000Z')
        ],
        changeRequests: [
          {
            taskId: 'task-1',
            openedByUserId: 'bob',
            askedAt: '2026-11-20T09:00:00.000Z',
            changeRequest: { id: 'cr-1', title: 'Add the queue', url: 'https://forge.test/mr/1', status: 'open' },
            reviews: []
          }
        ],
        memories: [
          memory('m-1', '2026-11-20T10:00:00.000Z', {
            scopeType: 'task',
            scopeId: 'task-1',
            sourceType: 'run',
            sourceId: 'build-1'
          })
        ]
      })
    )

    expect(queue.items.map(item => [item.key, item.subject])).toEqual([
      ['question:q-build', { run: buildStatus, task: taskStatus }],
      ['question:q-unread', {}],
      ['change_request:cr-1', { task: taskStatus }],
      ['memory:m-1', {}]
    ])
  })

  test('a person no longer in the Workspace is still shown as someone', () => {
    const queue = buildReviewQueue(snapshot({ people: [], memories: [memory('m-1', '2026-11-20T07:00:00.000Z')] }))

    expect(queue.items[0]?.askedBy).toEqual({ kind: 'person', name: 'A person' })
  })
})
