import { createId, launchInputSchema, type Event } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { waitingOnFrom, waitingOnWords } from '@kitman/core/waiting-on'
import { eventLoopStarts, runs, tasks, taskTypes } from '@kitman/db'
import { Notifications, RunLauncher, type PickupTrigger } from '@kitman/tasks/application'
import { personOf, pickupOwner, TaskNotFound, UserId } from '@kitman/tasks/domain'
import { openBlockers } from '@kitman/db/task-blockers'
import { and, eq, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { deliveryOwnerOf } from './notifications'
import { ApplicationError } from './errors'
import { storeEventIn } from './event.service'
import { admitIn } from './program-run.store'
import { planLaunch } from './run-operations'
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

const pickupEvent = (task: TaskRow, trigger: PickupTrigger, at: Date): Event =>
  taskEvent({
    id: createId(),
    workspaceId: task.workspaceId,
    teamId: task.teamId,
    taskId: task.id,
    eventType: pickupEventType(trigger),
    aggregateVersion: 1,
    data: { taskId: task.id, key: task.key, teamId: task.teamId },
    deduplicationScope: 'task_pickup',
    at
  })

const record = (tx: Transaction, task: TaskRow, trigger: PickupTrigger, loop: string, outcome: Outcome) =>
  Effect.gen(function* () {
    const event = yield* storeEventIn(tx, pickupEvent(task, trigger, yield* currentDate))

    yield* tx.insert(eventLoopStarts).values({
      eventId: event.id,
      workspaceId: task.workspaceId,
      teamId: task.teamId,
      loopSlug: loop,
      ...('runId' in outcome ? { runId: outcome.runId } : { rejection: outcome.rejection })
    })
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

/**
 * Agent pickup's launches: "Start run" for the Task Type's default Loop, admitted in the transaction of the move. Each
 * records its Run, or why it started none, under a `task.picked_up` or `task.unblocked` Event; a retry records only the
 * Run it started, under `task.retried`, and gives why it started none.
 */
export const RunLauncherLive = Layer.effect(
  RunLauncher,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const notifications = yield* Notifications

    const attempt = (task: TaskRow, deliveryOwner: string | undefined, actor: Parameters<typeof admitIn>[1]['actor']) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const waiting = yield* waitingIn(tx, task)

          if (waiting !== undefined) return { rejection: waiting }

          const [unsettled] = yield* tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(eq(runs.taskId, task.id), notInArray(runs.status, ['completed', 'failed', 'canceled', 'expired']))
            )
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

          const run = yield* admitIn(tx, {
            workspaceId: task.workspaceId,
            ...(teamId === undefined ? undefined : { teamId }),
            loop,
            input: wantsTask ? { taskId: task.id, ...launch.input } : launch.input,
            taskId: task.id,
            actor,
            requestedByUserId: deliveryOwner
          })

          return { runId: run.id }
        })
      )

    return {
      launch: ({ taskId, actor, trigger }) =>
        db
          .transaction(tx =>
            Effect.gen(function* () {
              const [task] = yield* tx
                .select({
                  id: tasks.id,
                  key: tasks.taskKey,
                  teamId: tasks.teamId,
                  workspaceId: tasks.workspaceId,
                  assigneeId: tasks.assigneeId,
                  creatorActorType: tasks.creatorActorType,
                  creatorActorId: tasks.creatorActorId,
                  pickupMoverId: tasks.pickupMoverId,
                  defaultLoop: taskTypes.defaultLoop
                })
                .from(tasks)
                .innerJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
                .where(eq(tasks.id, taskId))
                .limit(1)

              if (task === undefined) return { missing: [] }

              const creator = { type: task.creatorActorType, id: task.creatorActorId }

              const mover =
                trigger !== 'picked_up'
                  ? optionalUser(task.pickupMoverId)
                  : (personOf(actor) ?? (yield* runOwnerIn(tx, actor.id)))

              if (trigger === 'picked_up')
                yield* tx
                  .update(tasks)
                  .set({ pickupMoverId: mover ?? null, updatedAt: sql`${tasks.updatedAt}` })
                  .where(eq(tasks.id, task.id))

              const owner = pickupOwner({
                mover,
                assigneeId: optionalUser(task.assigneeId),
                creator: personOf(creator) ?? (yield* runOwnerIn(tx, creator.id))
              })

              const outcome = yield* attempt(
                task,
                owner,
                actor.type === 'human'
                  ? { actorType: 'human', actorId: actor.id }
                  : { actorType: 'agent', actorId: actor.id }
              ).pipe(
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

              if (trigger !== 'retried' || 'runId' in outcome)
                yield* record(tx, task, trigger, task.defaultLoop ?? NoLoop, outcome)

              if ('runId' in outcome || outcome.launched === undefined) return { missing: [] }

              return owner === undefined ? outcome.launched : { ...outcome.launched, owner }
            })
          )
          .pipe(Effect.provideService(Notifications, notifications), Effect.orDie)
    }
  })
)
