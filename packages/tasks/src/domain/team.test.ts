import { describe, expect, test } from 'vitest'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import {
  AddTeamMember,
  AddWorkflowState,
  CreateTeam,
  DeleteWorkflowState,
  LastTeamMember,
  MemberNotInWorkspace,
  NotTeamMember,
  RemoveTeamMember,
  ReorderWorkflowStates,
  SetDefaultState,
  SetMilestoneMapping,
  SetTeamVisibility,
  SetTriageResponsibility,
  StateNotInTeam,
  decide,
  defaultWorkflow,
  milestoneState,
  reopenedState,
  deriveTeamKey,
  evolve,
  Team,
  TeamId,
  TeamKey,
  TeamKeyTaken,
  TeamNotFound,
  UpdateTeam,
  UpdateWorkflowState,
  UserId,
  WorkflowChangeRefused,
  WorkflowState,
  WorkflowStateId,
  type TeamEvent,
  type TeamFacts
} from './index'

const stateIds = ['s1', 's2', 's3', 'ready', 's4', 's5', 'blocked', 's6', 's7', 's8'].map(id =>
  WorkflowStateId.make(id)
)

const actor = { type: 'human', id: 'user-1' } as const

const at = new Date('2026-10-12T10:00:00.000Z')

const create = (fields: Partial<ConstructorParameters<typeof CreateTeam>[0]> = {}) =>
  new CreateTeam({ teamId: TeamId.make('team-1'), workspaceId: 'ws-1', name: 'Platform', actor, at, ...fields })

const facts = (fields: Partial<TeamFacts> = {}): TeamFacts => ({
  takenKeys: new Set(),
  stateIds,
  members: new Set(),
  workspaceMembers: new Set(),
  ...fields
})

const created = (events: readonly TeamEvent[]) => {
  const team = events.reduce<Team | undefined>(evolve, undefined)

  if (team === undefined) throw new Error('no Team was created')

  return team
}

const team = () => created(Result.getOrThrow(decide(undefined, create(), facts())))

const withWorkflow = (fields: Partial<Team>) => () =>
  Schema.decodeSync(Team)({ ...Schema.encodeSync(Team)(team()), ...fields })

describe('TeamKey', () => {
  test.each(['EN', 'ENG', 'A1', 'ABCDEFG'])('accepts %s', key => {
    expect(Schema.is(TeamKey)(key)).toBe(true)
  })

  test.each(['E', 'eng', '1AB', 'ABCDEFGH', 'EN-G', ''])('rejects %s', key => {
    expect(Schema.is(TeamKey)(key)).toBe(false)
  })
})

describe('deriveTeamKey', () => {
  test.each([
    ['Engineering', 'ENG'],
    ['Platform Team', 'PT'],
    ['web-app', 'WA'],
    ['a b c d e f g h', 'ABCDEFG'],
    ['3D printing', 'DPR'],
    ['Q', 'QTE'],
    ['!!', 'TEA']
  ])('derives %s as %s', (name, key) => {
    expect(deriveTeamKey(name, new Set())).toBe(key)
  })

  test('makes the key unique with digits, staying within seven characters', () => {
    expect(deriveTeamKey('Engineering', new Set(['ENG']))).toBe('ENG2')
    expect(deriveTeamKey('Engineering', new Set(['ENG', 'ENG2']))).toBe('ENG3')
    expect(deriveTeamKey('a b c d e f g', new Set(['ABCDEFG']))).toBe('ABCDEF2')
  })
})

