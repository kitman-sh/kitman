import { describe, expect, test } from 'vitest'
import * as Result from 'effect/Result'
import {
  CreateTask,
  decideTask,
  defaultWorkflow,
  evolveTask,
  LabelId,
  personOf,
  pickupOwner,
  picksUp,
  ruleMatches,
  TaskId,
  TaskTypeId,
  Team,
  TeamId,
  TeamKey,
  triageIntake,
  TriageRule,
  TriageRuleId,
  triageTurn,
  UserId,
  withoutOnDuty,
  WorkflowStateId,
  Task,
  type TaskEvent,
  type TaskOrigin,
  type TriageAction,
  type TriageCondition,
  type TriageTeam
} from './index'

const at = new Date('2026-10-15T10:00:00.000Z')

const teamOf = (id: string, key: string) =>
  new Team({
    id: TeamId.make(id),
    workspaceId: 'ws-1',
    name: key,
    key: TeamKey.make(key),
    visibility: 'workspace',
    ...defaultWorkflow(
      ['triage', 'backlog', 'todo', 'ready', 'progress', 'review', 'blocked', 'done', 'canceled', 'duplicate'].map(
        name => WorkflowStateId.make(`${id}-${name}`)
      )
    ),
    triageResponsibility: { memberIds: [], index: 0 },
    revision: 1
  })

const eng = teamOf('eng', 'ENG')

const sec = teamOf('sec', 'SEC')

const ops = teamOf('ops', 'OPS')

const ui = LabelId.make('label-ui')

const bug = LabelId.make('label-bug')

/** ENG-7 in Triage, made by Zed from outside the Team with the UI Label at high priority in the web Repository. */
const incoming = (
  fields: { readonly origin?: TaskOrigin; readonly inRepository?: boolean; readonly description?: string } = {}
) => {
  const [created] = Result.getOrThrow(
    decideTask(
      undefined,
      new CreateTask({
        taskId: TaskId.make('task-1'),
        workspaceId: 'ws-1',
        teamId: eng.id,
        title: 'Login page leaks a Security token',
        description: fields.description ?? 'Seen on staging',
        typeId: TaskTypeId.make('type-feature'),
        priority: 'high',
        ...(fields.inRepository === false ? undefined : { repoBindingId: 'web' }),
        labelIds: [ui],
        origin: fields.origin ?? { kind: 'manual' },
        actor: { type: 'human', id: 'zed' },
        at
      }),
      {
        team: eng,
        teamMembers: new Set(['ada']),
        number: 7,
        repositoryExists: true,
        workspaceLabels: new Set([ui]),
        workspaceTypes: new Set(['type-feature'])
      }
    )
  )

  if (created === undefined) throw new Error('no Task')

  return created.task
}

let ruleNumber = 0

const rule = (
  team: Team,
  conditions: readonly TriageCondition[],
  actions: readonly TriageAction[],
  fields: Partial<Pick<TriageRule, 'match' | 'enabled' | 'name'>> = {}
) =>
  new TriageRule({
    id: TriageRuleId.make(`rule-${(ruleNumber += 1)}`),
    workspaceId: 'ws-1',
    teamId: team.id,
    position: ruleNumber,
    name: fields.name ?? `Rule ${ruleNumber}`,
    enabled: fields.enabled ?? true,
    match: fields.match ?? 'all',
    conditions,
    actions: actions.length === 0 ? [{ kind: 'setPriority', priority: 'none' }] : actions
  })

const always: TriageCondition = { field: 'text', text: 'login', negate: false }

const triageTeams = (...entries: readonly (readonly [Team, readonly TriageRule[], (readonly string[])?])[]) =>
  new Map<string, TriageTeam>(
    entries.map(([team, rules, members]) => [team.id, { team, rules, members: new Set(members ?? ['ada']) }])
  )

const intake = (task: Task, teams: ReadonlyMap<string, TriageTeam>) =>
  triageIntake(task, {
    teams,
    number: teamId => (teamId === sec.id ? 3 : 9),
    workspaceMembers: new Set(['ada', 'bob', 'zed']),
    workspaceLabels: new Set([ui, bug]),
    workspaceTypes: new Set(['type-feature', 'type-bug']),
    repositories: new Set(['web', 'api']),
    at
  })

const final = (task: Task, events: readonly TaskEvent[]) => events.reduce(evolveTask, task) ?? task

