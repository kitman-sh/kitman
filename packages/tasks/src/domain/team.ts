import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { Actor } from './actor'
import { TeamId, UserId, WorkflowStateId } from './ids'
import { deriveTeamKey, TeamKey } from './team-key'
import { withoutOnDuty } from './triage'
import {
  defaultWorkflow,
  type TaskMilestone,
  MilestoneMapping,
  StateCategory,
  stateCategories,
  StateNotInTeam,
  WorkflowState
} from './workflow'

/** The workflow keeps only what the system needs: a default state, Triage's state, and one duplicate state. */
const workflowRules = Schema.makeFilter<{
  readonly states: readonly WorkflowState[]
  readonly defaultStateId: WorkflowStateId
  readonly triageEnabled: boolean
  readonly milestoneMapping: MilestoneMapping
}>(team => {
  const ids = new Set(team.states.map(state => state.id))
  const count = (category: WorkflowState['category']) => team.states.filter(state => state.category === category).length

  if (!ids.has(team.defaultStateId)) return 'The default state must be one of the Team’s states'

  if (count('triage') !== (team.triageEnabled ? 1 : 0))
    return 'A Team has one triage state when Triage is enabled, and none otherwise'

  if (count('duplicate') !== 1) return 'A Team has exactly one duplicate state'

  if (Object.values(team.milestoneMapping).some(id => id !== undefined && !ids.has(id)))
    return 'The milestone mapping names only the Team’s states'

  return undefined
})

export const Visibilities = ['workspace', 'private'] as const

export const Visibility = Schema.Literals(Visibilities)

export type Visibility = typeof Visibility.Type

export class Team extends Schema.Class<Team>('Team')(
  Schema.Struct({
    id: TeamId,
    workspaceId: Schema.String,
    name: Schema.String,
    key: TeamKey,
    /** A private Team, and all it holds, is seen by its members alone. */
    visibility: Visibility,
    description: Schema.optionalKey(Schema.String),
    states: Schema.Array(WorkflowState),
    defaultStateId: WorkflowStateId,
    triageEnabled: Schema.Boolean,
    /** Who Triage is assigned to, in turn; `index` is whose turn it is. */
    triageResponsibility: Schema.Struct({ memberIds: Schema.Array(UserId), index: Schema.Int }),
    milestoneMapping: MilestoneMapping,
    revision: Schema.Int
  }).check(workflowRules)
) {}

export class CreateTeam extends Schema.TaggedClass<CreateTeam>()('CreateTeam', {
  teamId: TeamId,
  workspaceId: Schema.String,
  name: Schema.String,
  /** Derived from the name when left out. */
  key: Schema.optionalKey(TeamKey),
  description: Schema.optionalKey(Schema.String),
  /** Who becomes the new Team's first member, when someone made it. */
  creator: Schema.optionalKey(UserId),
  actor: Actor,
  at: Schema.Date
}) {}

export class UpdateTeam extends Schema.TaggedClass<UpdateTeam>()('UpdateTeam', {
  teamId: TeamId,
  workspaceId: Schema.String,
  name: Schema.optionalKey(Schema.NonEmptyString),
  key: Schema.optionalKey(TeamKey),
  /** An empty description removes it. */
  description: Schema.optionalKey(Schema.String),
  actor: Actor,
  at: Schema.Date
}) {}

/** Only a member may close the Team or open it again. */
export class SetTeamVisibility extends Schema.TaggedClass<SetTeamVisibility>()('SetTeamVisibility', {
  teamId: TeamId,
  workspaceId: Schema.String,
  visibility: Visibility,
  actor: Actor,
  at: Schema.Date
}) {}

export class AddTeamMember extends Schema.TaggedClass<AddTeamMember>()('AddTeamMember', {
  teamId: TeamId,
  workspaceId: Schema.String,
  userId: UserId,
  actor: Actor,
  at: Schema.Date
}) {}

export class RemoveTeamMember extends Schema.TaggedClass<RemoveTeamMember>()('RemoveTeamMember', {
  teamId: TeamId,
  workspaceId: Schema.String,
  userId: UserId,
  actor: Actor,
  at: Schema.Date
}) {}

/** What every workflow change carries. */
const workflowChange = {
  teamId: TeamId,
  workspaceId: Schema.String,
  actor: Actor,
  at: Schema.Date
}