describe('the default workflow', () => {
  test('has the ten states in order, Backlog as the default, Triage on and the milestone mapping', () => {
    const created = team()
    const nameOf = (id: string | undefined) => created.states.find(state => state.id === id)?.name

    expect(created.states.map(state => [state.name, state.category, state.position, state.agentPickup])).toEqual([
      ['Triage', 'triage', 0, false],
      ['Backlog', 'backlog', 1, false],
      ['Todo', 'unstarted', 2, false],
      ['Ready for agents', 'unstarted', 3, true],
      ['In Progress', 'started', 4, false],
      ['In Review', 'started', 5, false],
      ['Blocked', 'started', 6, false],
      ['Done', 'completed', 7, false],
      ['Canceled', 'canceled', 8, false],
      ['Duplicate', 'duplicate', 9, false]
    ])
    expect(nameOf(created.defaultStateId)).toBe('Backlog')
    expect(created.triageEnabled).toBe(true)
    expect({
      started: nameOf(created.milestoneMapping.started),
      completed: nameOf(created.milestoneMapping.completed),
      change_request_opened: nameOf(created.milestoneMapping.change_request_opened),
      merged: nameOf(created.milestoneMapping.merged),
      failed: nameOf(created.milestoneMapping.failed),
      blocked: nameOf(created.milestoneMapping.blocked)
    }).toEqual({
      started: 'In Progress',
      completed: 'In Review',
      change_request_opened: 'In Review',
      merged: 'Done',
      failed: undefined,
      blocked: 'Blocked'
    })
    expect(created.states.find(state => state.name === 'Blocked')).toMatchObject({
      category: 'started',
      agentPickup: false
    })
    expect(defaultWorkflow(stateIds).states).toHaveLength(10)
  })
})

describe('milestones', () => {
  const at = (stateId: string) => {
    const state = team().states.find(candidate => candidate.id === stateId)

    if (state === undefined) throw new Error(`no state ${stateId}`)

    return { stateId: state.id, stateCategory: state.category }
  }

  test('move a Task to the state its Team maps the milestone to', () => {
    expect(milestoneState(team(), at('s2'), 'started')).toBe('s4')
    expect(milestoneState(team(), at('s4'), 'completed')).toBe('s5')
    expect(milestoneState(team(), at('s4'), 'change_request_opened')).toBe('s5')
    expect(milestoneState(team(), at('s5'), 'merged')).toBe('s6')
    expect(milestoneState(team(), at('s5'), 'blocked')).toBe('blocked')
  })

  test('leave a Task where it is when the milestone is unmapped or it is already there', () => {
    expect(milestoneState(team(), at('s4'), 'failed')).toBeUndefined()
    expect(milestoneState(team(), at('s5'), 'completed')).toBeUndefined()
  })

  test.each(['s6', 's7', 's8'])('never move a Task back out of %s', stateId => {
    expect(milestoneState(team(), at(stateId), 'started')).toBeUndefined()
  })

  test('released moves nothing in the default workflow', () => {
    expect(team().milestoneMapping.released).toBeUndefined()
    expect(milestoneState(team(), at('s6'), 'released')).toBeUndefined()
  })

  const releasingTo = (stateId: string, states = team().states) => ({
    states,
    milestoneMapping: { ...team().milestoneMapping, released: WorkflowStateId.make(stateId) }
  })

  test('released moves a completed Task to another completed state, never out of Canceled or Duplicate', () => {
    const shipped = new WorkflowState({
      id: WorkflowStateId.make('shipped'),
      name: 'Released',
      category: 'completed',
      position: 1,
      color: '#6366f1',
      agentPickup: false
    })

    const releasing = releasingTo('shipped', [...team().states, shipped])

    expect(milestoneState(releasing, at('s5'), 'released')).toBe('shipped')
    expect(milestoneState(releasing, at('s6'), 'released')).toBe('shipped')
    expect(milestoneState(releasing, at('s7'), 'released')).toBeUndefined()
    expect(milestoneState(releasing, at('s8'), 'released')).toBeUndefined()
    expect(milestoneState(releasing, { stateId: shipped.id, stateCategory: 'completed' }, 'merged')).toBeUndefined()
  })

  test('released never reopens a completed Task', () => {
    expect(milestoneState(releasingTo('s5'), at('s4'), 'released')).toBe('s5')
    expect(milestoneState(releasingTo('s5'), at('s6'), 'released')).toBeUndefined()
  })
})

