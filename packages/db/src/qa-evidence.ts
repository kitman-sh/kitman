import { digestSha256 } from '@kitman/core/crypto'
import { toDate } from '@kitman/core/time'
import { makeLocalObjectStorage, makeS3ObjectStorage, useStorage } from '@kitman/application'
import { TasksDb } from '@kitman/tasks/infrastructure'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import * as HttpClient from 'effect/http/HttpClient'
import { fileURLToPath } from 'node:url'
import { id, platform, runId, taskId, workspaceId } from './qa-fixtures'
import { evidenceTask } from './qa-runs'
import { runFiles, taskEvidence } from './schema'

const filedBy = runId('file-tasks')

const images = [
  { name: 'search-phone.png', caption: 'Search results at 390px: titles run past the right edge' },
  { name: 'search-desktop.png', caption: 'Search results at 1440px: titles, states and priorities fit' }
].map(image => {
  const fileId = id('run-file/' + image.name)

  return { ...image, id: fileId, objectKey: `workspaces/${workspaceId}/runs/${filedBy}/files/${fileId}` }
})

const contentType = 'image/png'

const bytesOf = (name: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    fs.readFile(fileURLToPath(new URL('./qa-assets/' + name, import.meta.url)))
  )

/** The screenshots a File Tasks Run kept as evidence on the Task it filed. */
export const seedEvidence = (now: Date) =>
  Effect.gen(function* () {
    const db = yield* TasksDb
    const createdAt = toDate(now.getTime() - 2000 * 60_000)

    for (const [position, { name, caption, id: fileId, objectKey }] of images.entries()) {
      const bytes = yield* bytesOf(name)

      yield* db.insert(runFiles).values({
        id: fileId,
        workspaceId,
        teamId: platform,
        runId: filedBy,
        step: 'capture',
        madeBy: 'program',
        name,
        caption,
        contentType,
        kind: 'image',
        byteSize: bytes.byteLength,
        sha256: digestSha256(bytes, 'hex'),
        status: 'available',
        objectKey,
        slotExpiresAt: createdAt,
        createdAt,
        updatedAt: createdAt
      })
      yield* useStorage(db, { workspaceId, purpose: 'run_file', bytes: bytes.byteLength })
      yield* db
        .insert(taskEvidence)
        .values({ taskId: taskId(evidenceTask), runFileId: fileId, workspaceId, position, createdAt })
    }
  })

const optional = (name: string) =>
  Effect.map(Config.String(name).pipe(Config.option), found => Option.getOrUndefined(found)?.trim() || undefined)

/** Where the API at the same settings reads Run Files: the bucket, else its local directory. */
const objectStorage = Effect.gen(function* () {
  const publicEndpoint = yield* optional('KITMAN_ASSET_S3_ENDPOINT')
  const internalEndpoint = yield* optional('KITMAN_ASSET_S3_INTERNAL_ENDPOINT')
  const bucket = yield* optional('KITMAN_ASSET_S3_BUCKET')
  const accessKeyId = yield* Config.Redacted('KITMAN_ASSET_S3_ACCESS_KEY_ID').pipe(Config.option)
  const secretAccessKey = yield* Config.Redacted('KITMAN_ASSET_S3_SECRET_ACCESS_KEY').pipe(Config.option)

  if (
    publicEndpoint !== undefined &&
    bucket !== undefined &&
    Option.isSome(accessKeyId) &&
    Option.isSome(secretAccessKey)
  )
    return makeS3ObjectStorage({
      bucket,
      accessKeyId: Redacted.value(accessKeyId.value).trim(),
      secretAccessKey: Redacted.value(secretAccessKey.value).trim(),
      publicEndpoint,
      ...(internalEndpoint === undefined ? undefined : { internalEndpoint }),
      http: yield* HttpClient.HttpClient
    })

  return makeLocalObjectStorage(yield* FileSystem.FileSystem, yield* Path.Path, {
    baseUrl: 'http://localhost',
    rootDir: (yield* optional('KITMAN_ASSET_LOCAL_DIR')) ?? '.kitman/assets',
    maxBytes: 0
  })
})

/** Stores the screenshots' bytes; seeding again restores any the storage lost. */
export const storeEvidence = Effect.gen(function* () {
  const objects = yield* objectStorage

  for (const { name, objectKey } of images) yield* objects.put(objectKey, yield* bytesOf(name), contentType)
})