/** Adds a state at the end of its category, which may be any but triage and duplicate. */
export class AddWorkflowState extends Schema.TaggedClass<AddWorkflowState>()('AddWorkflowState', {
  ...workflowChange,
  stateId: WorkflowStateId,
  name: Schema.NonEmptyString,
  category: StateCategory,
  color: Schema.String,
  agentPickup: Schema.optionalKey(Schema.Boolean)
}) {}

export class UpdateWorkflowState extends Schema.TaggedClass<UpdateWorkflowState>()('UpdateWorkflowState', {
  ...workflowChange,
  stateId: WorkflowStateId,
  name: Schema.optionalKey(Schema.NonEmptyString),
  color: Schema.optionalKey(Schema.String),
  agentPickup: Schema.optionalKey(Schema.Boolean)
}) {}

/** Puts a category's states in the order of `stateIds`, which names each of them once. */
export class ReorderWorkflowStates extends Schema.TaggedClass<ReorderWorkflowStates>()('ReorderWorkflowStates', {
  ...workflowChange,
  category: StateCategory,
  stateIds: Schema.Array(WorkflowStateId)
}) {}

/** Deletes a state; its Tasks, the default and the milestones it had go to the replacement. */
export class DeleteWorkflowState extends Schema.TaggedClass<DeleteWorkflowState>()('DeleteWorkflowState', {
  ...workflowChange,
  stateId: WorkflowStateId,
  replacementStateId: WorkflowStateId
}) {}

export class SetDefaultState extends Schema.TaggedClass<SetDefaultState>()('SetDefaultState', {
  ...workflowChange,
  stateId: WorkflowStateId
}) {}

/** Turns Triage on, adding its state, or off, moving its Tasks to the default state. */
export class SetTriageEnabled extends Schema.TaggedClass<SetTriageEnabled>()('SetTriageEnabled', {
  ...workflowChange,
  enabled: Schema.Boolean
}) {}

/** Who takes triage duty, in turn; each a member of the Team, once. */
export class SetTriageResponsibility extends Schema.TaggedClass<SetTriageResponsibility>()('SetTriageResponsibility', {
  ...workflowChange,
  memberIds: Schema.Array(UserId)
}) {}

export class SetMilestoneMapping extends Schema.TaggedClass<SetMilestoneMapping>()('SetMilestoneMapping', {
  ...workflowChange,
  milestoneMapping: MilestoneMapping
}) {}

export class TeamCreated extends Schema.TaggedClass<TeamCreated>()('TeamCreated', {
  team: Team,
  actor: Actor,
  at: Schema.Date
}) {}

export class TeamUpdated extends Schema.TaggedClass<TeamUpdated>()('TeamUpdated', {
  team: Team,
  /** The key the Team had before, when this change replaced it. */
  previousKey: Schema.optionalKey(TeamKey),
  actor: Actor,
  at: Schema.Date
}) {}

export class WorkflowStateDeleted extends Schema.TaggedClass<WorkflowStateDeleted>()('WorkflowStateDeleted', {
  team: Team,
  stateId: WorkflowStateId,
  replacementStateId: WorkflowStateId,
  actor: Actor,
  at: Schema.Date
}) {}

export class TeamMemberAdded extends Schema.TaggedClass<TeamMemberAdded>()('TeamMemberAdded', {
  teamId: TeamId,
  userId: UserId,
  actor: Actor,
  at: Schema.Date
}) {}

export class TeamMemberRemoved extends Schema.TaggedClass<TeamMemberRemoved>()('TeamMemberRemoved', {
  teamId: TeamId,
  userId: UserId,
  actor: Actor,
  at: Schema.Date
}) {}

export type WorkflowCommand =
  | AddWorkflowState
  | UpdateWorkflowState
  | ReorderWorkflowStates
  | DeleteWorkflowState
  | SetDefaultState
  | SetMilestoneMapping
  | SetTriageEnabled
  | SetTriageResponsibility

export type TeamCommand =
  | CreateTeam
  | UpdateTeam
  | SetTeamVisibility
  | AddTeamMember
  | RemoveTeamMember
  | WorkflowCommand

export type TeamEvent = TeamCreated | TeamUpdated | WorkflowStateDeleted | TeamMemberAdded | TeamMemberRemoved

