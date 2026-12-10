import { Notifications, TaskProgress } from '@kitman/tasks/application'
import * as Effect from 'effect/Effect'

/** A Notifications port that tells nobody, for services tested without Postgres. */
export const silentNotifications = Notifications.of({
  notify: () => Effect.void,
  resolve: () => Effect.void,
  taskEvents: () => Effect.void,
  aboutTask: () => Effect.void,
  commented: () => Effect.void
})

/** A TaskProgress port that moves no Task, for services tested without Postgres. */
export const stillTasks = TaskProgress.of({
  applyMilestone: () => Effect.succeed(false),
  reopen: () => Effect.undefined,
  complete: () => Effect.succeed(false)
})
