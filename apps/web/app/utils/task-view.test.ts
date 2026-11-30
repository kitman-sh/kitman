import type { TeamTask, TeamTaskList } from '@kitman-sh/sdk/effect'
import { describe, expect, test } from '@effect/vitest'
import {
  agentMark,
  assigneeShown,
  batchLabel,
  branchName,
  currentTaskPath,
  activityActor,
  activityIcon,
  actorRunId,
  causeActor,
  causeRunPath,
  describeCause,
  describeChange,
  groupTasks,
  planProperties,
  reactionName,
  noteRunLink,
  relationRows,
  runLink,
  stateItem,
  timeline
} from './task-view'

type State = TeamTaskList['states'][number]

const state = (id: string, category: State['category'], position: number): State => ({
  id,
  name: id,
  category,
  position,
  color: '#94a3b8',
  agentPickup: false
})

const task = (key: string, taskState: State, sortKey: string): TeamTask => ({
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
  sortKey,
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  revision: 1
})

describe('grouping a Team view', () => {
  test('groups Tasks by state, states in category order then workflow position, Tasks by sort key', () => {
    const done = state('done', 'completed', 1)
    const review = state('review', 'started', 5)
    const doing = state('doing', 'started', 4)
    const todo = state('todo', 'unstarted', 9)
    const idle = state('idle', 'backlog', 2)

    const groups = groupTasks(
      [done, review, doing, todo, idle],
      [
        task('PLA-1', done, 'a'),
        task('PLA-2', review, 'b'),
        task('PLA-3', doing, 'Z'),
        task('PLA-4', doing, 'a'),
        task('PLA-5', todo, 'c')
      ]
    )

    expect(groups.map(group => [group.state.id, group.tasks.map(item => item.key)])).toEqual([
      ['todo', ['PLA-5']],
      ['doing', ['PLA-3', 'PLA-4']],
      ['review', ['PLA-2']],
      ['done', ['PLA-1']]
    ])
  })
})

describe('a state menu item', () => {
  test('carries the agent mark when agents pick Tasks up in the state', () => {
    expect(stateItem({ ...state('ready', 'unstarted', 3), agentPickup: true })).toEqual({
      label: 'ready',
      value: 'ready',
      icon: agentMark.icon
    })
    expect(stateItem(state('todo', 'unstarted', 2))).toEqual({ label: 'todo', value: 'todo' })
  })
})

describe('the Task page URL', () => {
  test('replaces an old key with the current one, and leaves the current key alone', () => {
    expect(currentTaskPath('ENG-7', { key: 'PLA-7' })).toBe('/work/tasks/PLA-7')
    expect(currentTaskPath('PLA-7', { key: 'PLA-7' })).toBeUndefined()
  })
})

describe('the branch name', () => {
  test.each([
    { title: 'Fix the login: “Remember me”', expected: 'pla-12-fix-the-login-remember-me' },
    { title: '!!!', expected: 'pla-12' }
  ])('leads with the key for $title', ({ title, expected }) => {
    expect(branchName({ key: 'PLA-12', title })).toBe(expected)
  })
})

describe('the timeline', () => {
  test('merges history and comments oldest first', () => {
    const items = timeline(
      [
        {
          id: 'h1',
          sequence: 1,
          actor: { type: 'human', id: 'user-1' },
          cause: { kind: 'person', userId: 'user-1' },
          occurredAt: '2026-10-13T10:00:00.000Z',
          change: { event: 'TaskCreated', title: 'Ship', stateId: 's2' }
        },
        {
          id: 'h2',
          sequence: 2,
          actor: { type: 'human', id: 'user-1' },
          cause: { kind: 'person', userId: 'user-1' },
          occurredAt: '2026-10-13T12:00:00.000Z',
          change: { event: 'TaskPrioritySet', from: 'none', to: 'high' }
        }
      ],
      [
        {
          id: 'c1',
          workspaceId: 'ws-1',
          taskId: 'task-1',
          kind: 'note',
          content: 'On it',
          metadata: {},
          actorType: 'human',
          actorId: 'user-2',
          createdAt: '2026-10-13T11:00:00.000Z'
        }
      ]
    )

    expect(items.map(item => item.entry.id)).toEqual(['h1', 'c1', 'h2'])
  })

  test('nests each reply under the entry it answers, oldest first, and keeps one whose entry is not shown', () => {
    const note = (id: string, createdAt: string, replyToEntryId?: string) => ({
      id,
      workspaceId: 'ws-1',
      taskId: 'task-1',
      kind: 'note' as const,
      content: id,
      metadata: {},
      actorType: 'human' as const,
      actorId: 'user-2',
      createdAt,
      ...(replyToEntryId === undefined ? undefined : { replyToEntryId })
    })

    const items = timeline(
      [],
      [
        note('c1', '2026-10-13T11:00:00.000Z'),
        note('r2', '2026-10-13T11:20:00.000Z', 'c1'),
        note('r1', '2026-10-13T11:10:00.000Z', 'c1'),
        note('c2', '2026-10-13T11:15:00.000Z'),
        note('lost', '2026-10-13T11:30:00.000Z', 'not-shown')
      ]
    )

    expect(
      items.map(item => [item.entry.id, item.kind === 'comment' ? item.replies.map(reply => reply.id) : []])
    ).toEqual([
      ['c1', ['r1', 'r2']],
      ['c2', []],
      ['lost', []]
    ])
  })
})