export class TeamKeyTaken extends Schema.TaggedError<TeamKeyTaken>()('TeamKeyTaken', { key: Schema.String }) {
  override get message() {
    return `The key ${this.key} is or was another Team’s key`
  }
}

export class TeamNotFound extends Schema.TaggedError<TeamNotFound>()('TeamNotFound', { teamId: Schema.String }) {
  override get message() {
    return 'Team not found'
  }
}

export class MemberNotInWorkspace extends Schema.TaggedError<MemberNotInWorkspace>()('MemberNotInWorkspace', {
  userId: Schema.String
}) {
  override get message() {
    return 'Only Workspace members can be added to a Team'
  }
}

export class WorkflowChangeRefused extends Schema.TaggedError<WorkflowChangeRefused>()('WorkflowChangeRefused', {
  reason: Schema.String
}) {
  override get message() {
    return this.reason
  }
}

export class NotTeamMember extends Schema.TaggedError<NotTeamMember>()('NotTeamMember', { teamId: Schema.String }) {
  override get message() {
    return 'Only a member of the Team can do this'
  }
}

export class LastTeamMember extends Schema.TaggedError<LastTeamMember>()('LastTeamMember', {
  teamId: Schema.String
}) {
  override get message() {
    return 'The last member of a private Team cannot leave it'
  }
}

export type TeamError =
  | TeamKeyTaken
  | TeamNotFound
  | MemberNotInWorkspace
  | NotTeamMember
  | LastTeamMember
  | StateNotInTeam
  | WorkflowChangeRefused

/** What deciding needs that the Team itself does not hold. */
export type TeamFacts = {
  /** Every key any Team in the Workspace has or had, and the reserved ones. */
  readonly takenKeys: ReadonlySet<string>
  /** Fresh ids for a new Team's workflow states, or Triage's state. */
  readonly stateIds: readonly WorkflowStateId[]
  /** The Team's members, kept by the access context. */
  readonly members: ReadonlySet<string>
  readonly workspaceMembers: ReadonlySet<string>
}

const create = (state: Team | undefined, command: CreateTeam, facts: TeamFacts) => {
  if (state !== undefined) return Result.succeed([])

  if (command.key !== undefined && facts.takenKeys.has(command.key))
    return Result.fail(new TeamKeyTaken({ key: command.key }))

  const team = new Team({
    id: command.teamId,
    workspaceId: command.workspaceId,
    name: command.name,
    key: command.key ?? deriveTeamKey(command.name, facts.takenKeys),
    visibility: 'workspace',
    ...(command.description === undefined ? undefined : { description: command.description }),
    ...defaultWorkflow(facts.stateIds),
    triageResponsibility: { memberIds: [], index: 0 },
    revision: 1
  })

  const created = new TeamCreated({ team, actor: command.actor, at: command.at })

  if (command.creator === undefined) return Result.succeed([created])

  const joined = new TeamMemberAdded({ teamId: team.id, userId: command.creator, actor: command.actor, at: command.at })

  return Result.succeed([created, joined])
}

const update = (state: Team, command: UpdateTeam, facts: TeamFacts) => {
  const name = command.name ?? state.name
  const key = command.key ?? state.key
  const description = command.description === undefined ? state.description : command.description || undefined

  if (key !== state.key && facts.takenKeys.has(key)) return Result.fail(new TeamKeyTaken({ key }))

  if (name === state.name && key === state.key && description === state.description) return Result.succeed([])

  const team = new Team({
    id: state.id,
    workspaceId: state.workspaceId,
    name,
    key,
    visibility: state.visibility,
    ...(description === undefined ? undefined : { description }),
    states: state.states,
    defaultStateId: state.defaultStateId,
    triageEnabled: state.triageEnabled,
    triageResponsibility: state.triageResponsibility,
    milestoneMapping: state.milestoneMapping,
    revision: state.revision + 1
  })

  return Result.succeed([
    new TeamUpdated({
      team,
      ...(key === state.key ? undefined : { previousKey: state.key }),
      actor: command.actor,
      at: command.at
    })
  ])
}

const membershipChange = (command: AddTeamMember | RemoveTeamMember) => ({
  teamId: command.teamId,
  userId: command.userId,
  actor: command.actor,
  at: command.at
})

