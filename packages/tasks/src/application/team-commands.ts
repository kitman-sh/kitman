import { currentDate } from './clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  AddTeamMember,
  AddWorkflowState,
  ChangeTaskState,
  CreateTeam,
  decide,
  decideTask,
  defaultStateCount,
  DeleteWorkflowState,
  evolve,
  evolveTask,
  RemoveTeamMember,
  ReorderWorkflowStates,
  SetDefaultState,
  SetMilestoneMapping,
  SetTeamVisibility,
  SetTriageEnabled,
  SetTriageResponsibility,
  StateCategory,
  UpdateTeam,
  UpdateWorkflowState,
  TeamKey,
  UserId,
  WorkflowStateId,
  type Actor,
  type LastTeamMember,
  type MemberNotInWorkspace,
  type MilestoneMapping,
  type NotTeamMember,
  type StateNotInTeam,
  type Team,
  type TeamCommand,
  type TeamId,
  type TeamKeyTaken,
  type TeamNotFound,
  Visibility,
  type WorkflowChangeRefused,
  type WorkflowStateDeleted,
  allCatalogMeasures
} from '../domain'
import {
  AuditLog,
  CatalogMeasures,
  auditVerb,
  Ids,
  TaskEventSink,
  TaskKeyRegistry,
  TaskRepository,
  TeamDirectory,
  TeamRepository,
  WorkTransaction
} from './ports'
import { lockReleased, taskPickup } from './task-pickup'

/** A request to make a Team; the key is derived from the name when left out. */
export const TeamCreate = Schema.Struct({
  name: Schema.NonEmptyString,
  key: Schema.optionalKey(TeamKey),
  description: Schema.optionalKey(Schema.String)
})

/** A request to change a Team; an empty description removes it. Only a member may change its visibility. */
export const TeamUpdate = Schema.Struct({
  name: Schema.optionalKey(Schema.NonEmptyString),
  key: Schema.optionalKey(TeamKey),
  description: Schema.optionalKey(Schema.String),
  visibility: Schema.optionalKey(Visibility)
})

export const TeamMemberAdd = Schema.Struct({ userId: UserId })

export const WorkflowStateAdd = Schema.Struct({
  name: Schema.NonEmptyString,
  category: StateCategory,
  color: Schema.String,
  /** Whether entering the state starts agents on the Task. */
  agentPickup: Schema.optionalKey(Schema.Boolean)
})

export const WorkflowStateUpdate = Schema.Struct({
  name: Schema.optionalKey(Schema.NonEmptyString),
  color: Schema.optionalKey(Schema.String),
  agentPickup: Schema.optionalKey(Schema.Boolean)
})

/** A category's states in their new order, each named once. */
export const WorkflowStateOrder = Schema.Struct({
  category: StateCategory,
  stateIds: Schema.Array(WorkflowStateId)
})

export const WorkflowStateReplacement = Schema.Struct({ replacementStateId: WorkflowStateId })

export const DefaultStateChange = Schema.Struct({ stateId: WorkflowStateId })

export const TriageSetting = Schema.Struct({ enabled: Schema.Boolean })

/** Who takes triage duty, in turn. */
export const TriageRotation = Schema.Struct({ memberIds: Schema.Array(UserId) })

type NewTeam = {
  readonly workspaceId: string
  readonly name: string
  readonly key?: TeamKey
  readonly description?: string
  readonly creator: UserId
  readonly actor: Actor
}

type WorkflowRef = {
  readonly teamId: TeamId
  readonly workspaceId: string
  readonly actor: Actor
}

type WorkflowError = TeamNotFound | StateNotInTeam | WorkflowChangeRefused

type Membership = {
  readonly teamId: TeamId
  readonly workspaceId: string
  readonly userId: UserId
  readonly actor: Actor
}