describe('a reaction', () => {
  test('is named by its emoji, how many reacted and whether you did', () => {
    expect(reactionName('thumbs_up', 2, true)).toBe('thumbs up, 2, you reacted')
    expect(reactionName('heart', 1, false)).toBe('heart, 1')
  })
})

describe('the property panel', () => {
  const projects = [
    { id: 'p-release', name: 'Release 0.9', milestones: [{ id: 'm-beta', name: 'Beta' }] },
    { id: 'p-billing', name: 'Billing', milestones: [{ id: 'm-invoices', name: 'Invoices' }] }
  ]

  const repositories = [{ id: 'cb-platform', name: 'kitman/platform' }]

  test("offers a Milestone only from the Task's own Project, and none without a Project", () => {
    const planned = planProperties({ projectId: 'p-release', milestoneId: 'm-beta' }, projects, repositories)

    expect(planned.milestone.items.map(item => item.label)).toEqual(['No milestone', 'Beta'])
    expect(planned.milestone.shown).toBe('Beta')
    expect(planProperties({}, projects, repositories).milestone).toMatchObject({
      disabled: true,
      items: [{ label: 'No milestone', value: 'none' }]
    })
  })

  test('shows the Repository under its own label, apart from the Project', () => {
    const planned = planProperties({ projectId: 'p-release', repoBindingId: 'cb-platform' }, projects, repositories)

    expect(planned.project).toMatchObject({ label: 'Project', shown: 'Release 0.9' })
    expect(planned.repository).toMatchObject({ label: 'Repository', shown: 'kitman/platform', value: 'cb-platform' })
    expect(planProperties({}, projects, repositories).repository.shown).toBe('No repository')
  })

  test('shows the agent working on an unassigned Task as its assignee, and the person when there is one', () => {
    const agent = { loop: { title: 'Shepherd' } }

    expect(assigneeShown(undefined, agent)).toEqual({ label: 'Shepherd agent', kind: 'agent' })
    expect(assigneeShown('Ada', agent)).toEqual({ label: 'Ada', kind: 'person' })
    expect(assigneeShown(undefined, undefined)).toEqual({ label: 'Unassigned', kind: 'nobody' })
  })
})

describe('the Relations block', () => {
  test('gives each relation type one row, offering to add those a person can add, and Duplicated by only when held', () => {
    const blocker = { id: 'r1', kind: 'blocks' as const, inverse: true }

    expect(relationRows([blocker]).map(row => [row.label, row.items.map(item => item.id), row.add])).toEqual([
      ['Blocked by', ['r1'], 'blocked-by'],
      ['Blocks', [], 'blocks'],
      ['Related', [], 'related'],
      ['Duplicate of', [], 'duplicate']
    ])
    expect(relationRows([{ id: 'r2', kind: 'duplicate', inverse: true }]).at(-1)).toEqual({
      label: 'Duplicated by',
      items: [{ id: 'r2', kind: 'duplicate', inverse: true }],
      add: undefined
    })
  })
})