const addMember = (command: AddTeamMember, facts: TeamFacts) => {
  if (!facts.workspaceMembers.has(command.userId))
    return Result.fail(new MemberNotInWorkspace({ userId: command.userId }))

  if (facts.members.has(command.userId)) return Result.succeed([])

  return Result.succeed([new TeamMemberAdded(membershipChange(command))])
}

const setVisibility = (state: Team, command: SetTeamVisibility, facts: TeamFacts) => {
  if (command.actor.type !== 'human' || !facts.members.has(command.actor.id))
    return Result.fail(new NotTeamMember({ teamId: state.id }))

  if (command.visibility === state.visibility) return Result.succeed([])

  const { ...current } = state
  const team = new Team({ ...current, visibility: command.visibility, revision: state.revision + 1 })

  return Result.succeed([new TeamUpdated({ team, actor: command.actor, at: command.at })])
}

const removeMember = (state: Team, command: RemoveTeamMember, facts: TeamFacts) => {
  if (!facts.members.has(command.userId)) return Result.succeed([])

  if (state.visibility === 'private' && facts.members.size === 1)
    return Result.fail(new LastTeamMember({ teamId: state.id }))

  const removed = new TeamMemberRemoved(membershipChange(command))
  const triageResponsibility = withoutOnDuty(state.triageResponsibility, command.userId)

  if (triageResponsibility === state.triageResponsibility) return Result.succeed([removed])

  const { ...current } = state
  const team = new Team({ ...current, triageResponsibility, revision: state.revision + 1 })

  return Result.succeed([removed, new TeamUpdated({ team, actor: command.actor, at: command.at })])
}

const setResponsibility = (state: Team, command: SetTriageResponsibility, facts: TeamFacts) => {
  const { memberIds } = command

  if (new Set(memberIds).size !== memberIds.length) return refuse('Each member takes triage duty once')

  if (memberIds.some(memberId => !facts.members.has(memberId)))
    return refuse('Only members of the Team take triage duty')

  const current = state.triageResponsibility

  if (memberIds.join('\n') === current.memberIds.join('\n')) return Result.succeed([])

  const next = current.memberIds[current.memberIds.length === 0 ? 0 : current.index % current.memberIds.length]
  const index = Math.max(0, next === undefined ? 0 : memberIds.indexOf(next))
  const { ...fields } = state
  const team = new Team({ ...fields, triageResponsibility: { memberIds, index }, revision: state.revision + 1 })

  return updated(team, command)
}

const refuse = (reason: string) => Result.fail(new WorkflowChangeRefused({ reason }))

const triageRefusal = 'The triage state is set up in the Triage settings'

const stateIn = (team: Team, stateId: WorkflowStateId) => {
  const found = team.states.find(state => state.id === stateId)

  return found === undefined ? Result.fail(new StateNotInTeam({ stateId, teamId: team.id })) : Result.succeed(found)
}

const changedState = (state: WorkflowState, fields: Partial<WorkflowState>) => {
  const { ...current } = state

  return new WorkflowState({ ...current, ...fields })
}

/** States in category order, then their order within it, numbered from 0. */
const ordered = (states: readonly WorkflowState[]) =>
  states
    .toSorted(
      (left, right) =>
        stateCategories.indexOf(left.category) - stateCategories.indexOf(right.category) ||
        left.position - right.position
    )
    .map((state, position) => changedState(state, { position }))

const changedWorkflow = (
  state: Team,
  fields: Partial<Pick<Team, 'states' | 'defaultStateId' | 'milestoneMapping' | 'triageEnabled'>>
) => {
  const { ...current } = state

  return new Team({
    ...current,
    ...fields,
    states: ordered(fields.states ?? state.states),
    revision: state.revision + 1
  })
}

const updated = (team: Team, command: WorkflowCommand) =>
  Result.succeed([new TeamUpdated({ team, actor: command.actor, at: command.at })])

const addState = (state: Team, command: AddWorkflowState) => {
  if (command.category === 'triage' || command.category === 'duplicate')
    return refuse('States can be added to any category but triage and duplicate')

  if (state.states.some(existing => existing.id === command.stateId)) return Result.succeed([])

  const added = new WorkflowState({
    id: command.stateId,
    name: command.name,
    category: command.category,
    position: Number.MAX_SAFE_INTEGER,
    color: command.color,
    agentPickup: command.agentPickup ?? false
  })

  return updated(changedWorkflow(state, { states: [...state.states, added] }), command)
}

