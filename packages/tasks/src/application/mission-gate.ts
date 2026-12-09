import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  GateAdoptionRefused,
  GateCycle,
  GateInProgress,
  GateUnreadable,
  MissionHasNoPromise,
  TeamCannotHoldGate,
  type MissionId,
  MissionNotFound,
  TaskId,
  type TeamId,
  UserId,
  type Actor,
  Mission,
  type Task,
  type TaskChangeCause,
  type TaskNotFound,
  type TaskOrigin,
  type TaskScopeMissing,
  type TeamNotFound,
  type TaskError
} from '../domain'
import { MissionCompletion, MissionRepository, TaskRepository, TeamRepository, WorkTransaction } from './ports'
import type { Team } from '../domain'
import { TaskCommands } from './task-commands'

/** What a person or a Run asks of a Mission's gate. */
export const MissionGateEnsure = Schema.Struct({
  /** Criteria the gate gains, each once. */
  criteria: Schema.Array(Schema.String),
  /** Tasks that block the gate. */
  blockerTaskIds: Schema.Array(TaskId),
  /** A Backlog or Triage Task of the Mission, in no Milestone, to make the gate when it has none. */
  fromTaskId: Schema.optionalKey(TaskId)
})

export type GateEnsure = {
  readonly workspaceId: string
  readonly missionId: MissionId
  readonly criteria: readonly string[]
  readonly blockerTaskIds: readonly TaskId[]
  /** A Task to make the gate when the Mission has none. */
  readonly fromTaskId?: TaskId
  /** The Team a new gate is made in: the first blocker's when left out. */
  readonly teamId?: TeamId
  /** The origin of a gate made here; manual when left out. */
  readonly origin?: TaskOrigin
  readonly actor: Actor
  readonly cause?: TaskChangeCause
}

export type GateEnsureError =
  | MissionNotFound
  | MissionHasNoPromise
  | GateInProgress
  | GateUnreadable
  | GateAdoptionRefused
  | GateCycle
  | TeamCannotHoldGate
  | TaskNotFound
  | TeamNotFound
  | TaskError
  | TaskScopeMissing

const gateTitle = (mission: Mission) => `Gate: ${mission.name}`.slice(0, 240)

export const promiseCriterion = (promise: string) => `The Mission's Promise holds: ${promise}`

const holdsGate = (task: Task) => task.stateCategory === 'backlog' || task.stateCategory === 'triage'

/** The state a held Task waits in: the Team's first Backlog state, else its Triage. */
export const holdingState = (team: Team) =>
  team.states.filter(state => state.category === 'backlog').sort((a, b) => a.position - b.position)[0] ??
  team.states.find(state => state.category === 'triage')

/** Appends what `criteria` adds to `existing`, each text once. */
export const withCriteria = (existing: readonly string[], criteria: readonly string[]) => {
  const all = [...existing]

  for (const criterion of criteria) if (!all.includes(criterion)) all.push(criterion)

  return all
}

/**
 * Keeps a Mission's one gate Task: makes it, or adopts `fromTaskId`, in Backlog when the Mission has none, appends the
 * criteria it lacks and relates each blocker. Joins the caller's transaction.
 */
export class MissionGate extends Context.Service<
  MissionGate,
  {
    /**
     * Takes the locks `ensure` takes, so a caller can read the Mission's gate and act on it before ensuring it; the
     * Mission when there is one.
     */
    readonly lock: (input: {
      readonly workspaceId: string
      readonly missionId: MissionId
    }) => Effect.Effect<Option.Option<Mission>>
    readonly ensure: (input: GateEnsure) => Effect.Effect<Task, GateEnsureError>
  }
>()('@kitman/tasks/MissionGate') {}