describe("a Run's note", () => {
  test('links to the artifact it names on the Run, to the Run without one, and nowhere for a person', () => {
    expect(runLink({ runId: 'run-1', step: 'summary', artifactId: 'artifact-1' })).toEqual({
      to: '/runs/run-1#artifact-artifact-1',
      label: 'Open the artifact'
    })
    expect(runLink({ runId: 'run-1', step: 'summary' })).toEqual({ to: '/runs/run-1', label: 'Open the Run' })
    expect(runLink({})).toBeUndefined()
  })
})

describe('describing a change', () => {
  const names = {
    state: (id: string) => `state ${id}`,
    person: (id: string) => `person ${id}`,
    repository: (id: string) => `repository ${id}`,
    label: (id: string) => `label ${id}`,
    project: (id: string) => `project ${id}`,
    milestone: (id: string) => `milestone ${id}`,
    type: (id: string) => `type ${id}`,
    task: (id: string) => (id === 'known' ? 'WC-1' : undefined)
  }

  test.each([
    [{ event: 'TaskStateChanged', fromStateId: 's2', toStateId: 's4' }, 'moved it from state s2 to state s4'],
    [
      { event: 'TaskStateChanged', fromStateId: 's1', toStateId: 's6', reason: 'Not ours' },
      'moved it from state s1 to state s6: “Not ours”'
    ],
    [{ event: 'TaskUnsnoozed' }, 'woke it from its snooze'],
    [{ event: 'TaskEdited', title: 'Ship', description: '' }, 'renamed it to “Ship” and removed the description'],
    [
      { event: 'TaskEdited', promise: 'It ships.', outOfScope: [] },
      'edited the Promise and edited what is out of scope'
    ],
    [{ event: 'TaskEdited', promise: '' }, 'removed the Promise'],
    [{ event: 'TaskPrioritySet', from: 'none', to: 'high' }, 'set Priority to High'],
    [{ event: 'TaskUnassigned', previousAssigneeId: 'u1' }, 'unassigned person u1'],
    [{ event: 'TaskRepositorySet', previousRepoBindingId: 'web' }, 'took it out of repository web'],
    [{ event: 'TaskLabelsChanged', added: ['a', 'b'], removed: [] }, 'added the Labels label a and label b'],
    [
      { event: 'TaskLabelsChanged', added: ['a'], removed: ['b'] },
      'added the Label label a and removed the Label label b'
    ],
    [{ event: 'TaskPlanned', projectId: 'i1' }, 'put it in the Project project i1'],
    [
      { event: 'TaskPlanned', projectId: 'i1', milestoneId: 'm1' },
      'put it in the Project project i1, Milestone milestone m1'
    ],
    [
      { event: 'TaskPlanned', projectId: 'i1', previousProjectId: 'i1', previousMilestoneId: 'm1' },
      'took it out of the Milestone milestone m1'
    ],
    [{ event: 'TaskPlanned', previousProjectId: 'i1' }, 'took it out of the Project project i1'],
    [
      { event: 'TaskTypeChanged', typeId: 'bug', previousTypeId: 'feature' },
      'changed its Type from type feature to type bug'
    ],
    [{ event: 'TaskParentSet', parentId: 'known' }, 'made it a sub-task of WC-1'],
    [{ event: 'TaskParentSet', parentId: 'gone' }, 'made it a sub-task of another Task'],
    [{ event: 'TaskParentSet', previousParentId: 'gone' }, 'took it out of its parent'],
    [
      { event: 'TaskRelated', relationId: 'r1', kind: 'blocks', otherTask: { id: 'o', key: 'OPS-2' }, inverse: false },
      'marked it as blocking OPS-2'
    ],
    [
      { event: 'TaskRelated', relationId: 'r1', kind: 'blocks', otherTask: { id: 'o', key: 'OPS-2' }, inverse: true },
      'marked it as blocked by OPS-2'
    ],
    [
      {
        event: 'TaskRelated',
        relationId: 'r1',
        kind: 'duplicate',
        otherTask: { id: 'o', key: 'OPS-2' },
        inverse: true
      },
      'marked OPS-2 as a duplicate of it'
    ],
    [
      {
        event: 'TaskUnrelated',
        relationId: 'r1',
        kind: 'related',
        otherTask: { id: 'o', key: 'OPS-2' },
        inverse: false
      },
      'unrelated it from OPS-2'
    ],
    [
      {
        event: 'TaskMovedTeam',
        fromTeamId: 't1',
        toTeamId: 't2',
        fromKey: 'ENG-7',
        toKey: 'OPS-12',
        fromStateId: 's1',
        toStateId: 's2'
      },
      'moved it from ENG-7 to OPS-12, into state s2'
    ],
    [
      {
        event: 'TriageRuleApplied',
        ruleId: 'rule-1',
        ruleName: 'Security',
        teamId: 'team-1',
        actions: [{ kind: 'setPriority', priority: 'high' }]
      },
      'matched it in Triage'
    ]
  ] as const)('%o reads as “%s”', (change, sentence) => {
    expect(describeChange(change, names)).toBe(sentence)
  })
})