const updateState = (state: Team, command: UpdateWorkflowState) =>
  Result.flatMap(stateIn(state, command.stateId), found => {
    if (found.category === 'triage') return refuse(triageRefusal)

    const name = command.name ?? found.name
    const color = command.color ?? found.color
    const agentPickup = command.agentPickup ?? found.agentPickup

    if (name === found.name && color === found.color && agentPickup === found.agentPickup) return Result.succeed([])

    const states = state.states.map(existing =>
      existing.id === found.id ? changedState(existing, { name, color, agentPickup }) : existing
    )

    return updated(changedWorkflow(state, { states }), command)
  })

const reorderStates = (state: Team, command: ReorderWorkflowStates) => {
  if (command.category === 'triage') return refuse(triageRefusal)

  const current = ordered(state.states).filter(existing => existing.category === command.category)
  const requested = new Set(command.stateIds)

  if (
    requested.size !== command.stateIds.length ||
    requested.size !== current.length ||
    current.some(existing => !requested.has(existing.id))
  )
    return refuse(`A new order names each ${command.category} state once`)

  if (current.every((existing, index) => existing.id === command.stateIds[index])) return Result.succeed([])

  const states = state.states.map(existing =>
    existing.category === command.category
      ? changedState(existing, { position: command.stateIds.indexOf(existing.id) })
      : existing
  )

  return updated(changedWorkflow(state, { states }), command)
}

const deleteState = (state: Team, command: DeleteWorkflowState) =>
  Result.flatMap(
    Result.all([stateIn(state, command.stateId), stateIn(state, command.replacementStateId)]),
    ([deleted, replacement]) => {
      if (deleted.category === 'duplicate')
        return refuse('The duplicate state can be renamed and recoloured, but not deleted')

      if (deleted.category === 'triage') return refuse(triageRefusal)

      if (replacement.id === deleted.id) return refuse('A deleted state’s replacement is another state')

      if (replacement.category === 'triage') return refuse('Tasks do not move into Triage when a state is deleted')

      const replace = (stateId: WorkflowStateId) => (stateId === deleted.id ? replacement.id : stateId)

      const team = changedWorkflow(state, {
        states: state.states.filter(existing => existing.id !== deleted.id),
        defaultStateId: replace(state.defaultStateId),
        milestoneMapping: Object.fromEntries(
          Object.entries(state.milestoneMapping).map(([milestone, stateId]) => [milestone, replace(stateId)])
        )
      })

      return Result.succeed([
        new WorkflowStateDeleted({
          team,
          stateId: deleted.id,
          replacementStateId: replacement.id,
          actor: command.actor,
          at: command.at
        })
      ])
    }
  )

const setDefault = (state: Team, command: SetDefaultState) =>
  Result.flatMap(stateIn(state, command.stateId), found => {
    if (found.category === 'triage') return refuse('The default state cannot be the triage state')

    if (found.id === state.defaultStateId) return Result.succeed([])

    return updated(changedWorkflow(state, { defaultStateId: found.id }), command)
  })

const setMapping = (state: Team, command: SetMilestoneMapping) => {
  const mapped = Object.values(command.milestoneMapping).filter(stateId => stateId !== undefined)

  return Result.flatMap(Result.all(mapped.map(stateId => stateIn(state, stateId))), found => {
    if (found.some(mappedState => mappedState.category === 'triage'))
      return refuse('A milestone cannot move a Task into Triage')

    if (JSON.stringify(milestonesOf(command.milestoneMapping)) === JSON.stringify(milestonesOf(state.milestoneMapping)))
      return Result.succeed([])

    return updated(changedWorkflow(state, { milestoneMapping: command.milestoneMapping }), command)
  })
}

