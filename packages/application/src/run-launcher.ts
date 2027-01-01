import { createId, launchInputSchema, type Event } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { waitingOnFrom, waitingOnWords } from '@kitman/core/waiting-on'
import { eventLoopStarts, runs, tasks, taskTypes, workflowStates, type DeferredPickup } from '@kitman/db'
import { Notifications, RunLauncher, type PickupTrigger } from '@kitman/tasks/application'
import { personOf, pickupOwner, TaskId, TaskNotFound, TeamId, UserId, type RecordedActor } from '@kitman/tasks/domain'
import { openBlockers } from '@kitman/db/task-blockers'
import { and, eq, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, type KitmanDbValue } from './db'
import { admissionGateIn, deferPickupIn, laterPickupIn, lockedDispatchIn, markDispatchedIn } from './admission-hold'
import { deliveryOwnerOf } from './notifications'
import { ApplicationError } from './errors'
import { storeEventIn } from './event.service'
import { admitIn } from './program-run.store'
import { planLaunch } from './run-operations'
import { taskSimilarIn } from './similar-task'
import { taskEvent } from './task-event-envelope'
import type { Transaction } from './program-journal'

/** The most ChangeRequests a notice names, as its payload allows. */
const NotifiedChoices = 20

type Launched = {
  readonly missing: readonly string[]
  readonly choices?: readonly string[]
  readonly reason?: string
  readonly owner?: UserId
}

/** What one pickup did: the Run it admitted, or why it admitted none. */
type Outcome = { readonly runId: string } | { readonly rejection: string; readonly launched?: Launched }

/** The Kitman Event a pickup records, which `loops.automaticStarts` lists its start or rejection under. */
const pickupEventType = (trigger: PickupTrigger) => `task.${trigger}`

type TaskRow = { readonly id: string; readonly key: string; readonly teamId: string; readonly workspaceId: string }

const pickupDeduplicationScope = 'task_pickup'

const pickupEvent = (task: TaskRow, trigger: PickupTrigger, at: Date): Event =>
  taskEvent({
    id: createId(),
    workspaceId: task.workspaceId,
    teamId: task.teamId,
    taskId: task.id,
    eventType: pickupEventType(trigger),
    aggregateVersion: 1,
    data: { taskId: task.id, key: task.key, teamId: task.teamId },
    deduplicationScope: pickupDeduplicationScope,
    at
  })

const recordUnder = (tx: Transaction, event: Event, task: TaskRow, loop: string, outcome: Outcome) =>
  Effect.gen(function* () {
    yield* tx.insert(eventLoopStarts).values({
      eventId: event.id,
      workspaceId: task.workspaceId,
      teamId: task.teamId,
      loopSlug: loop,
      ...('runId' in outcome ? { runId: outcome.runId } : { rejection: outcome.rejection })
    })
    yield* markDispatchedIn(tx, event.id)
  })

const record = (tx: Transaction, task: TaskRow, trigger: PickupTrigger, loop: string, outcome: Outcome) =>
  Effect.gen(function* () {
    yield* recordUnder(tx, yield* storeEventIn(tx, pickupEvent(task, trigger, yield* currentDate)), task, loop, outcome)
  })

/** The Loop column of a pickup that found no default Loop to start. */
const NoLoop = '-'

/** Why a held Task waits, naming only blockers every reader of its Team may see, as `loops.automaticStarts` shows. */
const waitingIn = (tx: Transaction, task: TaskRow) =>
  Effect.map(openBlockers(tx, [task.id], { team: task.teamId }), open =>
    open.length === 0 ? undefined : `${task.key} is waiting on ${waitingOnWords(waitingOnFrom(open))}`
  )

const runIdOf = (actorId: string) => (actorId.startsWith('run:') ? actorId.slice('run:'.length) : undefined)

/** The person who owns the Run an agent acts in, as `run:<id>`. */
const runOwnerIn = (tx: Transaction, actorId: string) =>
  Effect.gen(function* () {
    const runId = runIdOf(actorId)

    if (runId === undefined) return undefined

    const [found] = yield* tx.select({ triggerJson: runs.triggerJson }).from(runs).where(eq(runs.id, runId)).limit(1)
    const owner = found === undefined ? undefined : deliveryOwnerOf(found)

    return owner === undefined ? undefined : UserId.make(owner)
  })

const optionalUser = (id: string | null) => (id === null ? undefined : UserId.make(id))