describe("a change's cause", () => {
  test.each([
    [{ kind: 'run', runId: 'run-1', milestone: 'started' }, 'as its Run started'],
    [{ kind: 'run', runId: 'run-1', milestone: 'completed' }, 'as its Run completed'],
    [{ kind: 'run', runId: 'run-1', milestone: 'blocked' }, 'as its Run was blocked'],
    [
      { kind: 'change_request', changeRequestId: 'cr-1', milestone: 'change_request_opened' },
      'as its ChangeRequest opened'
    ],
    [{ kind: 'change_request', changeRequestId: 'cr-1', milestone: 'merged' }, 'as its ChangeRequest merged'],
    [
      {
        kind: 'release',
        releaseId: 'release-1',
        release: { repository: 'acme/platform', tag: 'v1.0.0' },
        milestone: 'released'
      },
      'as Release v1.0.0 of acme/platform shipped it'
    ],
    [{ kind: 'release', releaseId: 'release-1', milestone: 'released' }, 'as a Release shipped it'],
    [{ kind: 'run', runId: 'run-1' }, undefined],
    [{ kind: 'person', userId: 'ada' }, undefined]
  ] as const)('names a milestone a Run, ChangeRequest or Release reached: %o', (cause, words) => {
    expect(describeCause(cause)).toBe(words)
  })
})

describe("an Activity entry's icon", () => {
  const entry = (
    change: Parameters<typeof activityIcon>[0]['change'],
    cause: Parameters<typeof activityIcon>[0]['cause'] = { kind: 'system' }
  ) => ({ change, cause })

  test('state changes, Project planning, edits and Runs each have their own icon', () => {
    const icons = [
      activityIcon(entry({ event: 'TaskStateChanged', fromStateId: 's1', toStateId: 's2' })),
      activityIcon(entry({ event: 'TaskPlanned', projectId: 'p1' })),
      activityIcon(entry({ event: 'TaskEdited', title: 'New' })),
      activityIcon(
        entry(
          { event: 'TaskStateChanged', fromStateId: 's1', toStateId: 's2' },
          { kind: 'run', runId: 'run-1', milestone: 'started' }
        )
      )
    ]

    expect(icons).toEqual(['i-lucide-circle-arrow-right', 'i-lucide-folder-kanban', 'i-lucide-pencil', 'i-lucide-play'])
  })

  test('a ChangeRequest milestone shows the ChangeRequest icon', () => {
    expect(
      activityIcon(
        entry(
          { event: 'TaskStateChanged', fromStateId: 's1', toStateId: 's2' },
          { kind: 'change_request', changeRequestId: 'cr-1', milestone: 'merged' }
        )
      )
    ).toBe('i-lucide-git-pull-request')
  })

  test('a change a Run made without reaching a milestone keeps its change icon', () => {
    expect(activityIcon(entry({ event: 'TaskEdited', title: 'New' }, { kind: 'run', runId: 'run-1' }))).toBe(
      'i-lucide-pencil'
    )
  })
})