const setTriage = (state: Team, command: SetTriageEnabled, facts: TeamFacts) => {
  if (command.enabled === state.triageEnabled) return Result.succeed([])

  const triage = state.states.find(existing => existing.category === 'triage')

  if (!command.enabled)
    return triage === undefined
      ? Result.succeed([])
      : Result.succeed([
          new WorkflowStateDeleted({
            team: changedWorkflow(state, {
              states: state.states.filter(existing => existing.id !== triage.id),
              triageEnabled: false
            }),
            stateId: triage.id,
            replacementStateId: state.defaultStateId,
            actor: command.actor,
            at: command.at
          })
        ])

  const [stateId] = facts.stateIds

  if (stateId === undefined) return refuse('Turning Triage on needs an id for its state')

  const added = new WorkflowState({
    id: stateId,
    name: 'Triage',
    category: 'triage',
    position: 0,
    color: '#8b5cf6',
    agentPickup: false
  })

  return updated(changedWorkflow(state, { states: [added, ...state.states], triageEnabled: true }), command)
}

const milestonesOf = (mapping: MilestoneMapping) => [
  mapping.started,
  mapping.completed,
  mapping.failed,
  mapping.blocked,
  mapping.change_request_opened,
  mapping.merged,
  mapping.released
]

export const decide = (
  state: Team | undefined,
  command: TeamCommand,
  facts: TeamFacts
): Result.Result<readonly TeamEvent[], TeamError> => {
  if (command._tag === 'CreateTeam') return create(state, command, facts)

  if (state === undefined || state.workspaceId !== command.workspaceId)
    return Result.fail(new TeamNotFound({ teamId: command.teamId }))

  switch (command._tag) {
    case 'UpdateTeam':
      return update(state, command, facts)
    case 'SetTeamVisibility':
      return setVisibility(state, command, facts)
    case 'AddTeamMember':
      return addMember(command, facts)
    case 'RemoveTeamMember':
      return removeMember(state, command, facts)
    case 'AddWorkflowState':
      return addState(state, command)
    case 'UpdateWorkflowState':
      return updateState(state, command)
    case 'ReorderWorkflowStates':
      return reorderStates(state, command)
    case 'DeleteWorkflowState':
      return deleteState(state, command)
    case 'SetDefaultState':
      return setDefault(state, command)
    case 'SetMilestoneMapping':
      return setMapping(state, command)
    case 'SetTriageEnabled':
      return setTriage(state, command, facts)
    case 'SetTriageResponsibility':
      return setResponsibility(state, command, facts)
  }
}

/** Membership lives in the access context, so its events leave the Team as it is. */
export const evolve = (state: Team | undefined, event: TeamEvent): Team | undefined =>
  'team' in event ? event.team : state

const settled = new Set<StateCategory>(['completed', 'canceled', 'duplicate'])

/**
 * The state a milestone moves a Task to: none when unmapped, already there, or the Task's work has ended. Only
 * `released`, which follows `merged`, moves a completed Task, and only to another completed state.
 */
export const milestoneState = (
  team: Pick<Team, 'milestoneMapping' | 'states'>,
  task: { readonly stateId: WorkflowStateId; readonly stateCategory: StateCategory },
  milestone: TaskMilestone
) => {
  const target = team.states.find(state => state.id === team.milestoneMapping[milestone])

  if (target === undefined || target.id === task.stateId) return undefined

  const shipsCompleted =
    milestone === 'released' && task.stateCategory === 'completed' && target.category === 'completed'

  return settled.has(task.stateCategory) && !shipsCompleted ? undefined : target.id
}

/** A Team's first completed state, for a Task not yet completed, canceled or a duplicate. */
export const completedState = (team: Pick<Team, 'states'>, task: { readonly stateCategory: StateCategory }) => {
  if (settled.has(task.stateCategory)) return undefined

  return team.states
    .filter(state => state.category === 'completed')
    .toSorted((left, right) => left.position - right.position)[0]
}

/**
 * The state a Task goes back to once its merged change is reverted: its Team's first started state. None when it is
 * there already, or was canceled or made a duplicate.
 */
export const reopenedState = (
  team: Pick<Team, 'states'>,
  task: { readonly stateId: WorkflowStateId; readonly stateCategory: StateCategory }
) => {
  const [first] = team.states
    .filter(state => state.category === 'started')
    .toSorted((left, right) => left.position - right.position)

  if (first === undefined || first.id === task.stateId) return undefined

  return task.stateCategory === 'canceled' || task.stateCategory === 'duplicate' ? undefined : first
}
