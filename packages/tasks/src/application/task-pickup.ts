import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import {
  isPickupState,
  type Task,
  type TaskCannotStart,
  type TaskEvent,
  type TaskId,
  type Team,
  type UserId
} from '../domain'
import type { Actor } from '../domain'
import { currentDate } from './clock'
import { NotificationRepository, Notifications } from './inbox'
import {
  type PickupTrigger,
  RunLauncher,
  TaskRelationRepository,
  TaskRepository,
  TeamDirectory,
  TeamRepository,
  WorkTransaction
} from './ports'

type Blocked = { readonly missing: readonly string[]; readonly choices?: readonly string[]; readonly reason?: string }

type BlockedTask = Pick<Task, 'id' | 'key' | 'title' | 'workspaceId' | 'teamId'>

const startBlocked = (task: BlockedTask, deliveryOwner: UserId, blocked: Blocked, cause: string) =>
  ({
    kind: 'start_blocked',
    deliveryOwner,
    workspaceId: task.workspaceId,
    subject: { kind: 'task', id: task.id },
    cause,
    payload: {
      taskKey: task.key,
      taskTitle: task.title,
      missing: [...blocked.missing],
      ...(blocked.reason === undefined ? undefined : { cause: blocked.reason }),
      ...(blocked.choices === undefined ? undefined : { choices: [...blocked.choices] })
    }
  }) as const

/** Tells the Run's owner, else the Team, else the Workspace's admins, why the Task's start was refused. */
export const tellBlocked = Effect.gen(function* () {
  const notifications = yield* Notifications
  const directory = yield* TeamDirectory

  return (task: BlockedTask, blocked: Blocked & { readonly owner?: UserId }, cause: string) =>
    Effect.gen(function* () {
      if (blocked.owner !== undefined)
        return yield* notifications.notify(startBlocked(task, blocked.owner, blocked, cause))

      const members = yield* directory.membersOf(task.workspaceId, task.teamId)

      yield* Effect.forEach(members.length > 0 ? members : yield* directory.adminsOf(task.workspaceId), person =>
        notifications.notify(startBlocked(task, person, blocked, cause))
      )
    })
})

const launchFor = Effect.gen(function* () {
  const launcher = yield* RunLauncher
  const tell = yield* tellBlocked

  return (task: Task, actor: Actor, trigger: PickupTrigger) =>
    Effect.gen(function* () {
      const blocked = yield* launcher.launch({ taskId: task.id, actor, trigger })

      if (blocked.missing.length > 0) yield* tell(task, blocked, `revision:${task.revision}`)
    })
})

const sameRefusal = (shown: TaskCannotStart | undefined, blocked: Blocked) =>
  shown !== undefined &&
  shown.reason === blocked.reason &&
  shown.missing.length === blocked.missing.length &&
  shown.missing.every((need, index) => need === blocked.missing[index])

/**
 * Re-runs pickup for the Tasks `blocker` was holding. The locks and the reads after them are what let the last of two
 * blockers finishing together release a Task: the second to lock sees the first's commit.
 */
export const taskRelease = Effect.gen(function* () {
  const launch = yield* launchFor
  const tasks = yield* TaskRepository
  const relations = yield* TaskRelationRepository
  const teams = yield* TeamRepository

  return (blocker: TaskId, dependants: readonly TaskId[]) =>
    Effect.gen(function* () {
      const held = yield* tasks.lockAll(dependants)
      const waiting = yield* relations.blocked(held.map(task => task.id))
      const actor: Actor = { type: 'system', id: `task_release:${blocker}` }

      for (const task of held) {
        const team = Option.getOrUndefined(yield* teams.findAsKitman(task.teamId))

        if (team === undefined || !isPickupState(team, task.stateId) || waiting.has(task.id)) continue

        yield* launch(task, actor, 'unblocked')
      }
    })
})

/** Picks up Tasks made with `launching` that sit in a pickup state, as their creation would have. */
export const madePickup = Effect.gen(function* () {
  const launch = yield* launchFor
  const tasks = yield* TaskRepository
  const teams = yield* TeamRepository

  return (taskIds: readonly TaskId[], actor: Actor) =>
    Effect.gen(function* () {
      for (const task of yield* tasks.lockAll(taskIds)) {
        const team = Option.getOrUndefined(yield* teams.findAsKitman(task.teamId))

        if (team !== undefined && isPickupState(team, task.stateId)) yield* launch(task, actor, 'picked_up')
      }
    })
})

