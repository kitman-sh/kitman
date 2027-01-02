import { createId } from '@kitman/core'
import { PgClient } from '@effect/sql-pg'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as SqlError from 'effect/sql/SqlError'
import {
  Ids,
  InboxCommandsLive,
  InboxQueriesLive,
  VisionCommandsLive,
  VisionQueriesLive,
  VisionMeasuresLive,
  MissionCommandsLive,
  MissionGateLive,
  MissionQueriesLive,
  LabelCommandsLive,
  LabelQueriesLive,
  NotificationsLive,
  PickupRetryLive,
  SavedViewCommandsLive,
  SavedViewQueriesLive,
  TaskCommandsLive,
  TaskKeysLive,
  TaskProgressLive,
  TaskQueriesLive,
  TaskTemplateCommandsLive,
  TaskTemplateQueriesLive,
  TaskTypeCommandsLive,
  TaskTypeQueriesLive,
  TeamCommandsLive,
  TeamQueriesLive,
  TriageRulesLive,
  WorkTransaction
} from '../application'
import { AuditLogLive } from './audit-log'
import { TasksDbLive } from './db'
import { VisionRepositoryLive } from './vision-repository'
import { MeasureRepositoryLive } from './measure-repository'
import { MissionRepositoryLive } from './mission-repository'
import { MissionCompletionLive } from './mission-completion'
import { MissionStatusesLive } from './mission-statuses'
import { CatalogMeasuresLive } from './catalog-measures'
import { LabelRepositoryLive } from './label-repository'
import { NotificationRepositoryLive } from './notification-repository'
import { SavedViewRepositoryLive } from './saved-view-repository'
import { TaskDeliveryRepositoryLive } from './task-delivery-repository'
import { TaskRelationRepositoryLive } from './task-relation-repository'
import { TaskEventSinkLive, TaskKeyRegistryLive, TaskRepositoryLive } from './task-repository'
import { TaskStatusesLive } from './task-statuses'
import { TaskTemplateRepositoryLive } from './task-template-repository'
import { TaskTypeRepositoryLive } from './task-type-repository'
import { TeamDirectoryLive } from './team-directory'
import { TeamRepositoryLive } from './team-repository'
import { TriageRuleRepositoryLive } from './triage-rule-repository'

export { TasksDb, TasksDbLive } from './db'

export { SettingsPublisher, announceMissionDelivery, announceSettings, announceTaskDelivery } from './task-live'

export { taskFromRow } from './task-repository'

export { TaskRuns, type TaskRunFacts } from './task-statuses'

export { makeMissionCompletion } from './mission-completion'

export { makeCatalogMeasures } from './catalog-measures'

export { valueSeen } from './catalog-audience'

export { medianLeadTimeOf } from './task-moves'

export { makeTaskDeliveryRepository } from './task-delivery-repository'

/** Reads of people's Inboxes over the TasksDb in context. */
export const InboxQueriesPgLive = InboxQueriesLive.pipe(Layer.provide(NotificationRepositoryLive))

const WorkTransactionLive = Layer.effect(
  WorkTransaction,
  Effect.map(PgClient.PgClient, sql =>
    WorkTransaction.of({
      run: effect => sql.withTransaction(effect).pipe(Effect.catchIf(SqlError.isSqlError, Effect.die))
    })
  )
)

const IdsLive = Layer.succeed(Ids)({ next: Effect.sync(createId) })

const Records = Layer.mergeAll(
  TeamRepositoryLive,
  TeamDirectoryLive,
  TaskRepositoryLive,
  TaskKeyRegistryLive,
  TaskRelationRepositoryLive,
  TaskDeliveryRepositoryLive,
  LabelRepositoryLive,
  TaskTypeRepositoryLive,
  TaskTemplateRepositoryLive,
  MissionRepositoryLive,
  VisionRepositoryLive,
  MeasureRepositoryLive,
  NotificationRepositoryLive,
  SavedViewRepositoryLive,
  TriageRuleRepositoryLive,
  AuditLogLive
).pipe(Layer.provide(TasksDbLive))

/** Notifications over Postgres; their writes join the transaction of the change that causes them. */
export const NotificationsPgLive = NotificationsLive.pipe(Layer.provide(Records))

const Adapters = Layer.mergeAll(
  Records,
  TaskEventSinkLive.pipe(
    Layer.provide(AuditLogLive),
    Layer.provide(CatalogMeasuresLive.pipe(Layer.provide(TasksDbLive))),
    Layer.provide(TasksDbLive)
  ),
  CatalogMeasuresLive.pipe(Layer.provide(TasksDbLive)),
  MissionCompletionLive.pipe(Layer.provide(TasksDbLive)),
  MissionStatusesLive.pipe(Layer.provide(TasksDbLive)),
  // Not among `Records`, which are also built for the layers that provide `TaskRuns`, and so before it.
  TaskStatusesLive
).pipe(Layer.provideMerge(NotificationsPgLive))

const Services = Layer.mergeAll(
  TeamCommandsLive,
  TeamQueriesLive,
  TaskCommandsLive,
  TaskQueriesLive,
  InboxQueriesLive,
  InboxCommandsLive,
  LabelQueriesLive,
  LabelCommandsLive,
  TaskTypeQueriesLive,
  TaskTypeCommandsLive,
  TaskTemplateQueriesLive,
  TaskTemplateCommandsLive,
  MissionQueriesLive,
  MissionCommandsLive,
  VisionQueriesLive,
  VisionCommandsLive,
  VisionMeasuresLive,
  SavedViewCommandsLive,
  TriageRulesLive,
  PickupRetryLive
).pipe(Layer.provideMerge(TaskKeysLive), Layer.provideMerge(Layer.mergeAll(Adapters, WorkTransactionLive, IdsLive)))

/** Task management's application services over Postgres; it needs the application's PgClient. */
export const TasksLive = Layer.mergeAll(TaskProgressLive, SavedViewQueriesLive, MissionGateLive).pipe(
  Layer.provideMerge(Services)
)
