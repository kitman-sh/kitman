import * as BunServices from '@effect/platform-bun/BunServices'
import { toDate } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as Cause from 'effect/Cause'
import * as RuntimeType from '@kitman/core/runtime-type'
import { LiveEventTypes, type LiveEvent, type TaskAsset } from '@kitman/core'
import { teams, taskAssets, tasks, taskThreadEntries, workSessions } from '@kitman/db'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as FileSystem from 'effect/FileSystem'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import { AppConfigLive } from '../infra/config'
import { Db } from '../infra/db'
import {
  makeS3ObjectStorage,
  StorageQuotaExceeded,
  WorkspaceStorage,
  type StorageDisposal,
  type WorkspaceStorageValue
} from '@kitman/application'
import { fakeS3Credentials, makeFakeS3 } from '@kitman/application/fake-s3'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import {
  AssetStorageService,
  AssetStorageServiceLive,
  makeAssetStorageService,
  ObjectStorageLive,
  type AssetStorageServiceValue
} from './asset-storage.service'
import { LiveEventService, type LiveEventServiceValue } from './live-event.service'
import { TaskAssetService, TaskAssetServiceLive } from './task-asset.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { objectProperty, queryChunks, stringChunk, paramValue } from '../test/fake-sql'
import { taskRowFixture } from '../test/task-fixtures'

type FakeTransactionalDb = {
  readonly transaction: <A>(run: <TxType>(tx: TxType) => Effect.Effect<A, Error>) => Effect.Effect<A, Error>
}

const delegatedActor: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  toolName: 'OpenCode'
}

type TeamRow = { readonly id: string; readonly workspaceId: string; readonly name: string }

const teamRow = (overrides: Partial<TeamRow> = {}): TeamRow => ({
  id: 'team-1',
  workspaceId: 'ws_1',
  name: 'Team One',
  ...overrides
})

const taskRow = (overrides: Partial<typeof tasks.$inferSelect> = {}): typeof tasks.$inferSelect =>
  taskRowFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    title: 'Share assets',
    description: null,
    acceptanceCriteriaJson: [],
    createdAt: toDate(0),
    updatedAt: toDate(0),
    ...overrides
  })

const sessionRow = (overrides: Partial<typeof workSessions.$inferSelect> = {}): typeof workSessions.$inferSelect => ({
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  actorName: null,
  delegatedByUserId: 'user-1',
  agentName: null,
  agentIdentityId: null,
  runtimeMetadataJson: {},
  modelMetadataJson: {},
  status: 'active',
  summary: null,
  startedAt: toDate(0),
  endedAt: null,
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

const assetRow = (overrides: Partial<typeof taskAssets.$inferSelect> = {}): typeof taskAssets.$inferSelect => ({
  id: 'asset-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  sessionId: null,
  storageProvider: 's3',
  bucket: 'kitman-assets',
  objectKey: 'workspaces/ws_1/teams/team-1/tasks/task-1/assets/asset-1/report.txt',
  filename: 'report.txt',
  contentType: 'text/plain',
  byteSize: 11,
  checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
  description: null,
  status: 'pending',
  createdByActorType: 'delegated_agent',
  createdByActorId: 'agent-1',
  delegatedByUserId: 'user-1',
  uploadExpiresAt: toDate(0),
  deletedAt: null,
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

type FakeRow = TeamRow | typeof tasks.$inferSelect | typeof workSessions.$inferSelect | typeof taskAssets.$inferSelect

type FakeEqCheck = { readonly column: unknown; readonly value: unknown }

type FakePredicateChecks = { readonly eq: FakeEqCheck[]; readonly ne: FakeEqCheck[] }

function collectPredicateChecks<ConditionType>(
  condition: ConditionType,
  checks: FakePredicateChecks = { eq: [], ne: [] }
): FakePredicateChecks {
  const chunks = queryChunks(condition)

  if (!chunks) return checks

  for (let index = 0; index < chunks.length - 2; index += 1) {
    const operator = stringChunk(chunks[index + 1])

    if (operator === ' = ') checks.eq.push({ column: chunks[index], value: paramValue(chunks[index + 2]) })

    if (operator === ' <> ' || operator === ' != ')
      checks.ne.push({ column: chunks[index], value: paramValue(chunks[index + 2]) })
  }

  for (const chunk of chunks) collectPredicateChecks(chunk, checks)

  return checks
}

function propertyEquals<ValueType>(row: FakeRow, key: string, value: ValueType) {
  return objectProperty(row, key) === value
}

function matchesEqCheck(row: FakeRow, check: FakeEqCheck) {
  if (check.column === teams.id) return propertyEquals(row, 'id', check.value)

  if (check.column === tasks.id) return propertyEquals(row, 'id', check.value)

  if (check.column === workSessions.id) return propertyEquals(row, 'id', check.value)

  if (check.column === taskAssets.id) return propertyEquals(row, 'id', check.value)

  if (check.column === taskAssets.taskId) return propertyEquals(row, 'taskId', check.value)

  if (check.column === taskAssets.status) return propertyEquals(row, 'status', check.value)

  throw new Error('Unsupported fake DB predicate')
}

function matchesWhere<ConditionType>(row: FakeRow, condition: ConditionType) {
  if (condition === undefined) return true
  const checks = collectPredicateChecks(condition)

  if (checks.eq.length === 0 && checks.ne.length === 0) return true

  return checks.eq.every(check => matchesEqCheck(row, check)) && checks.ne.every(check => !matchesEqCheck(row, check))
}

function queryRows<ConditionType>(rows: readonly FakeRow[], condition: ConditionType) {
  const selectedRows = () => rows.filter(row => matchesWhere(row, condition))
  const effect = Effect.succeed(selectedRows())

  return Object.assign(effect, {
    limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit)),
    for: () => Effect.succeed(selectedRows()),
    orderBy: () => ({
      limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit))
    })
  })
}

