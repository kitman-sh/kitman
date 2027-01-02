import { missions, tasks, taskTeams, workflowStates } from '@kitman/db'
import { TaskId, WorkflowStateId } from '@kitman/tasks/domain'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { readerOf, visibleMissions } from './missions'
import { type ProgramLease, type StoreContext, preferredPickup, requireRunLease } from './shared'

/** `Started`: the gate moved to its Team's pickup state; `Left`: it was already past Backlog and Triage. */
export type GateStart =
  | { readonly _tag: 'Started'; readonly taskId: string; readonly fromStateId: string; readonly stateId: string }
  | { readonly _tag: 'Left'; readonly taskId: string; readonly stateCategory: string }

export interface GateStartStore {
  /**
   * Moves the Mission's gate Task from Backlog or Triage to its Team's pickup state as an agent of the leased Run, so
   * the gate's own check decides: refused with gate_not_ready or gate_start_not_allowed. A gate in any other state is
   * left. A Mission its Delivery Owner cannot read is not found.
   */
  readonly startGate: (lease: ProgramLease, request: { readonly missionId: string }) => Effect.Effect<GateStart, Error>
}

const resting: ReadonlySet<string> = new Set(['backlog', 'triage'])

export const gateStartStore = ({ db, taskCommands }: StoreContext): GateStartStore => ({
  startGate: (lease, { missionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const reader = yield* readerOf(tx, run)

        const [mission] = reader.member
          ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
          : []

        if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

        if (mission.gateTaskId === null)
          return yield* new ApplicationNotFoundError(`Mission ${missionId} has no gate Task`)

        // Held until the move commits, so a second check reads the gate's new state and moves nothing.
        const [gate] = yield* tx
          .select({
            taskId: tasks.id,
            teamId: tasks.teamId,
            stateId: tasks.stateId,
            stateCategory: tasks.stateCategory
          })
          .from(tasks)
          .where(eq(tasks.id, mission.gateTaskId))
          .for('update')

        if (gate === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} has no gate Task`)

        if (!resting.has(gate.stateCategory))
          return { _tag: 'Left' as const, taskId: gate.taskId, stateCategory: gate.stateCategory }

        const [team] = yield* tx
          .select({ defaultStateId: taskTeams.defaultStateId })
          .from(taskTeams)
          .where(eq(taskTeams.teamId, gate.teamId))
          .limit(1)

        const pickups = yield* tx
          .select({ id: workflowStates.id, pickup: workflowStates.agentPickup })
          .from(workflowStates)
          .where(and(eq(workflowStates.teamId, gate.teamId), eq(workflowStates.agentPickup, true)))
          .orderBy(asc(workflowStates.position))

        const pickup = preferredPickup(pickups, team?.defaultStateId)

        if (pickup === undefined)
          return yield* new ApplicationError('no_pickup_state', `The gate Task's Team has no pickup state`)

        yield* taskCommands
          .changeState({
            workspaceId: run.workspaceId,
            taskId: TaskId.make(gate.taskId),
            stateId: WorkflowStateId.make(pickup.id),
            actor: { type: 'agent', id: `run:${run.id}` }
          })
          .pipe(
            Effect.catchTags({
              GateNotReady: refused => Effect.fail(new ApplicationError('gate_not_ready', refused.message)),
              GateStartNotAllowed: refused =>
                Effect.fail(new ApplicationError('gate_start_not_allowed', refused.message))
            })
          )

        return { _tag: 'Started' as const, taskId: gate.taskId, fromStateId: gate.stateId, stateId: pickup.id }
      })
    )
})