describe('Triage Rule conditions', () => {
  test.each<[string, TriageCondition, TriageCondition]>([
    [
      'the creator is one of a set',
      { field: 'creator', userIds: [UserId.make('zed'), UserId.make('bob')], negate: false },
      { field: 'creator', userIds: [UserId.make('bob')], negate: false }
    ],
    [
      'the creator is not a member',
      { field: 'creatorIsMember', negate: true },
      { field: 'creatorIsMember', negate: false }
    ],
    [
      'the origin kind is one of a set',
      { field: 'origin', kinds: ['manual', 'event'], negate: false },
      { field: 'origin', kinds: ['launch'], negate: false }
    ],
    [
      'the Task has any of the Labels',
      { field: 'labels', match: 'any', labelIds: [ui, bug], negate: false },
      { field: 'labels', match: 'any', labelIds: [bug], negate: false }
    ],
    [
      'the Task has all of the Labels',
      { field: 'labels', match: 'all', labelIds: [ui], negate: false },
      { field: 'labels', match: 'all', labelIds: [ui, bug], negate: false }
    ],
    [
      'the priority is one of a set',
      { field: 'priority', priorities: ['urgent', 'high'], negate: false },
      { field: 'priority', priorities: ['low'], negate: false }
    ],
    [
      'the repository is one of a set',
      { field: 'repository', repoBindingIds: ['web'], none: false, negate: false },
      { field: 'repository', repoBindingIds: ['api'], none: false, negate: false }
    ],
    [
      'the title or description contains text, ignoring case',
      { field: 'text', text: 'security', negate: false },
      { field: 'text', text: 'billing', negate: false }
    ]
  ])('matches when %s, and the negation the other way round', (_, matching, missing) => {
    const task = incoming()
    const matches = (condition: TriageCondition) => ruleMatches(rule(eng, [condition], []), task, new Set(['ada']))

    expect([matches(matching), matches({ ...matching, negate: !matching.negate })]).toEqual([true, false])
    expect([matches(missing), matches({ ...missing, negate: !missing.negate })]).toEqual([false, true])
  })

  test('matches a Task in no Repository, and text in the description', () => {
    const task = incoming({ inRepository: false, description: 'An SSO problem' })
    const matches = (condition: TriageCondition) => ruleMatches(rule(eng, [condition], []), task, new Set())

    expect(matches({ field: 'repository', repoBindingIds: [], none: true, negate: false })).toBe(true)
    expect(
      ruleMatches(
        rule(eng, [{ field: 'repository', repoBindingIds: [], none: true, negate: false }], []),
        incoming(),
        new Set()
      )
    ).toBe(false)
    expect(matches({ field: 'text', text: 'sso', negate: false })).toBe(true)
  })

  test('needs every condition with all, and one with any', () => {
    const task = incoming()
    const conditions: TriageCondition[] = [always, { field: 'priority', priorities: ['low'], negate: false }]
    const members = new Set(['ada'])

    expect(ruleMatches(rule(eng, conditions, [], { match: 'all' }), task, members)).toBe(false)
    expect(ruleMatches(rule(eng, conditions, [], { match: 'any' }), task, members)).toBe(true)
    expect(ruleMatches(rule(eng, [always, always], [], { match: 'all' }), task, members)).toBe(true)
  })
})

describe('Triage Rule actions', () => {
  test('sets the Task Type, assignee, Labels, priority and repository, recording the rule', () => {
    const applied = rule(
      eng,
      [always],
      [
        { kind: 'setType', typeId: TaskTypeId.make('type-bug') },
        { kind: 'assign', assigneeId: UserId.make('bob') },
        { kind: 'addLabels', labelIds: [bug] },
        { kind: 'setPriority', priority: 'urgent' },
        { kind: 'setRepository', repoBindingId: 'api' }
      ]
    )

    const task = incoming()

    const events = intake(task, triageTeams([eng, [applied]]))

    expect(final(task, events)).toMatchObject({
      typeId: 'type-bug',
      assigneeId: 'bob',
      labelIds: [ui, bug],
      priority: 'urgent',
      repoBindingId: 'api',
      stateCategory: 'triage'
    })
    expect(events.map(event => event._tag)).toEqual([
      'TaskTypeChanged',
      'TaskAssigned',
      'TaskLabelsChanged',
      'TaskPrioritySet',
      'TaskRepositorySet',
      'TriageRuleApplied'
    ])
    expect(events.every(event => event.cause.kind === 'triage_rule' && event.cause.ruleId === applied.id)).toBe(true)
    expect(events.at(-1)).toMatchObject({ ruleId: applied.id, ruleName: applied.name, actions: applied.actions })
  })

  test('clears the repository', () => {
    const task = incoming()

    expect(
      final(task, intake(task, triageTeams([eng, [rule(eng, [always], [{ kind: 'setRepository' }])]]))).repoBindingId
    ).toBe(undefined)
  })

  test('accepts into Ready for agents, which starts the Task Type’s default Loop for its creator', () => {
    const ready = eng.states.find(state => state.agentPickup)
    const task = incoming()

    if (ready === undefined) throw new Error('no pickup state')

    const events = intake(task, triageTeams([eng, [rule(eng, [always], [{ kind: 'accept', stateId: ready.id }])]]))
    const accepted = events.find(event => event._tag === 'TaskStateChanged')

    expect(accepted).toMatchObject({ fromCategory: 'triage', toStateId: ready.id })
    expect(accepted?._tag === 'TaskStateChanged' && picksUp(eng, accepted.fromStateId, accepted.toStateId)).toBe(true)
    expect(
      accepted === undefined
        ? undefined
        : pickupOwner({ mover: personOf(accepted.actor), creator: personOf(accepted.task.creator) })
    ).toBe('zed')
  })

  test('moves the Task to another Team’s Triage under its key there', () => {
    const task = incoming()

    const events = intake(
      task,
      triageTeams([eng, [rule(eng, [always], [{ kind: 'setTeam', teamId: sec.id }])]], [sec, []])
    )

    expect(final(task, events)).toMatchObject({
      teamId: sec.id,
      key: 'SEC-3',
      stateId: 'sec-triage',
      triageReason: 'non_member'
    })
    expect(events.map(event => event._tag)).toEqual(['TaskMovedTeam', 'TriageRuleApplied'])
  })

  test('skips a rule whose action is refused, a disabled rule, and rules once the Task is accepted', () => {
    const task = incoming()
    const stale = rule(eng, [always], [{ kind: 'addLabels', labelIds: [LabelId.make('deleted')] }])
    const off = rule(eng, [always], [{ kind: 'setPriority', priority: 'low' }], { enabled: false })
    const accept = rule(eng, [always], [{ kind: 'accept', stateId: eng.defaultStateId }])
    const after = rule(eng, [always], [{ kind: 'setPriority', priority: 'urgent' }])

    const events = intake(task, triageTeams([eng, [stale, off, accept, after]]))

    expect(events.filter(event => event._tag === 'TriageRuleApplied').map(event => event.cause)).toEqual([
      { kind: 'triage_rule', ruleId: accept.id, ruleName: accept.name }
    ])
    expect(final(task, events)).toMatchObject({ priority: 'high', stateCategory: 'backlog' })
  })

  test('applies a Team’s matching rules in their order', () => {
    const task = incoming()
    const second = rule(eng, [always], [{ kind: 'setPriority', priority: 'low' }])
    const { ...urgent } = rule(eng, [always], [{ kind: 'setPriority', priority: 'urgent' }])

    const first = new TriageRule({ ...urgent, position: 0 })

    expect(final(task, intake(task, triageTeams([eng, [second, first]]))).priority).toBe('low')
  })
})

