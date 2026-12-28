import { Compression } from '@kitman/core/compression'
import { digestSha256 } from '@kitman/core/crypto'
import { checkpointSessionFile } from '@kitman/core/run-file'
import { runFiles } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ObjectStorage } from './object-storage'
import { type ClaimedAgentStep, type ProgramLease } from './program-run.store'
import { withDb, withStore } from './program-run.store.test-support'
import { RunFileStore } from './run-file.store'

/** Reads the `run_files` row columns used by checkpoint and session assertions. */
export const fileRow = (fileId: string) =>
  withDb(db =>
    db
      .select({
        purpose: runFiles.purpose,
        madeBy: runFiles.madeBy,
        step: runFiles.step,
        stepAttemptId: runFiles.stepAttemptId,
        status: runFiles.status,
        objectKey: runFiles.objectKey
      })
      .from(runFiles)
      .where(eq(runFiles.id, fileId))
  ).pipe(Effect.map(([row]) => row))

/** Uploads `bytes` as the attempt's session through a checkpoint slot, as the Runner does. */
export const keepSession = (workspaceId: string, claimed: ClaimedAgentStep, bytes: Uint8Array, lease: ProgramLease) =>
  Effect.gen(function* () {
    const store = yield* RunFileStore
    const objectStorage = yield* ObjectStorage
    const scope = { workspaceId, runId: claimed.run.id, checkpoint: lease }

    const { file, upload } = yield* store.slot(scope, {
      step: 'session',
      madeBy: 'agent',
      ...checkpointSessionFile('zstd'),
      byteSize: bytes.byteLength,
      sha256: digestSha256(bytes, 'hex')
    })

    if (upload?.kind === 'single' && objectStorage.local !== undefined)
      yield* objectStorage.local.put({
        token: new URL(upload.url).pathname.split('/').at(-1) ?? '',
        contentType: checkpointSessionFile('zstd').contentType,
        body: new Blob([bytes])
      })

    return yield* store.complete(scope, { fileId: file.id })
  })

/** A session as a Runner packs it. */
export const session = (text: string) =>
  Effect.gen(function* () {
    return yield* (yield* Compression).zstd.compress(new TextEncoder().encode(text))
  }).pipe(Effect.provide(Compression.layer))

/** Checkpoints the attempt's workspace and a stored conversation, as the Runner does for Antigravity. */
export const checkpointConversation = (
  workspaceId: string,
  claimed: ClaimedAgentStep,
  conversation: { readonly harness: string; readonly id: string; readonly name: string },
  lease: ProgramLease
) =>
  Effect.gen(function* () {
    const file = yield* keepSession(workspaceId, claimed, yield* session('rev-1'), lease)

    yield* withStore(store =>
      store.recordCheckpoint(lease, {
        ref: `refs/kitman/checkpoints/${claimed.run.id}/${claimed.attempt.id}`,
        revision: 'rev-1',
        session: { ...conversation, fileId: file.id }
      })
    )

    return file
  })