function hasTransaction<ValueType>(value: ValueType): value is ValueType & FakeTransactionalDb {
  if (!RuntimeType.isObject(value) || value === null) return false

  return RuntimeType.isFunction(Object.getOwnPropertyDescriptor(value, 'transaction')?.value)
}

function createLiveEventService<DbType>(db: DbType, events: LiveEvent[]): LiveEventServiceValue {
  const append = (event: LiveEvent) =>
    Effect.sync(() => {
      const liveEvent = event
      events.push(liveEvent)

      return liveEvent
    })

  const appendMany = (batch: readonly LiveEvent[]) => Effect.forEach(batch, append, { concurrency: 1 })

  // SAFETY: test double; only the members this test exercises are provided.
  return {
    append,
    replay: () => Effect.fail(new TestFailure({ message: 'not used' })),
    withTransaction: operation =>
      hasTransaction(db)
        ? // SAFETY: test double; only the members this test exercises are provided.
          db.transaction(tx => operation({ db: tx as never, append, appendMany }))
        : operation({ db: db as never, append, appendMany })
  }
}

function createDb(input: {
  readonly teams?: readonly TeamRow[]
  readonly tasks?: readonly (typeof tasks.$inferSelect)[]
  readonly sessions?: readonly (typeof workSessions.$inferSelect)[]
  readonly assets?: (typeof taskAssets.$inferSelect)[]
  readonly insertedAssets?: (typeof taskAssets.$inferInsert)[]
  readonly insertedThreadEntries?: (typeof taskThreadEntries.$inferInsert)[]
}) {
  const assets = input.assets ?? []

  const rowsFor = <TableType>(table: TableType) => {
    if (table === teams) return [...(input.teams ?? [])]

    if (table === tasks) return [...(input.tasks ?? [])]

    if (table === workSessions) return [...(input.sessions ?? [])]

    if (table === taskAssets) return [...assets]

    return []
  }

  const db = {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: <ConditionType>(condition: ConditionType) => queryRows(rowsFor(table), condition)
      })
    }),
    insert: <TableType>(table: TableType) => ({
      values: (values: typeof taskAssets.$inferInsert | typeof taskThreadEntries.$inferInsert) => ({
        returning: () => {
          if (table === taskAssets) {
            if (!('objectKey' in values)) throw new Error('Expected Task asset insert values')
            input.insertedAssets?.push(values)

            const row = assetRow({
              id: values.id,
              workspaceId: values.workspaceId,
              taskId: values.taskId,
              sessionId: values.sessionId ?? null,
              storageProvider: values.storageProvider ?? 's3',
              bucket: values.bucket,
              objectKey: values.objectKey,
              filename: values.filename,
              contentType: values.contentType,
              byteSize: values.byteSize,
              checksumSha256: values.checksumSha256,
              description: values.description ?? null,
              status: values.status ?? 'pending',
              createdByActorType: values.createdByActorType,
              createdByActorId: values.createdByActorId,
              delegatedByUserId: values.delegatedByUserId ?? null,
              uploadExpiresAt: values.uploadExpiresAt ?? null,
              deletedAt: values.deletedAt ?? null,
              createdAt: values.createdAt ?? toDate(0),
              updatedAt: values.updatedAt ?? toDate(0)
            })

            assets.push(row)

            return Effect.succeed([row])
          }

          if (table === taskThreadEntries) {
            if (!('content' in values)) throw new Error('Expected Task thread entry insert values')
            input.insertedThreadEntries?.push(values)

            return Effect.succeed([{ id: values.id }])
          }

          throw new Error('Unexpected insert table')
        }
      })
    }),
    update: <TableType>(table: TableType) => ({
      set: (values: Partial<typeof taskAssets.$inferInsert>) => ({
        where: <ConditionType>(condition: ConditionType) => ({
          returning: () => {
            if (table !== taskAssets) throw new Error('Unexpected update table')
            const row = assets.find(candidate => matchesWhere(candidate, condition))

            if (!row) return Effect.succeed([])
            Object.assign(row, values)

            return Effect.succeed([row])
          }
        })
      })
    }),
    transaction: <A, E>(run: <TxType>(tx: TxType) => Effect.Effect<A, E>) => run(db)
  }

  return db
}