describe('a reverted Task', () => {
  const at = (stateId: string) => {
    const state = team().states.find(candidate => candidate.id === stateId)

    if (state === undefined) throw new Error(`no state ${stateId}`)

    return { stateId: state.id, stateCategory: state.category }
  }

  test.each(['s6', 's5', 'blocked', 's2'])("goes back from %s to its Team's first started state", stateId => {
    expect(reopenedState(team(), at(stateId))?.name).toBe('In Progress')
  })

  test('stays where it is in that state, or once canceled or made a duplicate', () => {
    expect(reopenedState(team(), at('s4'))).toBeUndefined()
    expect(reopenedState(team(), at('s7'))).toBeUndefined()
    expect(reopenedState(team(), at('s8'))).toBeUndefined()
  })

  test('takes the started state first in the workflow, whatever order the states are listed in', () => {
    const states = team().states
    const reordered = { states: [...states].reverse() }

    expect(reopenedState(reordered, at('s6'))?.name).toBe('In Progress')
  })
})

describe('workflow rules', () => {
  const states = () => team().states

  const state = (id: string, category: WorkflowState['category']) =>
    new WorkflowState({
      id: WorkflowStateId.make(id),
      name: id,
      category,
      position: 9,
      color: '#000000',
      agentPickup: false
    })

  test('the default state is one of the Team’s states', () => {
    expect(withWorkflow({ defaultStateId: WorkflowStateId.make('elsewhere') })).toThrow(
      'The default state must be one of the Team’s states'
    )
  })

  test('a triage state exists exactly when Triage is enabled', () => {
    expect(withWorkflow({ states: states().filter(entry => entry.category !== 'triage') })).toThrow(
      'A Team has one triage state when Triage is enabled'
    )
    expect(withWorkflow({ triageEnabled: false })).toThrow('A Team has one triage state when Triage is enabled')
    expect(withWorkflow({ states: [...states(), state('second-triage', 'triage')] })).toThrow(
      'A Team has one triage state when Triage is enabled'
    )
    expect(
      withWorkflow({ triageEnabled: false, states: states().filter(entry => entry.category !== 'triage') })().states
    ).toHaveLength(9)
  })

  test('there is exactly one duplicate state', () => {
    expect(withWorkflow({ states: states().filter(entry => entry.category !== 'duplicate') })).toThrow(
      'A Team has exactly one duplicate state'
    )
    expect(withWorkflow({ states: [...states(), state('again', 'duplicate')] })).toThrow(
      'A Team has exactly one duplicate state'
    )
  })

  test('the milestone mapping names only the Team’s states', () => {
    expect(withWorkflow({ milestoneMapping: { merged: WorkflowStateId.make('elsewhere') } })).toThrow(
      'The milestone mapping names only the Team’s states'
    )
  })
})

describe('creating a Team', () => {
  test('derives a key no other Team key in the Workspace has', () => {
    const events = Result.getOrThrow(decide(undefined, create(), facts({ takenKeys: new Set(['PLA']) })))

    expect(created(events).key).toBe('PLA2')
    expect(events[0]).toMatchObject({ _tag: 'TeamCreated', actor, at })
  })

  test('refuses a chosen key another Team key already has', () => {
    const decision = decide(undefined, create({ key: TeamKey.make('OPS') }), facts({ takenKeys: new Set(['OPS']) }))

    expect(Result.isFailure(decision) && decision.failure).toEqual(new TeamKeyTaken({ key: 'OPS' }))
  })

  test('makes its creator its first member', () => {
    const events = Result.getOrThrow(decide(undefined, create({ creator: UserId.make('ada') }), facts()))

    expect(events.map(event => event._tag)).toEqual(['TeamCreated', 'TeamMemberAdded'])
    expect(events[1]).toMatchObject({ teamId: 'team-1', userId: 'ada', actor, at })
  })

  test('creates nothing for a Team that already exists', () => {
    expect(Result.getOrThrow(decide(team(), create(), facts()))).toEqual([])
  })
})