describe('handing a Task between Teams', () => {
  test('applies the second Team’s rules after a hand-off', () => {
    const task = incoming()

    const events = intake(
      task,
      triageTeams(
        [eng, [rule(eng, [{ field: 'text', text: 'security', negate: false }], [{ kind: 'setTeam', teamId: sec.id }])]],
        [
          sec,
          [
            rule(
              sec,
              [{ field: 'creatorIsMember', negate: true }],
              [{ kind: 'assign', assigneeId: UserId.make('bob') }]
            )
          ],
          ['bob']
        ]
      )
    )

    expect(final(task, events)).toMatchObject({ teamId: sec.id, assigneeId: 'bob', stateCategory: 'triage' })
  })

  test('stops after one visit to each of two Teams whose rules point at each other', () => {
    const task = incoming()

    const events = intake(
      task,
      triageTeams(
        [eng, [rule(eng, [always], [{ kind: 'setTeam', teamId: ops.id }])]],
        [ops, [rule(ops, [always], [{ kind: 'setTeam', teamId: eng.id }])]]
      )
    )

    expect(events.filter(event => event._tag === 'TaskMovedTeam').map(event => event.task.teamId)).toEqual([
      ops.id,
      eng.id
    ])
    expect(final(task, events).teamId).toBe(eng.id)
  })

  test('runs no rules for a Task that is not in Triage', () => {
    const { ...fields } = incoming()

    const task = new Task({ ...fields, stateId: eng.defaultStateId, stateCategory: 'backlog' })

    expect(intake(task, triageTeams([eng, [rule(eng, [always], [{ kind: 'setPriority', priority: 'low' }])]]))).toEqual(
      []
    )
  })
})

describe('Triage Responsibility', () => {
  const ada = UserId.make('ada')
  const bob = UserId.make('bob')
  const cy = UserId.make('cy')

  test('takes turns in order, wrapping round', () => {
    const turns = [0, 1, 2, 3].map(index => triageTurn({ memberIds: [ada, bob, cy], index }))

    expect(turns.map(turn => turn?.assignee)).toEqual([ada, bob, cy, ada])
    expect(turns.map(turn => turn?.index)).toEqual([1, 2, 0, 1])
    expect(triageTurn({ memberIds: [], index: 0 })).toBe(undefined)
  })

  test('drops a member who leaves, keeping the turn on whoever was next', () => {
    const rotation = { memberIds: [ada, bob, cy], index: 2 }

    expect(withoutOnDuty(rotation, ada)).toEqual({ memberIds: [bob, cy], index: 1 })
    expect(withoutOnDuty(rotation, cy)).toEqual({ memberIds: [ada, bob], index: 0 })
    expect(withoutOnDuty(rotation, UserId.make('zed'))).toBe(rotation)
  })
})