export class TeamCommands extends Context.Service<
  TeamCommands,
  {
    /** Gives an access-context team its Team record with the default workflow; a repeat changes nothing. */
    readonly register: (input: {
      readonly teamId: TeamId
      readonly workspaceId: string
      readonly name: string
      readonly actor: Actor
    }) => Effect.Effect<Team, TeamKeyTaken>
    /** Makes a Team with the default workflow and its creator in it. */
    readonly create: (input: NewTeam) => Effect.Effect<Team, TeamKeyTaken>
    /** Makes a new Workspace's first Team, named after it, with `member` in it. */
    readonly createFirstTeam: (input: {
      readonly workspaceId: string
      readonly name: string
      readonly member: UserId
      readonly actor: Actor
    }) => Effect.Effect<Team, TeamKeyTaken>
    /** Renames the Team, changes its key or description; an empty description removes it. */
    readonly update: (input: {
      readonly teamId: TeamId
      readonly workspaceId: string
      readonly name?: string
      readonly key?: TeamKey
      readonly description?: string
      readonly actor: Actor
    }) => Effect.Effect<Team, TeamNotFound | TeamKeyTaken>
    readonly addMember: (input: Membership) => Effect.Effect<void, TeamNotFound | MemberNotInWorkspace>
    /** The last member of a private Team cannot leave it. */
    readonly removeMember: (input: Membership) => Effect.Effect<void, TeamNotFound | LastTeamMember>
    /** A member closes the Team to everyone else, or opens it to the Workspace again. */
    readonly setVisibility: (input: {
      readonly teamId: TeamId
      readonly workspaceId: string
      readonly visibility: Visibility
      readonly actor: Actor
    }) => Effect.Effect<Team, TeamNotFound | NotTeamMember>
    readonly addState: (input: WorkflowRef & typeof WorkflowStateAdd.Type) => Effect.Effect<Team, WorkflowError>
    readonly updateState: (
      input: WorkflowRef & { readonly stateId: WorkflowStateId } & typeof WorkflowStateUpdate.Type
    ) => Effect.Effect<Team, WorkflowError>
    readonly reorderStates: (input: WorkflowRef & typeof WorkflowStateOrder.Type) => Effect.Effect<Team, WorkflowError>
    /** Deletes a state, moving its Tasks to the replacement with history caused by the workflow change. */
    readonly deleteState: (
      input: WorkflowRef & { readonly stateId: WorkflowStateId } & typeof WorkflowStateReplacement.Type
    ) => Effect.Effect<Team, WorkflowError>
    readonly setDefaultState: (
      input: WorkflowRef & typeof DefaultStateChange.Type
    ) => Effect.Effect<Team, WorkflowError>
    readonly setMilestoneMapping: (
      input: WorkflowRef & { readonly milestoneMapping: MilestoneMapping }
    ) => Effect.Effect<Team, WorkflowError>
    /** Turns Triage on, or off, moving its Tasks to the default state with history caused by the workflow change. */
    readonly setTriageEnabled: (input: WorkflowRef & typeof TriageSetting.Type) => Effect.Effect<Team, WorkflowError>
    /** Sets who takes triage duty, each a member of the Team once, keeping the turn with whoever was next. */
    readonly setTriageResponsibility: (
      input: WorkflowRef & typeof TriageRotation.Type
    ) => Effect.Effect<Team, WorkflowError>
  }
>()('@kitman/tasks/TeamCommands') {}