const needs = (key: string, missing: readonly string[]) =>
  missing.includes('owner')
    ? `${key} has nobody to own its Run: no person moved it or is assigned it, and no person or Run created it`
    : missing.includes('loop')
      ? `${key}'s Task Type has no default Loop`
      : `${key} cannot start until someone chooses its ${missing.join(', ')}`

type RunActor = Parameters<typeof admitIn>[1]['actor']

const attempt = (db: KitmanDbValue, task: TaskRow, deliveryOwner: string | undefined, actor: RunActor) =>
  db.transaction(tx =>
    Effect.gen(function* () {
      const waiting = yield* waitingIn(tx, task)

      if (waiting !== undefined) return { rejection: waiting }

      const [unsettled] = yield* tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.taskId, task.id), notInArray(runs.status, ['completed', 'failed', 'canceled', 'expired'])))
        .limit(1)

      if (unsettled !== undefined)
        return { rejection: `${task.key} already has Run ${unsettled.id}, which has not settled` }

      if (deliveryOwner === undefined)
        return { rejection: needs(task.key, ['owner']), launched: { missing: ['owner'] } }

      const { loop, manifest, launch, teamId, missing } = yield* planLaunch(
        tx,
        () => Effect.fail(new TaskNotFound({ taskId: task.id })),
        { workspaceId: task.workspaceId, task: task.id, requestedByUserId: deliveryOwner }
      )

      if (loop === undefined || missing.length > 0)
        return {
          rejection: needs(task.key, loop === undefined && !missing.includes('loop') ? ['loop'] : missing),
          launched: {
            missing,
            ...(launch.changeRequestChoices === undefined
              ? undefined
              : { choices: launch.changeRequestChoices.slice(0, NotifiedChoices).map(choice => choice.url) })
          }
        }

      const wantsTask = 'taskId' in launchInputSchema(manifest.input).properties

      const run = yield* admitIn(
        tx,
        {
          workspaceId: task.workspaceId,
          ...(teamId === undefined ? undefined : { teamId }),
          loop,
          input: wantsTask ? { taskId: task.id, ...launch.input } : launch.input,
          taskId: task.id,
          actor,
          requestedByUserId: deliveryOwner
        },
        { similar: taskSimilarIn(tx) }
      )

      return { runId: run.id }
    })
  )

const outcomeIn = (db: KitmanDbValue, tx: Transaction, task: TaskRow, owner: UserId | undefined, actor: RunActor) =>
  attempt(db, task, owner, actor).pipe(
    Effect.catchIf(
      error => error instanceof ApplicationError,
      error =>
        error.code === 'task_blocked'
          ? Effect.map(waitingIn(tx, task), (waiting): Outcome => ({
              rejection: waiting ?? `${task.key} is waiting on its blockers`
            }))
          : Effect.succeed<Outcome>({
              rejection: error.message,
              launched: { missing: [error.code], reason: error.message }
            })
    )
  )

const pickupTask = (tx: Transaction, taskId: string) =>
  tx
    .select({
      id: tasks.id,
      key: tasks.taskKey,
      title: tasks.title,
      teamId: tasks.teamId,
      workspaceId: tasks.workspaceId,
      assigneeId: tasks.assigneeId,
      creatorActorType: tasks.creatorActorType,
      creatorActorId: tasks.creatorActorId,
      pickupMoverId: tasks.pickupMoverId,
      defaultLoop: taskTypes.defaultLoop,
      inPickupState: workflowStates.agentPickup
    })
    .from(tasks)
    .innerJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
    .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
    .where(eq(tasks.id, taskId))
    .limit(1)

type PickupTask = Effect.Success<ReturnType<typeof pickupTask>>[number]

const ownerIn = (tx: Transaction, task: PickupTask, mover: UserId | undefined) =>
  Effect.gen(function* () {
    const creator = { type: task.creatorActorType, id: task.creatorActorId }

    return pickupOwner({
      mover,
      assigneeId: optionalUser(task.assigneeId),
      creator: personOf(creator) ?? (yield* runOwnerIn(tx, creator.id))
    })
  })

const runActorOf = (actor: RecordedActor): RunActor =>
  actor.type === 'human' ? { actorType: 'human', actorId: actor.id } : { actorType: 'agent', actorId: actor.id }

/** Why a pickup started no Run, for its Start Notification, when it should leave one. */
const refusalOf = (outcome: Outcome, owner: UserId | undefined): Launched =>
  'runId' in outcome || outcome.launched === undefined
    ? { missing: [] }
    : owner === undefined
      ? outcome.launched
      : { ...outcome.launched, owner }