/**
 * Tries again the starts pickup was refused, which an unresolved Start Notification marks, for Tasks still in a pickup
 * state with no open blocker; a start a deploy, a repository or a Secret now allows is admitted, and the rest wait. A
 * start refused for a new reason replaces the notice, so the Task shows why it cannot start now.
 */
export class PickupRetry extends Context.Service<PickupRetry, { readonly retry: Effect.Effect<void> }>()(
  '@kitman/tasks/PickupRetry'
) {}

export const PickupRetryLive = Layer.effect(
  PickupRetry,
  Effect.gen(function* () {
    const launcher = yield* RunLauncher
    const tell = yield* tellBlocked
    const notices = yield* Notifications
    const notifications = yield* NotificationRepository
    const tasks = yield* TaskRepository
    const relations = yield* TaskRelationRepository
    const teams = yield* TeamRepository
    const transaction = yield* WorkTransaction
    const actor: Actor = { type: 'system', id: 'pickup_retry' }

    const retryOne = (taskId: TaskId) =>
      transaction.run(
        Effect.gen(function* () {
          const [task] = yield* tasks.lockAll([taskId])

          if (task === undefined) return

          const team = Option.getOrUndefined(yield* teams.findAsKitman(task.teamId))

          const waiting = yield* relations.blocked([task.id])

          if (team === undefined || !isPickupState(team, task.stateId) || waiting.has(task.id)) return

          const blocked = yield* launcher.launch({ taskId: task.id, actor, trigger: 'retried' })

          if (blocked.missing.length === 0) return

          if (sameRefusal((yield* notifications.cannotStart([task.id])).get(task.id), blocked)) return

          yield* notices.resolve({ subject: { kind: 'task', id: task.id }, kinds: ['start_blocked'] })
          yield* tell(task, blocked, `retried:${(yield* currentDate).toISOString()}`)
        })
      )

    return {
      retry: Effect.flatMap(notifications.refusedStarts, refused =>
        Effect.forEach(
          refused,
          taskId =>
            retryOne(taskId).pipe(
              Effect.catchDefect(defect => Effect.logWarning('pickup_retry_failed', taskId, defect))
            ),
          { discard: true }
        )
      )
    }
  })
)

const stateCategory = (team: Team, stateId: Task['stateId']) =>
  team.states.find(state => state.id === stateId)?.category

const finishesBlocker = (from: Team, to: Team, event: TaskEvent) =>
  (event._tag === 'TaskStateChanged' || event._tag === 'TaskMovedTeam') &&
  stateCategory(to, event.toStateId) === 'completed' &&
  stateCategory(from, event.fromStateId) !== 'completed'

/**
 * Locks the Tasks `events` will release, and must run before they are published: moving one of those Tasks takes its
 * row and then Event admission's Workspace lock, so taking them the other way round deadlocks.
 */
export const lockReleased = Effect.gen(function* () {
  const tasks = yield* TaskRepository
  const relations = yield* TaskRelationRepository

  return (from: Team, to: Team, events: readonly TaskEvent[]) =>
    Effect.forEach(
      events.filter(event => finishesBlocker(from, to, event)),
      event => Effect.flatMap(relations.dependantsOf(event.task.id), tasks.lockAll),
      { discard: true }
    )
})

/** Starts agents on Tasks created in or entering a pickup state; every route that makes or moves a Task goes through it. */
export const taskPickup = Effect.gen(function* () {
  const launch = yield* launchFor
  const notifications = yield* Notifications
  const relations = yield* TaskRelationRepository
  const release = yield* taskRelease

  return (from: Team, to: Team, events: readonly TaskEvent[]) =>
    Effect.forEach(events, event =>
      Effect.gen(function* () {
        if (event._tag === 'TaskCreated') {
          if (isPickupState(to, event.task.stateId)) yield* launch(event.task, event.actor, 'picked_up')

          return
        }

        if (event._tag !== 'TaskStateChanged' && event._tag !== 'TaskMovedTeam') return
        const { task } = event
        const subject = { kind: 'task', id: task.id } as const
        const left = isPickupState(from, event.fromStateId)
        const entered = isPickupState(to, event.toStateId)

        if (finishesBlocker(from, to, event)) yield* release(task.id, yield* relations.dependantsOf(task.id))

        if (left && !entered) return yield* notifications.resolve({ subject, kinds: ['start_blocked'] })

        if (left || !entered) return

        yield* launch(task, event.actor, 'picked_up')
      })
    )
})