describe('who an Activity entry names', () => {
  const lookups = {
    person: (id: string) => (id === 'ada' ? 'Ada' : undefined),
    run: (id: string) => (id === 'run-1' ? 'Build' : undefined),
    runner: (agentIdentityId: string) =>
      agentIdentityId === 'identity-1' ? { id: 'runner-1', name: 'Ada’s laptop' } : undefined
  }

  test.each([
    [{ type: 'human', id: 'ada' }, { label: 'Ada' }],
    [{ type: 'human', id: 'gone' }, { label: 'Someone' }],
    [
      { type: 'agent', id: 'run:run-1' },
      { label: 'The Build Run', to: '/runs/run-1' }
    ],
    [
      { type: 'agent', id: 'run:run-9' },
      { label: 'A Run', to: '/runs/run-9' }
    ],
    [
      { type: 'agent', id: 'identity-1' },
      { label: 'Ada’s laptop', to: '/runners?runner=runner-1' }
    ],
    [{ type: 'agent', id: 'tool-1' }, { label: 'An agent' }],
    [{ type: 'delegated_agent', id: 'tool-1' }, { label: 'An agent' }],
    [
      { type: 'delegated_agent', id: 'identity-1' },
      { label: 'Ada’s laptop', to: '/runners?runner=runner-1' }
    ],
    [{ type: 'system', id: 'kitman' }, { label: 'Kitman' }]
  ] as const)('%o reads as %o', (actor, shown) => {
    expect(activityActor(actor, lookups)).toEqual(shown)
  })

  test('a Triage Rule that made the change is named over its actor', () => {
    expect(
      activityActor({ type: 'system', id: 'triage_rule:rule-1' }, lookups, {
        kind: 'triage_rule',
        ruleId: 'rule-1',
        ruleName: 'Security'
      })
    ).toEqual({ label: 'Triage Rule “Security”' })
  })
})

describe("the Run a change's cause names", () => {
  test.each([
    [{ kind: 'run', runId: 'run-1', milestone: 'started' }, '/runs/run-1'],
    [{ kind: 'change_request', changeRequestId: 'cr-1', milestone: 'merged' }, undefined],
    [{ kind: 'person', userId: 'ada' }, undefined]
  ] as const)('%o links to %s', (cause, path) => {
    expect(causeRunPath(cause, { label: 'Ada' })).toBe(path)
  })

  test('is not linked again when the actor already links to that Run', () => {
    expect(
      causeRunPath({ kind: 'run', runId: 'run-1', milestone: 'started' }, { label: 'A Run', to: '/runs/run-1' })
    ).toBeUndefined()
  })
})

describe("a note's Run link", () => {
  const byRun = { label: 'A Run', to: '/runs/run-1' }

  test('is left out when its author already links to the same Run', () => {
    expect(noteRunLink({ runId: 'run-1' }, byRun)).toBeUndefined()
  })

  test('stays when it leads somewhere else, such as an artifact or another Run', () => {
    expect(noteRunLink({ runId: 'run-1', artifactId: 'artifact-1' }, byRun)?.to).toBe('/runs/run-1#artifact-artifact-1')
    expect(noteRunLink({ runId: 'run-2' }, byRun)?.to).toBe('/runs/run-2')
    expect(noteRunLink({ runId: 'run-1' }, { label: 'Ada' })?.to).toBe('/runs/run-1')
  })
})

describe('the Run an actor id names', () => {
  test.each([
    ['run:run-1', 'run-1'],
    ['identity-1', undefined]
  ] as const)('%s names %s', (actorId, runId) => {
    expect(actorRunId(actorId)).toBe(runId)
  })
})

describe('who a cause names', () => {
  test.each([
    [{ kind: 'triage_rule', ruleId: 'rule-1', ruleName: 'Security' }, 'Triage Rule “Security”'],
    [{ kind: 'triage_responsibility', teamId: 'team-1' }, 'Triage duty'],
    [{ kind: 'person', userId: 'ada' }, undefined]
  ] as const)('%o acts as %s', (cause, name) => {
    expect(causeActor(cause)).toBe(name)
  })
})

describe('the batch bar', () => {
  test('each action names how many Tasks it acts on', () => {
    expect(batchLabel('changeState', 3)).toBe('Move 3 Tasks')
    expect(batchLabel('setPriority', 3)).toBe('Set Priority of 3 Tasks')
    expect(batchLabel('setType', 3)).toBe('Set Type of 3 Tasks')
    expect(batchLabel('assign', 3)).toBe('Assign 3 Tasks')
    expect(batchLabel('addLabels', 3)).toBe('Label 3 Tasks')
    expect(batchLabel('removeLabels', 3)).toBe('Unlabel 3 Tasks')
    expect(batchLabel('setRepository', 3)).toBe('Set Repository of 3 Tasks')
    expect(batchLabel('moveToTeam', 3)).toBe('Move 3 Tasks to a Team')
  })

  test('one Task is named in the singular', () => {
    expect(batchLabel('changeState', 1)).toBe('Move 1 Task')
    expect(batchLabel('moveToTeam', 1)).toBe('Move 1 Task to a Team')
  })
})
