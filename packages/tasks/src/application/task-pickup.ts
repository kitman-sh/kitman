import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { isPickupState, type Task, type TaskEvent, type TaskId, type Team, type UserId } from '../domain'
import type { Actor } from '../domain'
import { Notifications } from './inbox'
import {
  type PickupTrigger,
  RunLauncher,
  TaskRelationRepository,
  TaskRepository,
  TeamDirectory,
  TeamRepository
} from './ports'

const startBlocked = (
  task: Task,
  deliveryOwner: UserId,
  blocked: { readonly missing: readonly string[]; readonly choices?: readonly string[]; readonly reason?: string }
) =>
  ({
    kind: 'start_blocked',
    deliveryOwner,
    workspaceId: task.workspaceId,
    subject: { kind: 'task', id: task.id },
    cause: `revision:${task.revision}`,
    payload: {
      taskKey: task.key,
      taskTitle: task.title,
      missing: [...blocked.missing],
      ...(blocked.reason === undefined ? undefined : { cause: blocked.reason }),
      ...(blocked.choices === undefined ? undefined : { choices: [...blocked.choices] })
    }
  }) as const

const launchFor = Effect.gen(function* () {
  const launcher = yield* RunLauncher
  const notifications = yield* Notifications
  const directory = yield* TeamDirectory

  return (task: Task, actor: Actor, trigger: PickupTrigger) =>
    Effect.gen(function* () {
      const blocked = yield* launcher.launch({ taskId: task.id, actor, trigger })

      if (blocked.missing.length === 0) return

      if (blocked.owner !== undefined) return yield* notifications.notify(startBlocked(task, blocked.owner, blocked))

      const members = yield* directory.membersOf(task.workspaceId, task.teamId)

      yield* Effect.forEach(members.length > 0 ? members : yield* directory.adminsOf(task.workspaceId), person =>
        notifications.notify(startBlocked(task, person, blocked))
      )
    })
})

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