describe('changing a Team', () => {
  const update = (fields: Partial<ConstructorParameters<typeof UpdateTeam>[0]>) =>
    new UpdateTeam({ teamId: TeamId.make('team-1'), workspaceId: 'ws-1', actor, at, ...fields })

  const changed = (events: readonly TeamEvent[]) => events.reduce<Team | undefined>(evolve, team())

  test('renames it and replaces its description, raising its revision', () => {
    const events = Result.getOrThrow(decide(team(), update({ name: 'Platform Core', description: 'Infra' }), facts()))

    expect(changed(events)).toMatchObject({ name: 'Platform Core', key: 'PLA', description: 'Infra', revision: 2 })
    expect(events[0]).toMatchObject({ _tag: 'TeamUpdated', actor, at })
    expect(events[0]).not.toHaveProperty('previousKey')
  })

  test('removes the description when it is emptied', () => {
    const described = changed(Result.getOrThrow(decide(team(), update({ description: 'Infra' }), facts())))
    const events = Result.getOrThrow(decide(described, update({ description: '' }), facts()))

    expect(changed(events)).not.toHaveProperty('description')
  })

  test('keeps the old key as the previous key when the key changes', () => {
    const events = Result.getOrThrow(
      decide(team(), update({ key: TeamKey.make('CORE') }), facts({ takenKeys: new Set(['PLA']) }))
    )

    expect(changed(events)?.key).toBe('CORE')
    expect(events[0]).toMatchObject({ _tag: 'TeamUpdated', previousKey: 'PLA' })
  })

  test('refuses a key that is or was any Team’s key, or is reserved', () => {
    const decision = decide(team(), update({ key: TeamKey.make('OLD') }), facts({ takenKeys: new Set(['PLA', 'OLD']) }))

    expect(Result.isFailure(decision) && decision.failure).toEqual(new TeamKeyTaken({ key: 'OLD' }))
  })

  test('changes nothing when nothing differs', () => {
    expect(Result.getOrThrow(decide(team(), update({ name: 'Platform', key: TeamKey.make('PLA') }), facts()))).toEqual(
      []
    )
  })

  test('finds no Team in another Workspace or that does not exist', () => {
    const missing = new TeamNotFound({ teamId: 'team-1' })
    const elsewhere = decide(team(), update({ name: 'X', workspaceId: 'ws-2' }), facts())
    const absent = decide(undefined, update({ name: 'X' }), facts())

    expect(Result.isFailure(elsewhere) && elsewhere.failure).toEqual(missing)
    expect(Result.isFailure(absent) && absent.failure).toEqual(missing)
  })
})

describe('Team membership', () => {
  const ada = UserId.make('ada')
  const membership = { teamId: TeamId.make('team-1'), workspaceId: 'ws-1', userId: ada, actor, at }

  test('adds a Workspace member once', () => {
    const add = new AddTeamMember(membership)

    expect(Result.getOrThrow(decide(team(), add, facts({ workspaceMembers: new Set([ada]) })))).toEqual([
      expect.objectContaining({ _tag: 'TeamMemberAdded', userId: ada })
    ])
    expect(
      Result.getOrThrow(decide(team(), add, facts({ workspaceMembers: new Set([ada]), members: new Set([ada]) })))
    ).toEqual([])
  })

  test('refuses someone outside the Workspace', () => {
    const decision = decide(team(), new AddTeamMember(membership), facts())

    expect(Result.isFailure(decision) && decision.failure).toEqual(new MemberNotInWorkspace({ userId: ada }))
  })

  test('removes a member, and does nothing for someone not in the Team', () => {
    const remove = new RemoveTeamMember(membership)

    expect(Result.getOrThrow(decide(team(), remove, facts({ members: new Set([ada]) })))).toEqual([
      expect.objectContaining({ _tag: 'TeamMemberRemoved', userId: ada })
    ])
    expect(Result.getOrThrow(decide(team(), remove, facts()))).toEqual([])
  })

  test('leaves the Team itself unchanged', () => {
    const before = team()

    const events = Result.getOrThrow(
      decide(before, new RemoveTeamMember(membership), facts({ members: new Set([ada]) }))
    )

    expect(events.reduce<Team | undefined>(evolve, before)).toBe(before)
  })
})