function createStorage(overrides: Partial<AssetStorageServiceValue> = {}): AssetStorageServiceValue {
  const storage: AssetStorageServiceValue = {
    bucket: 'kitman-assets',
    provider: 's3',
    maxBytes: 100,
    presignSeconds: 900,
    createUploadUrl: () =>
      Effect.succeed({
        method: 'PUT',
        url: 'https://upload.example/presigned',
        expiresAt: toDate(1000),
        headers: { 'content-type': 'text/plain' }
      }),
    createDownloadUrl: () =>
      Effect.succeed({ method: 'GET', url: 'https://download.example/presigned', expiresAt: toDate(1000) }),
    digest: () =>
      Effect.succeed({
        sha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
        byteSize: 11,
        head: new TextEncoder().encode('hello world')
      }),
    deleteObject: () => Effect.void,
    putLocalObject: () => Effect.fail(new TestFailure({ message: 'not used' })),
    getLocalObject: () => Effect.fail(new TestFailure({ message: 'not used' }))
  }

  return { ...storage, ...overrides }
}

type LedgerCall =
  | { readonly change: 'reserve' | 'convert' | 'release'; readonly workspaceId: string; readonly bytes: number }
  | { readonly change: 'dispose'; readonly entries: readonly StorageDisposal[] }

/** A ledger with `quotaBytes` of room, recording each change it is asked for. */
function createLedger(calls: LedgerCall[], quotaBytes = 1000): WorkspaceStorageValue {
  let held = 0

  return {
    quotaBytes,
    reserve: (_tx, { workspaceId, bytes }) =>
      held + bytes > quotaBytes
        ? Effect.fail(new StorageQuotaExceeded({ quotaBytes, usedBytes: held, requestedBytes: bytes }))
        : Effect.sync(() => {
            held += bytes
            calls.push({ change: 'reserve', workspaceId, bytes })
          }),
    convert: (_tx, { workspaceId, bytes }) =>
      Effect.sync(() => void calls.push({ change: 'convert', workspaceId, bytes })),
    release: (_tx, { workspaceId, bytes }) =>
      Effect.sync(() => void calls.push({ change: 'release', workspaceId, bytes })),
    markForDisposal: (_tx, entries) => Effect.sync(() => void calls.push({ change: 'dispose', entries }))
  }
}

function createService(input: {
  readonly db: unknown
  readonly storage?: AssetStorageServiceValue
  readonly ledger?: WorkspaceStorageValue
  readonly liveEvents?: LiveEvent[]
  readonly workspaceRole?: string
  readonly member?: boolean
}) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, input.db as never),
    Context.add(AssetStorageService, AssetStorageService.of(input.storage ?? createStorage())),
    Context.add(WorkspaceStorage, WorkspaceStorage.of(input.ledger ?? createLedger([]))),
    Context.add(LiveEventService, LiveEventService.of(createLiveEventService(input.db, input.liveEvents ?? []))),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () =>
          input.member === false
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.succeed(input.workspaceRole === undefined ? {} : { workspaceRole: input.workspaceRole })
      })
    )
  )

  return Effect.runPromise(TaskAssetService.pipe(Effect.provide(TaskAssetServiceLive), Effect.provide(context)))
}

