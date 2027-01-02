import * as BunServices from '@effect/platform-bun/BunServices'
import { docsIndex } from '@kitman/mcp/docs'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import {
  EmbedderIndexLive,
  EmbeddingSourceRegistryLive,
  EventServiceLive,
  FeedbackForwarderFromConfig,
  HeldEventsLive,
  KitmanDbLive,
  makeLocalObjectStorage,
  makeS3ObjectStorage,
  ObjectStorage,
  KitStoreLive,
  ProgramEventsLive,
  ProgramRunStoreLive,
  PushDispatcherFromConfig,
  RunLauncherLive,
  ScheduleDispatcherLive,
  ScheduleHostLive,
  StorageDisposerLive,
  decisionEmbeddingSource,
  feedbackDestinationConfig,
  makeDocEmbeddingSource,
  makeKitmanFeedbackEmbeddingSource,
  memoryEmbeddingSource,
  reviewFindingEmbeddingSource,
  runOutputEmbeddingSource,
  runningKitmanVersionConfig,
  taskEmbeddingSource,
  TaskEventAdmissionLive,
  MissionEventsLive,
  TaskRunsLive,
  VisionEventAdmissionLive,
  MeasureSchedulesLive,
  unconfiguredObjectStorage
} from '@kitman/application'

export const PgClientLive = Layer.unwrap(
  Effect.gen(function* () {
    const url = yield* Config.Redacted('POSTGRES_URL')

    return kitmanPgClientLayer({ url, applicationName: 'kitman-worker', maxConnections: 10 })
  })
)

const WorkerKitmanDbLive = KitmanDbLive.pipe(Layer.provide(PgClientLive))

const WorkerOrchestrationPortsLive = Layer.mergeAll(
  TaskEventAdmissionLive,
  VisionEventAdmissionLive,
  MeasureSchedulesLive,
  RunLauncherLive,
  MissionEventsLive,
  TaskRunsLive
).pipe(Layer.provide(Layer.merge(WorkerKitmanDbLive, NotificationsPgLive.pipe(Layer.provide(PgClientLive)))))

const WorkerDatabaseLive = Layer.merge(
  WorkerKitmanDbLive,
  TasksLive.pipe(Layer.provide(WorkerOrchestrationPortsLive), Layer.provide(PgClientLive))
)

const WorkerEventServiceLive = EventServiceLive.pipe(
  Layer.provide(Layer.merge(WorkerDatabaseLive, ProgramEventsLive.pipe(Layer.provide(WorkerDatabaseLive))))
)

const WorkerScheduleDispatcherLive = ScheduleDispatcherLive.pipe(Layer.provide(WorkerDatabaseLive))

const WorkerScheduleHostLive = ScheduleHostLive.pipe(
  Layer.provide(Layer.mergeAll(WorkerDatabaseLive, WorkerScheduleDispatcherLive, WorkerEventServiceLive))
)

const WorkerProgramRunStoreLive = ProgramRunStoreLive.pipe(Layer.provide(WorkerDatabaseLive))

const optional = (name: string) =>
  Config.String(name).pipe(
    Config.map(value => value.trim()),
    Config.option,
    Config.map(Option.filter(value => value.length > 0))
  )

/** The API's object storage, for deleting what is marked for disposal; without it, every delete fails and is retried. */
export const WorkerObjectStorageLive = Layer.effect(
  ObjectStorage,
  Effect.gen(function* () {
    const endpoint = yield* optional('KITMAN_ASSET_S3_ENDPOINT')
    const internalEndpoint = yield* optional('KITMAN_ASSET_S3_INTERNAL_ENDPOINT')
    const bucket = yield* optional('KITMAN_ASSET_S3_BUCKET')
    const accessKeyId = yield* Config.Redacted('KITMAN_ASSET_S3_ACCESS_KEY_ID').pipe(Config.option)
    const secretAccessKey = yield* Config.Redacted('KITMAN_ASSET_S3_SECRET_ACCESS_KEY').pipe(Config.option)
    const localDir = yield* optional('KITMAN_ASSET_LOCAL_DIR')

    if (
      Option.isSome(endpoint) &&
      Option.isSome(bucket) &&
      Option.isSome(accessKeyId) &&
      Option.isSome(secretAccessKey)
    )
      return makeS3ObjectStorage({
        bucket: bucket.value,
        accessKeyId: Redacted.value(accessKeyId.value).trim(),
        secretAccessKey: Redacted.value(secretAccessKey.value).trim(),
        publicEndpoint: endpoint.value,
        ...Option.match(internalEndpoint, { onNone: () => undefined, onSome: value => ({ internalEndpoint: value }) }),
        http: yield* HttpClient.HttpClient
      })

    if (Option.isSome(localDir))
      return makeLocalObjectStorage(yield* FileSystem.FileSystem, yield* Path.Path, {
        baseUrl: 'http://localhost',
        rootDir: localDir.value,
        maxBytes: 0
      })

    return unconfiguredObjectStorage
  })
).pipe(Layer.provide([FetchHttpClient.layer, BunServices.layer]))

const WorkerEmbeddingSourceRegistryLive = Layer.unwrap(
  Effect.map(Effect.all([feedbackDestinationConfig, runningKitmanVersionConfig]), ([destination, kitmanVersion]) =>
    EmbeddingSourceRegistryLive([
      taskEmbeddingSource,
      memoryEmbeddingSource,
      decisionEmbeddingSource,
      runOutputEmbeddingSource,
      reviewFindingEmbeddingSource,
      makeKitmanFeedbackEmbeddingSource({ destination: Option.getOrUndefined(destination) }),
      makeDocEmbeddingSource({ guides: docsIndex, kitmanVersion })
    ])
  )
)

/**
 * The worker fires Schedules and durable clocks, retries refused pickups, prunes Kit bundles, disposes of objects, sends
 * push notifications and forwards Kitman Feedback to the public intake; Runs execute only on Runners.
 */
export const WorkerServicesLive = Layer.mergeAll(
  EmbedderIndexLive.pipe(Layer.provide(PgClientLive)),
  WorkerEmbeddingSourceRegistryLive,
  StorageDisposerLive.pipe(Layer.provide(Layer.merge(WorkerDatabaseLive, WorkerObjectStorageLive))),
  WorkerDatabaseLive,
  KitStoreLive.pipe(Layer.provide(WorkerDatabaseLive)),
  WorkerProgramRunStoreLive,
  WorkerEventServiceLive,
  WorkerScheduleDispatcherLive,
  WorkerScheduleHostLive,
  HeldEventsLive.pipe(Layer.provide(WorkerDatabaseLive)),
  PushDispatcherFromConfig.pipe(Layer.provide([WorkerDatabaseLive, FetchHttpClient.layer])),
  FeedbackForwarderFromConfig.pipe(
    Layer.provide([WorkerDatabaseLive, FetchHttpClient.layer, NotificationsPgLive.pipe(Layer.provide(PgClientLive))])
  ),
  NotificationsPgLive.pipe(Layer.provide(PgClientLive))
)