/** The Task a queued pickup names, in the Event's Workspace, as Start Notifications show it. */
export type QueuedPickupTask = {
  readonly id: TaskId
  readonly key: string
  readonly title: string
  readonly workspaceId: string
  readonly teamId: TeamId
}

/**
 * Starts the Run of a pickup the admission gate deferred, as its launch would have: for the mover and actor it recorded.
 * A Task that left that pickup since, or was picked up again behind it, starts none here.
 */
export const pickUpQueuedIn = (
  db: KitmanDbValue,
  tx: Transaction,
  event: Event,
  position: number,
  pickup: DeferredPickup
) =>
  Effect.gen(function* () {
    const [task] = yield* pickupTask(tx, pickup.taskId).for('no key update', { of: tasks })

    if (task === undefined || task.workspaceId !== event.workspaceId) return undefined

    const loop = task.defaultLoop ?? NoLoop

    if (yield* laterPickupIn(tx, position, task.id)) {
      yield* recordUnder(tx, event, task, loop, {
        rejection: `${task.key} was picked up again while new Runs were held; that later pickup starts it`
      })

      return undefined
    }

    if (!task.inPickupState || task.teamId !== pickup.teamId) {
      yield* recordUnder(tx, event, task, loop, {
        rejection: `${task.key} left its pickup state while new Runs were held`
      })

      return undefined
    }

    const owner = yield* ownerIn(tx, task, optionalUser(pickup.mover ?? null))
    const outcome = yield* outcomeIn(db, tx, task, owner, runActorOf(pickup.actor))

    yield* recordUnder(tx, event, task, loop, outcome)

    const refused = refusalOf(outcome, owner)

    if (refused.missing.length === 0) return undefined

    const shown: QueuedPickupTask = {
      id: TaskId.make(task.id),
      key: task.key,
      title: task.title,
      workspaceId: task.workspaceId,
      teamId: TeamId.make(task.teamId)
    }

    return { task: shown, refused }
  })

/**
 * Agent pickup's launches: "Start run" for the Task Type's default Loop, admitted in the transaction of the move. Each
 * records its Run, or why it started none, under a `task.picked_up` or `task.unblocked` Event; a retry records only the
 * Run it started, under `task.retried`, and gives why it started none. A closed admission gate queues a pickup's Event,
 * which the worker starts once the gate opens.
 */
export const RunLauncherLive = Layer.effect(
  RunLauncher,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const notifications = yield* Notifications

    return {
      launch: ({ taskId, actor, trigger }) =>
        db
          .transaction(tx =>
            Effect.gen(function* () {
              const [task] = yield* pickupTask(tx, taskId)

              if (task === undefined) return { missing: [] }

              const mover =
                trigger !== 'picked_up'
                  ? optionalUser(task.pickupMoverId)
                  : (personOf(actor) ?? (yield* runOwnerIn(tx, actor.id)))

              if (trigger === 'picked_up')
                yield* tx
                  .update(tasks)
                  .set({ pickupMoverId: mover ?? null, updatedAt: sql`${tasks.updatedAt}` })
                  .where(eq(tasks.id, task.id))

              const owner = yield* ownerIn(tx, task, mover)
              const loop = task.defaultLoop ?? NoLoop

              if (trigger === 'retried') {
                // A refused retry keeps its notice, so the worker tries it again once the gate opens.
                if ((yield* admissionGateIn(tx)) !== undefined) return { missing: [] }

                const outcome = yield* outcomeIn(db, tx, task, owner, runActorOf(actor))

                if ('runId' in outcome) yield* record(tx, task, trigger, loop, outcome)

                return refusalOf(outcome, owner)
              }

              const event = yield* storeEventIn(tx, pickupEvent(task, trigger, yield* currentDate))
              const dispatch = yield* lockedDispatchIn(tx, event.id)

              if (dispatch?.queuedAt != null) {
                yield* deferPickupIn(tx, event.id, {
                  taskId: task.id,
                  teamId: task.teamId,
                  trigger,
                  ...(mover === undefined ? undefined : { mover }),
                  actor: { type: actor.type, id: actor.id }
                })

                return { missing: [] }
              }

              const outcome = yield* outcomeIn(db, tx, task, owner, runActorOf(actor))

              yield* recordUnder(tx, event, task, loop, outcome)

              return refusalOf(outcome, owner)
            })
          )
          .pipe(Effect.provideService(Notifications, notifications), Effect.orDie)
    }
  })
)