export const MissionGateLive = Layer.effect(
  MissionGate,
  Effect.gen(function* () {
    const missions = yield* MissionRepository
    const tasks = yield* TaskRepository
    const teams = yield* TeamRepository
    const commands = yield* TaskCommands
    const transaction = yield* WorkTransaction
    const completion = yield* MissionCompletion

    const changeOf = (input: GateEnsure) => ({
      workspaceId: input.workspaceId,
      actor: input.actor,
      ...(input.cause === undefined ? undefined : { cause: input.cause })
    })

    const backlogOf = (teamId: TeamId) =>
      Effect.map(teams.findAsKitman(teamId), team => Option.getOrUndefined(Option.map(team, holdingState)))

    const refuseAdoption = (input: GateEnsure, mission: Mission, taskId: TaskId) =>
      Effect.gen(function* () {
        const refused = (reason: string) => new GateAdoptionRefused({ taskId, missionId: mission.id, reason })
        const found = Option.getOrUndefined(yield* tasks.find(taskId))

        if (found === undefined || found.workspaceId !== input.workspaceId || found.projectId !== mission.id)
          return yield* refused('it is not a Task in this Mission')

        if (found.milestoneId !== undefined) return yield* refused('it is in a Milestone')

        if (!holdsGate(found)) return yield* refused(`it is ${found.stateCategory}, not in Backlog or Triage`)

        if (input.blockerTaskIds.includes(taskId)) return yield* refused('it is one of the blockers')

        const other = yield* completion.gateOf(taskId)

        if (other !== undefined && other.missionId !== mission.id) return yield* refused("it is another Mission's gate")

        const backlog = found.stateCategory === 'triage' ? yield* backlogOf(found.teamId) : undefined

        return backlog?.category === 'backlog'
          ? yield* commands.accept({ ...changeOf(input), taskId, stateId: backlog.id })
          : found
      })

    const madeGate = (input: GateEnsure, mission: Mission) =>
      Effect.gen(function* () {
        const firstBlocker =
          input.blockerTaskIds[0] === undefined
            ? undefined
            : Option.getOrUndefined(yield* tasks.find(input.blockerTaskIds[0]))

        const teamId =
          input.teamId ??
          firstBlocker?.teamId ??
          (yield* commands.chooseTeam({
            workspaceId: input.workspaceId,
            ...(input.actor.type === 'human' ? { person: UserId.make(input.actor.id) } : undefined)
          }))

        const held = yield* backlogOf(teamId)

        if (held === undefined) return yield* new TeamCannotHoldGate({ teamId })

        return yield* commands.create({
          workspaceId: input.workspaceId,
          teamId,
          title: gateTitle(mission),
          stateId: held.id,
          ...(mission.promise === undefined ? undefined : { promise: mission.promise }),
          projectId: mission.id,
          origin: input.origin ?? { kind: 'manual' },
          actor: input.actor,
          ...(input.cause === undefined ? undefined : { cause: input.cause }),
          launching: true
        })
      })

    const lock = (input: { readonly workspaceId: string; readonly missionId: MissionId }) =>
      Effect.gen(function* () {
        const inWorkspace = (found: Mission) => found.workspaceId === input.workspaceId
        const unlocked = Option.filter(yield* missions.find(input.missionId), inWorkspace)

        // A Mission without a Promise has no gate to keep.
        if (Option.isNone(unlocked) || unlocked.value.promise === undefined) return unlocked

        // Gate membership is read under the lock every change that can complete a Mission takes.
        yield* completion.lock(input.workspaceId)

        if (!(yield* missions.lock(input.missionId))) return Option.none<Mission>()

        return Option.filter(yield* missions.find(input.missionId), inWorkspace)
      })

    const ensure = (input: GateEnsure) =>
      transaction.run(
        Effect.gen(function* () {
          const mission = Option.getOrUndefined(yield* lock(input))

          if (mission === undefined) return yield* new MissionNotFound({ projectId: input.missionId })

          const promise = mission.promise

          if (promise === undefined) return yield* new MissionHasNoPromise({ missionId: mission.id })

          const change = changeOf(input)

          // Read for every Team: a gate the caller cannot see is still the Mission's gate.
          const [current] = mission.gateTaskId === undefined ? [] : yield* tasks.lockAll([mission.gateTaskId])

          if (current !== undefined && Option.isNone(yield* tasks.find(current.id)))
            return yield* new GateUnreadable({ missionId: mission.id })

          if (current !== undefined && !holdsGate(current))
            return yield* new GateInProgress({
              taskId: current.key,
              missionId: mission.id,
              state: current.stateCategory
            })

          const gate =
            current ??
            (input.fromTaskId === undefined
              ? yield* madeGate(input, mission)
              : yield* refuseAdoption(input, mission, input.fromTaskId))

          const criteria = withCriteria(gate.acceptanceCriteria, [...input.criteria, promiseCriterion(promise)])

          const edited =
            current === undefined && gate.title !== gateTitle(mission) ? { title: gateTitle(mission) } : undefined

          const promised = current === undefined && gate.promise !== promise ? { promise } : undefined

          if (criteria.length !== gate.acceptanceCriteria.length || edited !== undefined || promised !== undefined)
            yield* commands.edit({
              ...change,
              taskId: gate.id,
              expectedRevision: gate.revision,
              acceptanceCriteria: criteria,
              ...edited,
              ...promised
            })

          for (const blocker of input.blockerTaskIds)
            yield* commands.addRelation({ ...change, taskId: blocker, relatedTaskId: gate.id, kind: 'blocks' }).pipe(
              Effect.catchTags({
                RelationExists: () => Effect.void,
                // The gate itself, given as a blocker, blocks nothing.
                RelationToSelf: () => Effect.void,
                BlockingCycle: () =>
                  Effect.flatMap(tasks.find(blocker), found =>
                    Effect.fail(
                      new GateCycle({
                        taskId: Option.match(found, { onNone: () => blocker, onSome: task => task.key }),
                        missionId: mission.id
                      })
                    )
                  )
              })
            )

          if (current === undefined) {
            const { revision, ...rest } = mission

            if (
              !(yield* missions.update(new Mission({ ...rest, gateTaskId: gate.id, revision: revision + 1 }), revision))
            )
              return yield* Effect.die(`Mission ${mission.id} changed under its row lock`)
          }

          return Option.getOrElse(yield* tasks.find(gate.id), () => gate)
        })
      )

    return MissionGate.of({
      lock: input => transaction.run(lock(input)),
      ensure: Effect.fn('MissionGate.ensure')(ensure)
    })
  })
)