describe('Team visibility', () => {
  const ada = UserId.make('user-1')
  const bob = UserId.make('bob')
  const ref = { teamId: TeamId.make('team-1'), workspaceId: 'ws-1', actor, at }
  const visibility = (before: Team, events: readonly TeamEvent[]) => events.reduce(evolve, before)?.visibility

  test('opens a new Team to the Workspace, and a member makes it private and open again', () => {
    const before = team()
    const members = facts({ members: new Set([ada]) })
    const closing = Result.getOrThrow(decide(before, new SetTeamVisibility({ ...ref, visibility: 'private' }), members))
    const closed = closing.reduce(evolve, before)

    if (closed === undefined) throw new Error('no Team')

    const opening = Result.getOrThrow(
      decide(closed, new SetTeamVisibility({ ...ref, visibility: 'workspace' }), members)
    )

    expect(before.visibility).toBe('workspace')
    expect(visibility(before, closing)).toBe('private')
    expect(visibility(closed, opening)).toBe('workspace')
    expect(
      Result.getOrThrow(decide(closed, new SetTeamVisibility({ ...ref, visibility: 'private' }), members))
    ).toEqual([])
  })

  test('refuses anyone outside the Team, whatever their Workspace role', () => {
    const decision = decide(team(), new SetTeamVisibility({ ...ref, visibility: 'private' }), facts())

    expect(Result.isFailure(decision) && decision.failure).toEqual(new NotTeamMember({ teamId: ref.teamId }))
  })

  test('keeps the last member of a private Team in it', () => {
    const closed = withWorkflow({ visibility: 'private' })()
    const leave = new RemoveTeamMember({ ...ref, userId: ada })
    const alone = decide(closed, leave, facts({ members: new Set([ada]) }))

    expect(Result.isFailure(alone) && alone.failure).toEqual(new LastTeamMember({ teamId: ref.teamId }))
    expect(Result.getOrThrow(decide(closed, leave, facts({ members: new Set([ada, bob]) })))).toEqual([
      expect.objectContaining({ _tag: 'TeamMemberRemoved', userId: ada })
    ])
  })
})

describe('Triage Responsibility', () => {
  const ada = UserId.make('ada')
  const bob = UserId.make('bob')
  const cy = UserId.make('cy')
  const ref = { teamId: TeamId.make('team-1'), workspaceId: 'ws-1', actor, at }
  const members = facts({ members: new Set([ada, bob, cy]) })

  const onRotation = (memberIds: readonly UserId[], index: number) => {
    const { ...fields } = team()

    return new Team({ ...fields, triageResponsibility: { memberIds, index } })
  }

  const rotation = (before: Team, events: readonly TeamEvent[]) =>
    events.reduce<Team | undefined>(evolve, before)?.triageResponsibility

  test('sets who takes triage duty, keeping the turn with whoever was next', () => {
    const before = onRotation([ada, bob], 1)

    const events = Result.getOrThrow(
      decide(before, new SetTriageResponsibility({ ...ref, memberIds: [cy, bob, ada] }), members)
    )

    expect(rotation(before, events)).toEqual({ memberIds: [cy, bob, ada], index: 1 })
    expect(
      Result.getOrThrow(decide(before, new SetTriageResponsibility({ ...ref, memberIds: [ada, bob] }), members))
    ).toEqual([])
  })

  test('refuses someone outside the Team, or the same person twice', () => {
    const refused = (memberIds: readonly UserId[]) =>
      Result.isFailure(decide(team(), new SetTriageResponsibility({ ...ref, memberIds }), members))

    expect([refused([UserId.make('zed')]), refused([ada, ada]), refused([])]).toEqual([true, true, false])
  })

  test('drops a member who leaves the Team from the rotation', () => {
    const before = onRotation([ada, bob, cy], 2)

    const events = Result.getOrThrow(decide(before, new RemoveTeamMember({ ...ref, userId: ada }), members))

    expect(events.map(event => event._tag)).toEqual(['TeamMemberRemoved', 'TeamUpdated'])
    expect(rotation(before, events)).toEqual({ memberIds: [bob, cy], index: 1 })
  })
})