export const TeamCommandsLive = Layer.effect(
  TeamCommands,
  Effect.gen(function* () {
    const teams = yield* TeamRepository
    const directory = yield* TeamDirectory
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const taskKeys = yield* TaskKeyRegistry
    const tasks = yield* TaskRepository
    const sink = yield* TaskEventSink
    const catalog = yield* CatalogMeasures
    const pickUp = yield* taskPickup
    const lockForRelease = yield* lockReleased
    const audit = yield* AuditLog

    const now = currentDate

    const noWorkflowChange = { StateNotInTeam: Effect.die, WorkflowChangeRefused: Effect.die }

    const noMembershipRule = { NotTeamMember: Effect.die, LastTeamMember: Effect.die }

    const factsFor = (command: TeamCommand) =>
      Effect.all({
        takenKeys: teams.takenKeys(command.workspaceId),
        stateIds: Effect.replicateEffect(
          Effect.map(ids.next, id => WorkflowStateId.make(id)),
          defaultStateCount
        ),
        members: Effect.map(directory.membersOf(command.workspaceId, command.teamId), members => new Set(members)),
        // Only adding a member asks who is in the Workspace, and only about that person.
        workspaceMembers: Effect.map(
          command._tag === 'AddTeamMember'
            ? directory.peopleAmong(command.workspaceId, [command.userId])
            : Effect.succeed([]),
          people => new Set<string>(people.map(person => person.id))
        )
      })

    const moveTasks = (before: Team, event: WorkflowStateDeleted) =>
      Effect.gen(function* () {
        for (const task of yield* tasks.inState(event.team.id, event.stateId)) {
          const command = new ChangeTaskState({
            taskId: task.id,
            workspaceId: task.workspaceId,
            actor: event.actor,
            cause: { kind: 'workflow', teamId: event.team.id },
            at: event.at,
            stateId: event.replacementStateId
          })

          const events = yield* Effect.orDie(
            Effect.fromResult(decideTask(task, command, { team: event.team, number: task.number }))
          )

          const moved = events.reduce(evolveTask, task)

          if (moved === undefined || !(yield* tasks.update(moved, task.revision)))
            return yield* Effect.die(`Task ${task.id} changed while its state was deleted`)

          yield* lockForRelease(before, event.team, events)
          yield* sink.publish(events)
          yield* pickUp(before, event.team, events)
        }
      })

    /** Decides `command` against the Team as stored, and saves what it decided. */
    const execute = <C extends TeamCommand>(command: C) =>
      Effect.gen(function* () {
        const state = Option.getOrUndefined(yield* teams.find(command.teamId))
        const events = yield* Effect.fromResult(decide(state, command, yield* factsFor(command)))

        // Who can see the Team decides whether its work counts toward a Vision's catalog measures.
        const readers =
          state !== undefined &&
          events.some(
            event =>
              event._tag === 'TeamMemberAdded' ||
              event._tag === 'TeamMemberRemoved' ||
              (event._tag === 'TeamUpdated' && event.team.visibility !== state.visibility)
          )
            ? { visibility: state.visibility, memberIds: yield* directory.membersOf(command.workspaceId, state.id) }
            : undefined

        for (const event of events)
          switch (event._tag) {
            case 'TeamCreated':
              yield* teams.insert(event.team)
              break
            case 'TeamUpdated':
              yield* teams.update(event.team, Option.fromUndefinedOr(event.previousKey))

              if (event.previousKey !== undefined) yield* taskKeys.rekeyTeam(event.team.id, event.team.key)

              if (event.team.name !== state?.name) yield* directory.rename(event.team.id, event.team.name)

              if (state !== undefined && event.team.visibility !== state.visibility)
                yield* directory.setVisibility(event.team.id, event.team.visibility)
              break
            case 'WorkflowStateDeleted':
              if (state === undefined) return yield* Effect.die(`${command._tag} on no Team`)

              yield* moveTasks(state, event)
              yield* teams.update(event.team, Option.none())
              break
            case 'TeamMemberAdded':
              yield* directory.addMember(event.teamId, event.userId)
              break
            case 'TeamMemberRemoved':
              yield* directory.removeMember(event.teamId, event.userId)
          }

        if (readers !== undefined)
          yield* catalog.recompute([{ kind: 'team', teamId: command.teamId, before: readers }], {
            key: `team-${command.teamId}-${yield* ids.next}`,
            at: yield* now,
            measures: allCatalogMeasures
          })

        const team = events.reduce(evolve, state)

        for (const event of events)
          yield* audit.record({
            workspaceId: command.workspaceId,
            actor: event.actor,
            action: `team.${auditVerb(event._tag)}`,
            entity: { type: 'team', id: command.teamId }
          })

        if (team === undefined) return yield* Effect.die(`${command._tag} left no Team`)

        if (events.length > 0) yield* teams.announce(team)

        return team
      })

    const create = (input: NewTeam) =>
      Effect.gen(function* () {
        const teamId = yield* directory.create({ workspaceId: input.workspaceId, name: input.name })

        return yield* execute(new CreateTeam({ ...input, teamId, at: yield* now }))
      })

    const changeWorkflow = (command: (at: Date) => TeamCommand) =>
      transaction.run(
        Effect.flatMap(now, at => execute(command(at))).pipe(
          Effect.catchTags({ TeamKeyTaken: Effect.die, MemberNotInWorkspace: Effect.die, ...noMembershipRule })
        )
      )

    return TeamCommands.of({
      register: Effect.fn('TeamCommands.register')(function* (input) {
        return yield* transaction.run(
          Effect.flatMap(now, at => execute(new CreateTeam({ ...input, at }))).pipe(
            Effect.catchTags({
              TeamNotFound: Effect.die,
              MemberNotInWorkspace: Effect.die,
              ...noWorkflowChange,
              ...noMembershipRule
            })
          )
        )
      }),
      create: Effect.fn('TeamCommands.create')(function* (input) {
        return yield* transaction.run(
          create(input).pipe(
            Effect.catchTags({
              TeamNotFound: Effect.die,
              MemberNotInWorkspace: Effect.die,
              ...noWorkflowChange,
              ...noMembershipRule
            })
          )
        )
      }),
      createFirstTeam: Effect.fn('TeamCommands.createFirstTeam')(function* (input) {
        return yield* transaction.run(
          create({ workspaceId: input.workspaceId, name: input.name, creator: input.member, actor: input.actor }).pipe(
            Effect.catchTags({
              TeamNotFound: Effect.die,
              MemberNotInWorkspace: Effect.die,
              ...noWorkflowChange,
              ...noMembershipRule
            })
          )
        )
      }),
      update: Effect.fn('TeamCommands.update')(function* (input) {
        return yield* transaction.run(
          Effect.flatMap(now, at => execute(new UpdateTeam({ ...input, at }))).pipe(
            Effect.catchTags({ MemberNotInWorkspace: Effect.die, ...noWorkflowChange, ...noMembershipRule })
          )
        )
      }),
      setVisibility: Effect.fn('TeamCommands.setVisibility')(function* (input) {
        return yield* transaction.run(
          Effect.flatMap(now, at => execute(new SetTeamVisibility({ ...input, at }))).pipe(
            Effect.catchTags({
              TeamKeyTaken: Effect.die,
              MemberNotInWorkspace: Effect.die,
              LastTeamMember: Effect.die,
              ...noWorkflowChange
            })
          )
        )
      }),
      addMember: Effect.fn('TeamCommands.addMember')(function* (input) {
        yield* transaction.run(
          Effect.flatMap(now, at => execute(new AddTeamMember({ ...input, at }))).pipe(
            Effect.catchTags({ TeamKeyTaken: Effect.die, ...noWorkflowChange, ...noMembershipRule })
          )
        )
      }),
      removeMember: Effect.fn('TeamCommands.removeMember')(function* (input) {
        yield* transaction.run(
          Effect.flatMap(now, at => execute(new RemoveTeamMember({ ...input, at }))).pipe(
            Effect.catchTags({
              TeamKeyTaken: Effect.die,
              MemberNotInWorkspace: Effect.die,
              NotTeamMember: Effect.die,
              ...noWorkflowChange
            })
          )
        )
      }),
      addState: Effect.fn('TeamCommands.addState')(function* (input) {
        const stateId = WorkflowStateId.make(yield* ids.next)

        return yield* changeWorkflow(at => new AddWorkflowState({ ...input, stateId, at }))
      }),
      updateState: Effect.fn('TeamCommands.updateState')(function* (input) {
        return yield* changeWorkflow(at => new UpdateWorkflowState({ ...input, at }))
      }),
      reorderStates: Effect.fn('TeamCommands.reorderStates')(function* (input) {
        return yield* changeWorkflow(at => new ReorderWorkflowStates({ ...input, at }))
      }),
      deleteState: Effect.fn('TeamCommands.deleteState')(function* (input) {
        return yield* changeWorkflow(at => new DeleteWorkflowState({ ...input, at }))
      }),
      setDefaultState: Effect.fn('TeamCommands.setDefaultState')(function* (input) {
        return yield* changeWorkflow(at => new SetDefaultState({ ...input, at }))
      }),
      setMilestoneMapping: Effect.fn('TeamCommands.setMilestoneMapping')(function* (input) {
        return yield* changeWorkflow(at => new SetMilestoneMapping({ ...input, at }))
      }),
      setTriageEnabled: Effect.fn('TeamCommands.setTriageEnabled')(function* (input) {
        return yield* changeWorkflow(at => new SetTriageEnabled({ ...input, at }))
      }),
      setTriageResponsibility: Effect.fn('TeamCommands.setTriageResponsibility')(function* (input) {
        return yield* changeWorkflow(at => new SetTriageResponsibility({ ...input, at }))
      })
    })
  })
)