function createLiveLocalStorage(rootDir: string) {
  return Effect.runPromise(
    AssetStorageService.pipe(
      Effect.provide(
        AssetStorageServiceLive.pipe(
          Layer.provide(ObjectStorageLive),
          Layer.provide(BunServices.layer),
          Layer.provide(AppConfigLive),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                POSTGRES_URL: 'postgres://kitman:kitman@localhost:5432/kitman',
                BETTER_AUTH_SECRET: 'x'.repeat(32),
                BETTER_AUTH_URL: 'http://localhost:3000',
                KITMAN_ASSET_LOCAL_DIR: rootDir
              })
            )
          )
        )
      )
    )
  )
}

describe('TaskAssetServiceLive', () => {
  it.effect('creates authorized pending asset uploads without exposing storage internals', () =>
    Effect.gen(function* () {
      const insertedAssets: (typeof taskAssets.$inferInsert)[] = []
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            sessions: [sessionRow()],
            insertedAssets
          }),
          liveEvents
        })
      )

      const result = yield* service.createUpload(delegatedActor, 'task-1', {
        filename: 'report.txt',
        contentType: 'text/plain',
        byteSize: 11,
        checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
        sessionId: 'session-1'
      })

      expect(result.asset).toMatchObject({
        id: insertedAssets[0]?.id,
        workspaceId: 'ws_1',
        taskId: 'task-1',
        filename: 'report.txt',
        contentType: 'text/plain',
        byteSize: 11,
        checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
        status: 'pending',
        createdByActorType: 'delegated_agent',
        createdByActorId: 'agent-1',
        delegatedByUserId: 'user-1'
      })
      expect(result.upload).toMatchObject({ method: 'PUT', url: 'https://upload.example/presigned' })
      expect(insertedAssets[0]?.uploadExpiresAt).toEqual(toDate(1000))
      expect(result.asset).not.toHaveProperty('bucket')
      expect(result.asset).not.toHaveProperty('objectKey')
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.TaskAssetCreated,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        taskid: 'task-1',
        sessionid: 'session-1',
        actorid: 'agent-1',
        actortype: 'delegated_agent',
        data: {
          kind: 'task_detail',
          operation: 'created',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1',
          detailKind: 'asset',
          detailId: result.asset.id,
          detailOperation: 'created'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('uploadUrl')
      expect(liveEvents[0]?.data).not.toHaveProperty('objectKey')
      expect(liveEvents[0]?.data).not.toHaveProperty('bucket')
    })
  )

  it.effect('completes uploads only after byte-size and checksum verification', () =>
    Effect.gen(function* () {
      const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []
      const ledgerCalls: LedgerCall[] = []
      const liveEvents: LiveEvent[] = []
      const assets = [assetRow({ sessionId: 'session-1' })]

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            assets,
            insertedThreadEntries
          }),
          ledger: createLedger(ledgerCalls),
          liveEvents
        })
      )

      const result = yield* service.complete(delegatedActor, 'asset-1')

      expect(result.asset.status).toBe('available')
      expect(ledgerCalls).toEqual([{ change: 'convert', workspaceId: 'ws_1', bytes: 11 }])
      expect(assets[0]?.status).toBe('available')
      expect(insertedThreadEntries[0]).toMatchObject({
        workspaceId: 'ws_1',
        taskId: 'task-1',
        sessionId: 'session-1',
        kind: 'file_reference',
        metadataJson: {
          assetId: 'asset-1',
          filename: 'report.txt',
          contentType: 'text/plain',
          byteSize: 11,
          checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
        }
      })
      expect(insertedThreadEntries[0]?.metadataJson).not.toHaveProperty('objectKey')
      expect(insertedThreadEntries[0]?.metadataJson).not.toHaveProperty('url')
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.TaskAssetAvailable,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        taskid: 'task-1',
        sessionid: 'session-1',
        data: {
          kind: 'task_detail',
          operation: 'available',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1',
          detailKind: 'asset',
          detailId: 'asset-1',
          detailOperation: 'available'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('objectKey')
      expect(liveEvents[0]?.data).not.toHaveProperty('downloadUrl')
    })
  )

  it.live('runs the local filesystem create-upload-complete-list-download flow with real storage validation', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-task-assets-' })

      yield* Effect.gen(function* () {
        const storage = yield* Effect.promise(() => createLiveLocalStorage(root))
        const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []
        const assets: (typeof taskAssets.$inferSelect)[] = []

        const service = yield* Effect.promise(() =>
          createService({
            db: createDb({
              teams: [teamRow()],
              tasks: [taskRow()],
              assets,
              insertedThreadEntries
            }),
            storage
          })
        )

        const upload = yield* service.createUpload(delegatedActor, 'task-1', {
          filename: 'report.txt',
          contentType: 'text/plain',
          byteSize: 11,
          checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
        })

        const uploadToken = upload.upload.url.split('/').at(-1) ?? ''

        yield* storage.putLocalObject({
          token: uploadToken,
          contentType: 'text/plain',
          body: new Blob(['hello world'], { type: 'text/plain' })
        })

        const completed = yield* service.complete(delegatedActor, upload.asset.id)
        const listed = yield* service.list(delegatedActor, 'task-1', { limit: 10 })
        const download = yield* service.getDownloadUrl(delegatedActor, upload.asset.id)
        const downloadToken = download.download.url.split('/').at(-1) ?? ''
        const localDownload = yield* storage.getLocalObject({ token: downloadToken })

        expect(upload.asset.status).toBe('pending')
        expect(assets[0]).toMatchObject({ storageProvider: 'local', bucket: 'local', status: 'available' })
        expect(completed.asset.status).toBe('available')
        expect(listed.items.map((asset: TaskAsset) => asset.id)).toEqual([upload.asset.id])
        expect(download.download.method).toBe('GET')
        yield* Effect.promise(() => expect(new Response(localDownload.body).text()).resolves.toBe('hello world'))
        expect(insertedThreadEntries[0]).toMatchObject({ kind: 'file_reference' })
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('rejects a completed upload whose bytes differ from the declared SHA-256 and queues its object', () =>
    Effect.gen(function* () {
      const fake = makeFakeS3('kitman-assets')
      const assets: (typeof taskAssets.$inferSelect)[] = []
      const ledgerCalls: LedgerCall[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], tasks: [taskRow()], assets }),
          ledger: createLedger(ledgerCalls),
          storage: makeAssetStorageService({
            objects: makeS3ObjectStorage({
              bucket: 'kitman-assets',
              ...fakeS3Credentials,
              publicEndpoint: fake.publicEndpoint,
              internalEndpoint: fake.internalEndpoint,
              http: fake.client
            }),
            maxBytes: 100,
            presignSeconds: 900
          })
        })
      )

      const { asset, upload } = yield* service.createUpload(delegatedActor, 'task-1', {
        filename: 'report.txt',
        contentType: 'text/plain',
        byteSize: 11,
        checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
      })

      const sent = yield* fake.client.execute(
        HttpClientRequest.bodyText(
          HttpClientRequest.put(upload.url, { headers: upload.headers ?? {} }),
          'hello there',
          'text/plain'
        )
      )

      expect(sent.status).toBe(200)
      const [objectKey] = [...fake.objects.keys()]
      fake.requests.length = 0

      expect(yield* Effect.flip(service.complete(delegatedActor, asset.id))).toMatchObject({
        status: 400,
        message: 'Uploaded asset checksum does not match declared checksumSha256'
      })
      expect(assets[0]?.status).toBe('deleted')
      expect(ledgerCalls).toEqual([
        { change: 'reserve', workspaceId: 'ws_1', bytes: 11 },
        { change: 'dispose', entries: [{ workspaceId: 'ws_1', objectKey, bytes: 0, purpose: 'task_asset' }] },
        { change: 'release', workspaceId: 'ws_1', bytes: 11 }
      ])
      expect(fake.requests.map(request => `${request.method} ${request.host} ${request.path}`)).toEqual([
        `GET ${fake.internalHost} /kitman-assets/${objectKey}`
      ])
    })
  )

  it.effect('hides unauthorized asset-id access without minting download URLs', () =>
    Effect.gen(function* () {
      let presignCount = 0

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            assets: [assetRow({ status: 'available' })]
          }),
          storage: createStorage({
            createDownloadUrl: () =>
              Effect.sync(() => {
                presignCount += 1

                return { method: 'GET', url: 'https://download.example/presigned', expiresAt: toDate(1000) }
              })
          }),
          member: false
        })
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.getDownloadUrl(delegatedActor, 'asset-1'))))
      ).toBeInstanceOf(NotFoundError)
      expect(presignCount).toBe(0)
    })
  )

  it.effect('deletes authorized assets terminally while preserving metadata, leaving the object to disposal', () =>
    Effect.gen(function* () {
      const deletedKeys: string[] = []
      const ledgerCalls: LedgerCall[] = []
      const liveEvents: LiveEvent[] = []
      const assets = [assetRow({ status: 'available' })]

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], tasks: [taskRow()], assets }),
          storage: createStorage({
            deleteObject: ({ objectKey }) =>
              Effect.sync(() => {
                deletedKeys.push(objectKey)
              })
          }),
          ledger: createLedger(ledgerCalls),
          liveEvents
        })
      )

      expect(yield* service.delete(delegatedActor, 'asset-1')).toEqual({ deleted: true })
      // Its bytes stay used until the disposal worker has deleted the object.
      expect(deletedKeys).toEqual([])
      expect(ledgerCalls).toEqual([
        {
          change: 'dispose',
          entries: [
            {
              workspaceId: 'ws_1',
              objectKey: 'workspaces/ws_1/teams/team-1/tasks/task-1/assets/asset-1/report.txt',
              bytes: 11,
              purpose: 'task_asset'
            }
          ]
        }
      ])
      expect(assets[0]).toMatchObject({ status: 'deleted' })
      expect(assets[0]?.deletedAt).toBeInstanceOf(Date)
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.TaskAssetDeleted,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        taskid: 'task-1',
        data: {
          kind: 'task_detail',
          operation: 'deleted',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1',
          detailKind: 'asset',
          detailId: 'asset-1',
          detailOperation: 'deleted'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('objectKey')
    })
  )

  it.effect('releases a pending upload it deletes and queues the object the upload may have left', () =>
    Effect.gen(function* () {
      const ledgerCalls: LedgerCall[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], tasks: [taskRow()], assets: [assetRow({ status: 'pending' })] }),
          ledger: createLedger(ledgerCalls)
        })
      )

      yield* service.delete(delegatedActor, 'asset-1')

      expect(ledgerCalls).toMatchObject([
        { change: 'dispose', entries: [{ bytes: 0, purpose: 'task_asset' }] },
        { change: 'release', workspaceId: 'ws_1', bytes: 11 }
      ])
    })
  )

  it.effect('queues and keeps counting an asset whose completion lands before its delete does', () =>
    Effect.gen(function* () {
      const ledgerCalls: LedgerCall[] = []
      const assets = [assetRow({ status: 'pending' })]
      const db = createDb({ teams: [teamRow()], tasks: [taskRow()], assets })
      const transaction = db.transaction

      db.transaction = run => {
        assets[0] = { ...assetRow(), status: 'available' }

        return transaction(run)
      }

      const service = yield* Effect.promise(() => createService({ db, ledger: createLedger(ledgerCalls) }))

      expect(yield* service.delete(delegatedActor, 'asset-1')).toEqual({ deleted: true })
      expect(ledgerCalls).toMatchObject([{ change: 'dispose', entries: [{ bytes: 11, purpose: 'task_asset' }] }])
      expect(assets[0]).toMatchObject({ status: 'deleted' })
    })
  )

  it.effect('refuses an upload over the quota without recording the asset', () =>
    Effect.gen(function* () {
      const insertedAssets: (typeof taskAssets.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], tasks: [taskRow()], insertedAssets }),
          ledger: createLedger([], 10)
        })
      )

      const refusal = yield* Effect.flip(
        service.createUpload(delegatedActor, 'task-1', {
          filename: 'report.txt',
          contentType: 'text/plain',
          byteSize: 11,
          checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
        })
      )

      expect(refusal).toEqual(new StorageQuotaExceeded({ quotaBytes: 10, usedBytes: 0, requestedBytes: 11 }))
      expect(insertedAssets).toEqual([])
    })
  )

  it.effect('lists only non-deleted authorized asset metadata before applying the limit', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            assets: [
              assetRow({ id: 'asset-1', status: 'deleted', deletedAt: toDate(1) }),
              assetRow({ id: 'asset-2', status: 'available' })
            ]
          })
        })
      )

      const result = yield* service.list(delegatedActor, 'task-1', { limit: 1 })

      expect(result.items.map((asset: TaskAsset) => asset.id)).toEqual(['asset-2'])
    })
  )
})