describe('editing the workflow', () => {
  const sid = (id: string) => WorkflowStateId.make(id)

  const command = { teamId: TeamId.make('team-1'), workspaceId: 'ws-1', actor, at }

  const after = (events: readonly TeamEvent[]) => {
    const changed = events.reduce<Team | undefined>(evolve, team())

    if (changed === undefined) throw new Error('no Team')

    return changed
  }

  const workflow = (changed: Team) => changed.states.map(state => [state.name, state.category, state.position])

  const refusal = (decision: ReturnType<typeof decide>) => Result.isFailure(decision) && decision.failure

  const add = (category: WorkflowState['category'], name = 'Waiting', agentPickup?: boolean) =>
    decide(
      team(),
      new AddWorkflowState({
        ...command,
        stateId: sid('new'),
        name,
        category,
        color: '#123456',
        ...(agentPickup === undefined ? undefined : { agentPickup })
      }),
      facts()
    )

  test.each([
    ['backlog', 2],
    ['unstarted', 4],
    ['started', 7],
    ['completed', 8],
    ['canceled', 9]
  ] as const)('adds a state at the end of %s', (category, position) => {
    const events = Result.getOrThrow(add(category))
    const changed = after(events)

    expect(changed.states.find(state => state.id === 'new')).toMatchObject({
      name: 'Waiting',
      category,
      position,
      color: '#123456',
      agentPickup: false
    })
    expect(changed.states.map(state => state.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(changed.revision).toBe(2)
    expect(events[0]).toMatchObject({ _tag: 'TeamUpdated', actor, at })
  })

  test.each(['triage', 'duplicate'] as const)('refuses to add a %s state', category => {
    expect(refusal(add(category))).toBeInstanceOf(WorkflowChangeRefused)
  })

  test('adds a state agents pick Tasks up in', () => {
    expect(
      after(Result.getOrThrow(add('started', 'Agents', true))).states.find(state => state.id === 'new')
    ).toMatchObject({ name: 'Agents', agentPickup: true })
  })

  test('marks and unmarks a state for agent pickup', () => {
    const mark = (stateId: string, agentPickup: boolean) =>
      decide(team(), new UpdateWorkflowState({ ...command, stateId: sid(stateId), agentPickup }), facts())

    expect(after(Result.getOrThrow(mark('s4', true))).states.find(state => state.id === 's4')?.agentPickup).toBe(true)
    expect(after(Result.getOrThrow(mark('ready', false))).states.find(state => state.id === 'ready')?.agentPickup).toBe(
      false
    )
    expect(Result.getOrThrow(mark('ready', true))).toEqual([])
    expect(refusal(mark('s1', true))).toBeInstanceOf(WorkflowChangeRefused)
  })

  test('renames and recolours a state', () => {
    const events = Result.getOrThrow(
      decide(
        team(),
        new UpdateWorkflowState({ ...command, stateId: sid('s3'), name: 'Next', color: '#ffffff' }),
        facts()
      )
    )

    expect(after(events).states[2]).toMatchObject({ id: 's3', name: 'Next', color: '#ffffff', position: 2 })
  })

  test('reorders the states of a category', () => {
    const events = Result.getOrThrow(
      decide(
        team(),
        new ReorderWorkflowStates({
          ...command,
          category: 'started',
          stateIds: [sid('s5'), sid('s4'), sid('blocked')]
        }),
        facts()
      )
    )

    expect(workflow(after(events)).slice(4, 6)).toEqual([
      ['In Review', 'started', 4],
      ['In Progress', 'started', 5]
    ])
  })

  test('refuses an order that is not exactly the category’s states', () => {
    const reorder = (stateIds: readonly string[]) =>
      decide(
        team(),
        new ReorderWorkflowStates({ ...command, category: 'started', stateIds: stateIds.map(sid) }),
        facts()
      )

    expect(refusal(reorder(['s5']))).toBeInstanceOf(WorkflowChangeRefused)
    expect(refusal(reorder(['s5', 's4', 's3']))).toBeInstanceOf(WorkflowChangeRefused)
    expect(refusal(reorder(['s5', 's5']))).toBeInstanceOf(WorkflowChangeRefused)
  })

  const remove = (stateId: string, replacementStateId: string, from = team()) =>
    decide(
      from,
      new DeleteWorkflowState({ ...command, stateId: sid(stateId), replacementStateId: sid(replacementStateId) }),
      facts()
    )

  test('deletes a state, naming the replacement its Tasks move to, and remaps the milestones it had', () => {
    const events = Result.getOrThrow(remove('s5', 's4'))
    const changed = after(events)

    expect(events[0]).toMatchObject({
      _tag: 'WorkflowStateDeleted',
      stateId: 's5',
      replacementStateId: 's4',
      actor,
      at
    })
    expect(changed.states.map(state => state.name)).not.toContain('In Review')
    expect(changed.states.map(state => state.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(changed.milestoneMapping).toEqual({
      started: 's4',
      completed: 's4',
      change_request_opened: 's4',
      merged: 's6',
      blocked: 'blocked'
    })
    expect(changed.defaultStateId).toBe('s2')
  })

  test('deleting the default state makes the replacement the default', () => {
    expect(after(Result.getOrThrow(remove('s2', 's3'))).defaultStateId).toBe('s3')
  })

  test('refuses to delete the duplicate or triage state, or to replace with the state itself, triage or a stranger', () => {
    expect(refusal(remove('s8', 's7'))).toBeInstanceOf(WorkflowChangeRefused)
    expect(refusal(remove('s1', 's2'))).toBeInstanceOf(WorkflowChangeRefused)
    expect(refusal(remove('s3', 's3'))).toBeInstanceOf(WorkflowChangeRefused)
    expect(refusal(remove('s3', 's1'))).toBeInstanceOf(WorkflowChangeRefused)
    expect(refusal(remove('s3', 'elsewhere'))).toEqual(new StateNotInTeam({ stateId: 'elsewhere', teamId: 'team-1' }))
    expect(refusal(remove('elsewhere', 's3'))).toEqual(new StateNotInTeam({ stateId: 'elsewhere', teamId: 'team-1' }))
  })

  test('lets the duplicate state be renamed and recoloured', () => {
    const events = Result.getOrThrow(
      decide(
        team(),
        new UpdateWorkflowState({ ...command, stateId: sid('s8'), name: 'Dupe', color: '#000000' }),
        facts()
      )
    )

    expect(after(events).states[9]).toMatchObject({ name: 'Dupe', category: 'duplicate', color: '#000000' })
  })

  test('leaves the triage state to the Triage settings', () => {
    expect(
      refusal(decide(team(), new UpdateWorkflowState({ ...command, stateId: sid('s1'), name: 'Inbox' }), facts()))
    ).toBeInstanceOf(WorkflowChangeRefused)
    expect(
      refusal(
        decide(team(), new ReorderWorkflowStates({ ...command, category: 'triage', stateIds: [sid('s1')] }), facts())
      )
    ).toBeInstanceOf(WorkflowChangeRefused)
  })

  test('sets the default state, but not to triage', () => {
    const set = (stateId: string) => decide(team(), new SetDefaultState({ ...command, stateId: sid(stateId) }), facts())

    expect(after(Result.getOrThrow(set('s3'))).defaultStateId).toBe('s3')
    expect(refusal(set('s1'))).toBeInstanceOf(WorkflowChangeRefused)
    expect(refusal(set('elsewhere'))).toBeInstanceOf(StateNotInTeam)
  })

  test('sets the milestone mapping to the Team’s states or nothing, but not to triage', () => {
    const map = (milestoneMapping: ConstructorParameters<typeof SetMilestoneMapping>[0]['milestoneMapping']) =>
      decide(team(), new SetMilestoneMapping({ ...command, milestoneMapping }), facts())

    expect(after(Result.getOrThrow(map({ failed: sid('s3'), merged: sid('s6') }))).milestoneMapping).toEqual({
      failed: 's3',
      merged: 's6'
    })
    expect(refusal(map({ started: sid('s1') }))).toBeInstanceOf(WorkflowChangeRefused)
    expect(refusal(map({ started: sid('elsewhere') }))).toBeInstanceOf(StateNotInTeam)
  })

  test('changes nothing when nothing differs', () => {
    expect(
      Result.getOrThrow(
        decide(team(), new UpdateWorkflowState({ ...command, stateId: sid('s3'), name: 'Todo' }), facts())
      )
    ).toEqual([])
    expect(Result.getOrThrow(decide(team(), new SetDefaultState({ ...command, stateId: sid('s2') }), facts()))).toEqual(
      []
    )
  })
})
