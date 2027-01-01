import {
  createId,
  formatBytes,
  isStoredCompressed,
  redactCredentials,
  RunFileRefused,
  type RunFileSearchResult,
  type RunFileStorageBreakdown,
  type RunFileText,
  type RunFileTextRequest,
  type RunFileView,
  type WorkspaceStorageSaved,
  type WorkspaceStorageSettings
} from '@kitman/core'
import { Compression, makeCompression } from '@kitman/core/compression'
import { currentDate, toDate, toIso } from '@kitman/core/time'
import {
  runFiles,
  runs,
  stepAttempts,
  users,
  workUnits,
  type RunFileEncoding,
  type RunFileKind,
  type RunFileMaker,
  type RunFilePurpose
} from '@kitman/db'
import { runReadByEveryReaderOf } from '@kitman/db/team-reader'
import { and, asc, count, eq, gt, inArray, isNull, notInArray, or, sql } from 'drizzle-orm'
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { KitmanDb, type KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { ObjectStorage, type PresignedPart, type PresignedUrl, type UploadedPart } from './object-storage'
import type { Transaction } from './program-journal'
import { requireLease, requireStepLease, requireVerificationLease, type ProgramLease } from './program-run.store'
import { awaitsItsRunner } from './program-run/shared'
import { readPageSections, type PageSections } from './page-sections'
import { runFileNotKept } from './run-file-not-kept'
import { announceRunFile, discardUploads } from './run-file-uploads'
import {
  queryCheckTestFailures,
  defaultCheckTestFailureLimits,
  defaultRunFileSearchLimits,
  searchRunFilesInStore,
  streamRunFileBytes,
  type RunFileSearchLimits,
  type CheckTestFailureLimits,
  type CheckTestFailuresInput,
  type CheckTestFailuresRead,
  type RunFileSearchInput
} from './run-file-search'
import { leaseHolderServes } from './runner-eligibility'
import { taskEvidenceOf, type TaskEvidenceEntry } from './task-evidence'
import {
  convertStorage,
  countPastRetention,
  expireRunFiles,
  freeStorage,
  ledgerPurpose,
  markForDisposal,
  reserveMakingRoom,
  reserveStorage,
  runFileRetention,
  setRunFileRetention,
  StorageQuotaExceeded,
  unlimitedBytes,
  WorkspaceStorage,
  workspaceStorageUsage
} from './workspace-storage'

/** The lease an agent's StepAttempt holds; its step credential was minted for it. */
export type StepAttemptLease = {
  readonly stepAttemptId: string
  readonly leaseId: string
  readonly fencingToken: string
}

/** The lease a maker uploads under, and the Run and Workspace it names. */
export type RunFileScope = { readonly workspaceId: string; readonly runId: string } & (
  | { readonly lease: ProgramLease }
  | { readonly stepAttempt: StepAttemptLease }
  | { readonly verification: ProgramLease }
  /** An agent StepAttempt's Work Unit lease, which only its Runner holds: the attempt's Harness session. */
  | { readonly checkpoint: ProgramLease }
  /** A `capture` StepAttempt's own lease, which its Runner holds; never the program's. */
  | { readonly hostStep: ProgramLease }
)

export type ProgramFileScope = Extract<RunFileScope, { readonly lease: ProgramLease }>

export type RunFileRun = { readonly workspaceId: string; readonly runId: string }

export type RunFileLimits = {
  readonly maxFileBytes: number
  readonly maxFilesPerRun: number
  readonly search?: RunFileSearchLimits
  readonly testFailures?: CheckTestFailureLimits
}

export const defaultRunFileLimits: RunFileLimits = { maxFileBytes: 2 * 1024 ** 3, maxFilesPerRun: 200 }

export type RunFile = {
  readonly id: string
  readonly runId: string
  readonly step: string
  readonly madeBy: RunFileMaker
  readonly name: string
  readonly caption?: string
  readonly contentType: string
  readonly kind: RunFileKind
  readonly byteSize: number
  readonly sha256: string
  readonly encoding?: RunFileEncoding
  readonly contentBytes?: number
  readonly status: 'uploading' | 'available' | 'rejected' | 'refused' | 'removing' | 'removed' | 'expired'
  readonly createdAt: Date
}

export type RunFileUpload =
  | {
      readonly kind: 'single'
      readonly url: string
      readonly headers?: Record<string, string>
      readonly expiresAt: Date
    }
  | { readonly kind: 'multipart'; readonly partSize: number; readonly parts: readonly PresignedPart[] }

/** An available file needs no upload. */
export type RunFileSlot = { readonly file: RunFile; readonly upload?: RunFileUpload }

export type RunFileSlotInput = {
  readonly step: string
  readonly stepAttemptId?: string
  readonly verificationId?: string
  /** The verification's try that makes it, from 1. */
  readonly verificationAttempt?: number
  readonly madeBy: RunFileMaker
  readonly name: string
  readonly caption?: string
  readonly contentType: string
  /** The bytes the maker uploads, compressed for an `encoding`; `contentBytes` is then what they decompress to. */
  readonly byteSize: number
  readonly sha256: string
  readonly encoding?: RunFileEncoding | undefined
  readonly contentBytes?: number | undefined
}

export type RunFilePage = ({ readonly page: true } & PageSections) | { readonly page: false }

export interface RunFileStoreValue {
  /** Takes an upload slot; the same name and digest again answers the file already kept under it. */
  readonly slot: (scope: RunFileScope, input: RunFileSlotInput) => Effect.Effect<RunFileSlot, RunFileRefused | Error>
  readonly parts: (
    scope: RunFileScope,
    input: { readonly fileId: string; readonly partNumbers: readonly number[] }
  ) => Effect.Effect<readonly PresignedPart[], Error>
  /** Checks the stored bytes against the slot: a match is `available`, anything else `rejected`. */
  readonly complete: (
    scope: RunFileScope,
    input: { readonly fileId: string; readonly parts?: readonly UploadedPart[] }
  ) => Effect.Effect<RunFile, Error>
  /** Discards a settled Run's unfinished uploads. */
  readonly discardOpen: (runId: string) => Effect.Effect<void, Error>
  /** Oldest first; checkpoint files are never read. */
  readonly list: (run: RunFileRun, input: { readonly step?: string }) => Effect.Effect<readonly RunFileView[], Error>
  readonly count: (run: RunFileRun, input: { readonly step?: string }) => Effect.Effect<number, Error>
  /** The Run Files a Task keeps as evidence; the caller applies the Transcript rule with `evidenceFor`. */
  readonly taskEvidence: (task: {
    readonly workspaceId: string
    readonly taskId: string
  }) => Effect.Effect<readonly TaskEvidenceEntry[], Error>
  /** Queues an available file's object for disposal, noting who removed it, when and why. */
  readonly remove: (
    run: RunFileRun,
    input: { readonly fileId: string; readonly by: string; readonly note?: string }
  ) => Effect.Effect<RunFileView, Error>
  /**
   * An available file of a Run under the same root Run as `run`, which every reader of `run` may read. One that is no
   * longer kept fails with why; any other id fails as not found.
   */
  readonly underRoot: (run: RunFileRun, fileId: string) => Effect.Effect<RunFileView, Error>
  /** Presigns a GET of each available file; any other id fails as not found. */
  readonly urls: (
    run: RunFileRun,
    ids: readonly string[]
  ) => Effect.Effect<readonly (PresignedUrl & { readonly id: string; readonly encoding?: RunFileEncoding })[], Error>
  /** Part of an available text file's content, decompressed and redacted: the end of it without an `offset`. */
  readonly readText: (
    run: RunFileRun,
    input: { readonly fileId: string } & RunFileTextRequest
  ) => Effect.Effect<RunFileText, Error>
  /** An available file's content stream, transparently decompressed when stored encoded. */
  readonly readContentStream: (
    run: RunFileRun,
    input: { readonly fileId: string }
  ) => Effect.Effect<{ readonly file: RunFileView; readonly stream: Stream.Stream<Uint8Array, Error> }, Error>
  /** The sections of an available HTML file of the Run or a Run below it; a file of another type is no page. */
  readonly pageSections: (run: RunFileRun, input: { readonly fileId: string }) => Effect.Effect<RunFilePage, Error>
  /** Fails unless the scope's lease is still live: an agent's StepAttempt still waiting on an unexpired lease. */
  readonly requireLive: (scope: RunFileScope) => Effect.Effect<void, Error>
  /** Searches available text Run Files across Runs in a Workspace by literal text or regex. */
  readonly search: (input: RunFileSearchInput) => Effect.Effect<RunFileSearchResult, Error>
  /** Aggregates failed tests across Runs for retrospectives: which tests failed, how often and since when. */
  readonly testFailures: (input: CheckTestFailuresInput) => Effect.Effect<CheckTestFailuresRead, Error>
  /** How many more evidence files the Run may keep under its file limit. */
  readonly fileRoom: (run: RunFileRun) => Effect.Effect<number, Error>
  /** `fileRoom` of the program's Run, read only while its orchestration lease is still held. */
  readonly leasedFileRoom: (scope: ProgramFileScope) => Effect.Effect<number, Error>
  readonly storage: (workspaceId: string) => Effect.Effect<WorkspaceStorageSettings, Error>
  /** Keeps the Workspace's Run Files `days` after their Run settles, or as long as the Run for null. */
  readonly retain: (workspaceId: string, days: number | null) => Effect.Effect<WorkspaceStorageSaved, Error>
  /** Marks every Workspace's Run Files past its retention for disposal. */
  readonly expire: Effect.Effect<void, Error>
}

export class RunFileStore extends Context.Service<RunFileStore, RunFileStoreValue>()('RunFileStore') {}

const urlSeconds = 15 * 60

export const runFilePartBytes = 64 * 1024 * 1024

const kinds = new Map<string, RunFileKind>([
  ['image/png', 'image'],
  ['image/jpeg', 'image'],
  ['image/webp', 'image'],
  ['image/gif', 'image'],
  ['video/webm', 'video'],
  ['video/mp4', 'video'],
  ['text/html', 'html'],
  ['text/plain', 'text'],
  ['text/x-log', 'text'],
  ['application/pdf', 'other'],
  ['application/zip', 'other'],
  ['application/gzip', 'other'],
  ['application/zstd', 'other'],
  ['application/x-tar', 'other']
])

/** Structured check result types accepted from checks (JUnit XML, JSON, NDJSON, CSV) and stored compressed. */
const checkKinds = new Map<string, RunFileKind>([
  ['application/xml', 'text'],
  ['text/xml', 'text'],
  ['application/json', 'text'],
  ['application/x-ndjson', 'text'],
  ['text/csv', 'text']
])

const bytesOf = (text: string) => Array.from(text, character => character.charCodeAt(0))

const startsWith = (head: Uint8Array, expected: readonly number[], offset = 0) =>
  expected.every((byte, index) => head[offset + index] === byte)

/** The leading bytes each type starts with; a type without an entry is not checked. */
const signatures = new Map<string, (head: Uint8Array) => boolean>([
  ['image/png', head => startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['image/jpeg', head => startsWith(head, [0xff, 0xd8, 0xff])],
  ['image/gif', head => startsWith(head, bytesOf('GIF8'))],
  ['image/webp', head => startsWith(head, bytesOf('RIFF')) && startsWith(head, bytesOf('WEBP'), 8)],
  ['video/webm', head => startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])],
  ['video/mp4', head => startsWith(head, bytesOf('ftyp'), 4)],
  ['application/pdf', head => startsWith(head, bytesOf('%PDF-'))],
  ['application/zip', head => startsWith(head, [0x50, 0x4b, 0x03, 0x04]) || startsWith(head, [0x50, 0x4b, 0x05, 0x06])],
  ['application/gzip', head => startsWith(head, [0x1f, 0x8b])],
  ['application/zstd', head => startsWith(head, [0x28, 0xb5, 0x2f, 0xfd])],
  ['application/x-tar', head => startsWith(head, bytesOf('ustar'), 257)]
])

/** Why a maker's `encoding` and `contentBytes` do not fit its file, if they do not. */
export const storedEncodingProblem = (
  input: Pick<RunFileSlotInput, 'encoding' | 'contentBytes'>,
  contentType: string
): string | undefined => {
  if (input.encoding === undefined)
    return input.contentBytes === undefined ? undefined : 'Only an encoded Run File names the bytes it decompresses to'

  if (input.contentBytes === undefined) return `A ${input.encoding} Run File names the bytes it decompresses to`

  if (!isStoredCompressed(contentType)) return `A ${contentType} Run File is stored as made, not ${input.encoding}`

  return undefined
}

const defaultTextBytes = 64 * 1024

/** Holds a whole character after the most continuation bytes a read can start in. */
const wholeCharacterBytes = 7

const isContinuation = (byte: number) => (byte & 0b1100_0000) === 0b1000_0000

const sequenceLength = (lead: number) =>
  lead >= 0b1111_0000 ? 4 : lead >= 0b1110_0000 ? 3 : lead >= 0b1100_0000 ? 2 : 1

/** `bytes` read from within a UTF-8 file, without the parts of characters split at its edges. */
const wholeCharacters = (bytes: Uint8Array, endsBeforeFile: boolean) => {
  let first = 0

  while (first < 3 && first < bytes.length && isContinuation(bytes[first] ?? 0)) first += 1

  if (!endsBeforeFile) return bytes.subarray(first)

  let lead = bytes.length - 1

  while (lead > first && lead > bytes.length - 4 && isContinuation(bytes[lead] ?? 0)) lead -= 1

  return bytes.subarray(
    first,
    lead >= first && lead + sequenceLength(bytes[lead] ?? 0) > bytes.length ? lead : undefined
  )
}

const isTextFile = (row: { readonly kind: RunFileKind; readonly contentType: string }) =>
  row.kind === 'text' || row.kind === 'html' || essence(row.contentType) === 'application/json'

const essence = (contentType: string) => contentType.split(';')[0]?.trim().toLowerCase() ?? ''

const objectKey = (workspaceId: string, runId: string, fileId: string) =>
  `workspaces/${workspaceId}/runs/${runId}/files/${fileId}`

type RunFileRow = typeof runFiles.$inferSelect

const storedEncoding = (row: RunFileRow) =>
  row.encoding === null || row.contentBytes === null
    ? undefined
    : { encoding: row.encoding, contentBytes: row.contentBytes }

/** The bytes a file holds once read. */
const contentBytesOf = (row: RunFileRow) => row.contentBytes ?? row.byteSize

const zstdMagic = [0x28, 0xb5, 0x2f, 0xfd] as const

const toRunFile = (row: RunFileRow): RunFile => ({
  id: row.id,
  runId: row.runId,
  step: row.step,
  madeBy: row.madeBy,
  name: row.name,
  ...(row.caption === null ? undefined : { caption: row.caption }),
  contentType: row.contentType,
  kind: row.kind,
  byteSize: row.byteSize,
  sha256: row.sha256,
  ...storedEncoding(row),
  status: row.status,
  createdAt: row.createdAt
})

/** `removedBy` names the person who removed it, when Kitman knows them. */
const toView = (row: RunFileRow, removedByName: string | null): RunFileView => ({
  id: row.id,
  runId: row.runId,
  step: row.step,
  ...(row.stepAttemptId === null ? undefined : { stepAttemptId: row.stepAttemptId }),
  ...(row.verificationId === null ? undefined : { verificationId: row.verificationId }),
  ...(row.verificationAttempt === null ? undefined : { verificationAttempt: row.verificationAttempt }),
  madeBy: row.madeBy,
  name: row.name,
  ...(row.caption === null ? undefined : { caption: row.caption }),
  kind: row.kind,
  contentType: row.contentType,
  byteSize: row.byteSize,
  sha256: row.sha256,
  ...storedEncoding(row),
  status: row.status,
  ...(row.reason === null ? undefined : { reason: row.reason }),
  ...(row.refusedLimit === null ? undefined : { limit: row.refusedLimit }),
  ...(row.refusedActual === null ? undefined : { actual: row.refusedActual }),
  ...(row.removedBy === null ? undefined : { removedBy: removedByName ?? row.removedBy }),
  ...(row.removedAt === null ? undefined : { removedAt: toIso(row.removedAt) }),
  createdAt: toIso(row.createdAt)
})

const readable = (run: RunFileRun, step: string | undefined) =>
  and(
    eq(runFiles.workspaceId, run.workspaceId),
    eq(runFiles.runId, run.runId),
    eq(runFiles.purpose, 'evidence'),
    step === undefined ? undefined : eq(runFiles.step, step)
  )

const rootOf = (runId: AnyPgColumn) => sql`(
  WITH RECURSIVE above(id, parent_run_id) AS (
    SELECT start.id, start.parent_run_id FROM ${runs} start WHERE start.id = ${runId}
    UNION
    SELECT parent.id, parent.parent_run_id FROM ${runs} parent JOIN above ON parent.id = above.parent_run_id
  )
  SELECT above.id FROM above WHERE above.parent_run_id IS NULL
)`

/** The evidence files a Workspace's quota counts, by where they are. */
const runFileBreakdown = (tx: Transaction, workspaceId: string) =>
  Effect.map(
    tx
      .select({
        uploading: sql<boolean>`${runFiles.status} = 'uploading'`,
        child: sql<boolean>`${runs.parentRunId} IS NOT NULL`,
        files: count(),
        bytes: sql<number>`coalesce(sum(${runFiles.byteSize}), 0)`.mapWith(Number)
      })
      .from(runFiles)
      .innerJoin(runs, eq(runs.id, runFiles.runId))
      .where(
        and(
          eq(runFiles.workspaceId, workspaceId),
          eq(runFiles.purpose, 'evidence'),
          inArray(runFiles.status, ['available', 'uploading'])
        )
      )
      .groupBy(sql`1`, sql`2`),
    (groups): RunFileStorageBreakdown => {
      const of = (match: (group: (typeof groups)[number]) => boolean) =>
        groups
          .filter(match)
          .reduce((total, group) => ({ files: total.files + group.files, bytes: total.bytes + group.bytes }), {
            files: 0,
            bytes: 0
          })

      return {
        topLevelRuns: of(group => !group.uploading && !group.child),
        childRuns: of(group => !group.uploading && group.child),
        uploading: of(group => group.uploading)
      }
    }
  )

/** The evidence files a Run holds against its file limit: all but the refused and rejected. */
const evidenceFileCount = (tx: Transaction | KitmanDbValue, run: RunFileRun) =>
  Effect.map(
    tx
      .select({ files: count() })
      .from(runFiles)
      .where(
        and(
          eq(runFiles.workspaceId, run.workspaceId),
          eq(runFiles.runId, run.runId),
          eq(runFiles.purpose, 'evidence'),
          notInArray(runFiles.status, ['refused', 'rejected'])
        )
      ),
    ([counted]) => counted?.files ?? 0
  )

const runNotFound = () => new ApplicationNotFoundError('Run not found')

const fileNotFound = () => new ApplicationNotFoundError('Run File not found')

const maxPageBytes = 32 * 1024 * 1024

/** Whether `runId` is `run` or a Run below it. */
const isWithin = (db: KitmanDbValue, run: RunFileRun, runId: string) =>
  Effect.map(
    db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.id, run.runId),
          eq(runs.workspaceId, run.workspaceId),
          sql`${runs.id} IN (
            WITH RECURSIVE lineage AS (
              SELECT held.id, held.parent_run_id FROM ${runs} held WHERE held.id = ${runId}
              UNION
              SELECT parent.id, parent.parent_run_id FROM ${runs} parent JOIN lineage ON parent.id = lineage.parent_run_id
            )
            SELECT id FROM lineage
          )`
        )
      )
      .limit(1),
    found => found.length > 0
  )

const pageTooLarge = (file: RunFileRow) =>
  new ApplicationError(
    'run_file_page_too_large',
    `Run File "${file.name}" is over ${formatBytes(maxPageBytes)}, the largest page whose sections Kitman reads`
  )

/** Holds a page to its cap as it is read, since an encoded file's `contentBytes` is only what its maker declared. */
const withinPageCap = (file: RunFileRow, bytes: Stream.Stream<Uint8Array, Error>) =>
  bytes.pipe(
    Stream.mapAccumEffect(
      () => 0,
      (read, chunk) => {
        const total = read + chunk.byteLength

        return total > maxPageBytes ? Effect.fail(pageTooLarge(file)) : Effect.succeed([total, [chunk]] as const)
      }
    )
  )

const requireStepAttemptLease = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly runId: string; readonly stepAttempt: StepAttemptLease }
) =>
  Effect.gen(function* () {
    const [attempt] = yield* tx
      .select({ runId: stepAttempts.runId, status: stepAttempts.status })
      .from(stepAttempts)
      .where(and(eq(stepAttempts.workspaceId, scope.workspaceId), eq(stepAttempts.id, scope.stepAttempt.stepAttemptId)))
      .for('share')
      .limit(1)

    if (attempt === undefined || attempt.runId !== scope.runId) return yield* runNotFound()
    const now = yield* currentDate

    const [unit] = yield* tx
      .select({
        leaseId: workUnits.leaseId,
        fencingToken: workUnits.fencingToken,
        held: sql<boolean>`(${or(gt(workUnits.leaseExpiresAt, now), awaitsItsRunner(now))})`
      })
      .from(workUnits)
      .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
      .where(and(eq(workUnits.id, scope.stepAttempt.stepAttemptId), leaseHolderServes(workUnits)))
      .for('share', { of: workUnits })
      .limit(1)

    if (
      unit === undefined ||
      unit.leaseId !== scope.stepAttempt.leaseId ||
      unit.fencingToken !== scope.stepAttempt.fencingToken ||
      attempt.status !== 'waiting' ||
      !unit.held
    )
      return yield* new ApplicationError('stale_lease', 'The StepAttempt no longer holds this lease')
  })

/** The maker a lease names, whatever the request says. */
type LeasedMaker = Partial<
  Pick<RunFileSlotInput, 'stepAttemptId' | 'verificationId' | 'verificationAttempt' | 'name'>
> &
  Pick<RunFileSlotInput, 'step' | 'madeBy'> & { readonly purpose?: RunFilePurpose }

const requireLeasedRun = (tx: Transaction, scope: RunFileScope) =>
  Effect.gen(function* () {
    if ('stepAttempt' in scope) return yield* requireStepAttemptLease(tx, scope)

    if ('verification' in scope) {
      const verification = yield* requireVerificationLease(tx, scope.verification)

      if (verification.runId !== scope.runId || verification.workspaceId !== scope.workspaceId)
        return yield* runNotFound()

      return {
        step: verification.step,
        verificationId: verification.id,
        verificationAttempt: verification.attempt,
        madeBy: 'check'
      } satisfies LeasedMaker
    }

    if ('checkpoint' in scope) {
      const attempt = yield* requireStepLease(tx, scope.checkpoint)

      if (attempt.runId !== scope.runId || attempt.workspaceId !== scope.workspaceId) return yield* runNotFound()

      return {
        step: attempt.stepKey,
        stepAttemptId: attempt.id,
        madeBy: 'agent',
        purpose: 'checkpoint'
      } satisfies LeasedMaker
    }

    if ('hostStep' in scope) {
      const attempt = yield* requireStepLease(tx, scope.hostStep)

      if (attempt.captureJson === null || attempt.runId !== scope.runId || attempt.workspaceId !== scope.workspaceId)
        return yield* new ApplicationError('stale_lease', 'The lease is not of a capture of this Run')

      return {
        step: attempt.stepKey,
        stepAttemptId: attempt.id,
        madeBy: 'program',
        purpose: 'evidence'
      } satisfies LeasedMaker
    }
  })

/**
 * Fails unless the scope's lease is live and leases the Run it names, in its Workspace. The Run is locked in the row
 * lock order, so a Run's slots count its files one at a time.
 */
const requireScope = (tx: Transaction, scope: RunFileScope) =>
  Effect.gen(function* () {
    const maker = 'lease' in scope ? undefined : yield* requireLeasedRun(tx, scope)

    const [run] = yield* tx
      .select({ id: runs.id, teamId: runs.teamId, taskId: runs.taskId })
      .from(runs)
      .where(and(eq(runs.workspaceId, scope.workspaceId), eq(runs.id, scope.runId)))
      .for('no key update')
      .limit(1)

    if (run === undefined) return yield* runNotFound()

    if ('lease' in scope) {
      const unit = yield* requireLease(tx, scope.lease)

      if (unit.runId !== scope.runId || unit.workspaceId !== scope.workspaceId) return yield* runNotFound()
    }

    return { ...run, maker }
  })

const findFile = (tx: Transaction, scope: RunFileScope, fileId: string) =>
  Effect.flatMap(
    tx
      .select()
      .from(runFiles)
      .where(and(eq(runFiles.workspaceId, scope.workspaceId), eq(runFiles.runId, scope.runId), eq(runFiles.id, fileId)))
      .for('update')
      .limit(1),
    ([row]) => (row === undefined ? Effect.fail(fileNotFound()) : Effect.succeed(row))
  )

export const runFileStoreLayer = (limits: RunFileLimits) =>
  Layer.effect(
    RunFileStore,
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const objects = yield* ObjectStorage
      const { quotaBytes } = yield* WorkspaceStorage
      const compression = Option.getOrElse(yield* Effect.serviceOption(Compression), () => makeCompression())

      /** `length` bytes of a file's content from `start`, reading only the frames of an encoded one that hold them. */
      const readContent = (row: RunFileRow, start: number, length: number) =>
        Effect.gen(function* () {
          if (row.encoding === null) return yield* objects.readRange(row.objectKey, { start, length })

          const source = {
            size: row.byteSize,
            read: (offset: number, bytes: number) => objects.readRange(row.objectKey, { start: offset, length: bytes })
          }

          return yield* compression.zstd.readFramed(source, yield* compression.zstd.frameIndex(source), start, length)
        })

      const storage = (tx: Transaction, workspaceId: string) =>
        Effect.gen(function* () {
          const usage = yield* workspaceStorageUsage(tx, workspaceId)
          const held = (purpose: keyof typeof usage) => usage[purpose].usedBytes + usage[purpose].reservedBytes
          const byPurpose = { runFile: held('run_file'), taskAsset: held('task_asset'), checkpoint: held('checkpoint') }

          return {
            usedBytes: byPurpose.runFile + byPurpose.taskAsset + byPurpose.checkpoint,
            quotaBytes,
            byPurpose,
            limits: { fileBytes: limits.maxFileBytes, filesPerRun: limits.maxFilesPerRun },
            runFiles: yield* runFileBreakdown(tx, workspaceId),
            runFileRetentionDays: yield* runFileRetention(tx, workspaceId)
          }
        })

      const isMultipart = (row: RunFileRow) => row.byteSize > runFilePartBytes

      const partNumbersOf = (row: RunFileRow) =>
        Array.from({ length: Math.max(1, Math.ceil(row.byteSize / runFilePartBytes)) }, (_, index) => index + 1)

      /** The upload for an uploading file; a multipart one is started the first time. */
      const uploadOf = (scope: RunFileScope, row: RunFileRow) =>
        Effect.gen(function* () {
          if (!isMultipart(row)) {
            const url = yield* objects.presignPut(row.objectKey, {
              contentType: row.contentType,
              byteSize: row.byteSize,
              sha256: row.sha256,
              expiresIn: urlSeconds
            })

            // The disposer keeps the object until the slot expires, so no URL can put it back.
            yield* db
              .update(runFiles)
              .set({ slotExpiresAt: sql`GREATEST(${runFiles.slotExpiresAt}, ${url.expiresAt})` })
              .where(eq(runFiles.id, row.id))

            return { kind: 'single' as const, ...url }
          }

          const uploadId = row.uploadId ?? (yield* startMultipart(scope, row))

          return {
            kind: 'multipart' as const,
            partSize: runFilePartBytes,
            parts: yield* objects.presignParts(row.objectKey, {
              uploadId,
              partNumbers: partNumbersOf(row),
              expiresIn: urlSeconds
            })
          }
        })

      const startMultipart = (scope: RunFileScope, row: RunFileRow) =>
        Effect.gen(function* () {
          const started = yield* objects.createMultipart(row.objectKey, { contentType: row.contentType })

          const [kept] = yield* db.transaction(tx =>
            Effect.andThen(
              requireScope(tx, scope),
              tx
                .update(runFiles)
                .set({ uploadId: started, updatedAt: sql`now()` })
                .where(and(eq(runFiles.id, row.id), eq(runFiles.status, 'uploading'), isNull(runFiles.uploadId)))
                .returning({ uploadId: runFiles.uploadId })
            )
          )

          if (kept?.uploadId === started) return started

          yield* objects.abortMultipart(row.objectKey, { uploadId: started })

          const [current] = yield* db
            .select({ uploadId: runFiles.uploadId })
            .from(runFiles)
            .where(eq(runFiles.id, row.id))

          return current?.uploadId ?? (yield* fileNotFound())
        })

      type Slotted = { readonly row: RunFileRow } | { readonly refused: RunFileRefused }

      const slotIn = (tx: Transaction, scope: RunFileScope, requested: RunFileSlotInput) =>
        Effect.gen(function* () {
          const run = yield* requireScope(tx, scope)
          const purpose = run.maker?.purpose ?? 'evidence'
          const asked = { ...requested, ...run.maker }
          const contentType = essence(asked.contentType)
          const extension = contentType === 'application/zstd' ? 'zst' : 'gz'
          // Each session is a new file, so a later checkpoint never meets an earlier one's name; its extension names its format.
          const named = purpose === 'checkpoint' ? { name: `session-${requested.sha256}.${extension}` } : undefined

          const input = { ...asked, ...named }

          const encodingProblem = storedEncodingProblem(input, contentType)

          if (encodingProblem !== undefined)
            return yield* new ApplicationError('run_file_encoding_invalid', encodingProblem)

          const now = yield* currentDate
          const kind = kinds.get(contentType) ?? (input.madeBy === 'check' ? checkKinds.get(contentType) : undefined)
          const id = createId()

          const record = (status: 'uploading' | 'refused', refused?: RunFileRefused) =>
            Effect.flatMap(
              tx
                .insert(runFiles)
                .values({
                  id,
                  workspaceId: scope.workspaceId,
                  teamId: run.teamId,
                  taskId: run.taskId,
                  runId: scope.runId,
                  step: input.step,
                  stepAttemptId: input.stepAttemptId ?? null,
                  verificationId: input.verificationId ?? null,
                  verificationAttempt: input.verificationAttempt ?? null,
                  madeBy: input.madeBy,
                  purpose,
                  name: input.name,
                  caption: input.caption ?? null,
                  contentType: kind === undefined ? contentType.slice(0, 255) : contentType,
                  kind: kind ?? 'other',
                  byteSize: input.byteSize,
                  sha256: input.sha256,
                  encoding: input.encoding ?? null,
                  contentBytes: input.encoding === undefined ? null : (input.contentBytes ?? null),
                  status,
                  reason: refused?.reason ?? null,
                  refusedLimit: refused?.limit ?? null,
                  refusedActual: refused?.actual ?? null,
                  objectKey: objectKey(scope.workspaceId, scope.runId, id),
                  slotExpiresAt: status === 'refused' ? now : toDate(now.getTime() + urlSeconds * 1000),
                  createdAt: now,
                  updatedAt: now
                })
                .returning(),
              ([row]) => (row === undefined ? Effect.die('Run File not recorded') : Effect.succeed(row))
            ).pipe(Effect.tap(row => announceRunFile(tx, row)))

          const refuse = (refused: RunFileRefused): Effect.Effect<Slotted, Error> =>
            Effect.as(record('refused', refused), { refused })

          if (kind === undefined) return yield* refuse(new RunFileRefused({ reason: 'type' }))

          if (input.byteSize > limits.maxFileBytes)
            return yield* refuse(
              new RunFileRefused({ reason: 'too_large', limit: limits.maxFileBytes, actual: input.byteSize })
            )

          const [kept] = yield* tx
            .select()
            .from(runFiles)
            .where(
              and(
                eq(runFiles.workspaceId, scope.workspaceId),
                eq(runFiles.runId, scope.runId),
                eq(runFiles.step, input.step),
                sql`coalesce(${runFiles.stepAttemptId}, ${runFiles.verificationId}, '') = ${input.stepAttemptId ?? input.verificationId ?? ''}`,
                sql`coalesce(${runFiles.verificationAttempt}, 1) = ${input.verificationAttempt ?? 1}`,
                eq(runFiles.name, input.name),
                notInArray(runFiles.status, ['refused', 'rejected'])
              )
            )
            .for('update')
            .limit(1)

          if (kept !== undefined)
            return kept.sha256 === input.sha256 && kept.byteSize === input.byteSize
              ? { row: kept }
              : yield* refuse(new RunFileRefused({ reason: 'name_taken' }))

          // A Workspace's limits never refuse a session: a StepAttempt refused one could not resume.
          if (purpose === 'checkpoint') {
            yield* reserveStorage(tx, {
              workspaceId: scope.workspaceId,
              purpose: 'checkpoint',
              bytes: input.byteSize,
              quotaBytes: unlimitedBytes
            })

            return { row: yield* record('uploading') }
          }

          const files = (yield* evidenceFileCount(tx, scope)) + 1

          if (files > limits.maxFilesPerRun)
            return yield* refuse(
              new RunFileRefused({ reason: 'too_many', limit: limits.maxFilesPerRun, actual: files })
            )

          const reservation = {
            workspaceId: scope.workspaceId,
            purpose: 'run_file' as const,
            bytes: input.byteSize,
            quotaBytes: quotaBytes ?? unlimitedBytes
          }

          const overQuota = yield* reserveMakingRoom(tx, reservation).pipe(
            Effect.as(undefined),
            Effect.catchIf(Schema.is(StorageQuotaExceeded), Effect.succeed)
          )

          if (overQuota !== undefined)
            return yield* refuse(
              new RunFileRefused({
                reason: 'quota',
                limit: overQuota.quotaBytes,
                actual: overQuota.usedBytes + overQuota.requestedBytes
              })
            )

          return { row: yield* record('uploading') }
        })

      const verify = (row: RunFileRow) =>
        Effect.map(
          objects.digest(row.objectKey),
          digest =>
            digest !== undefined &&
            digest.byteSize === row.byteSize &&
            digest.sha256 === row.sha256 &&
            (row.encoding === 'zstd'
              ? startsWith(digest.head, zstdMagic)
              : (signatures.get(row.contentType)?.(digest.head) ?? true))
        )

      const settle = (scope: RunFileScope, fileId: string, matches: boolean) =>
        db.transaction(tx =>
          Effect.gen(function* () {
            yield* requireScope(tx, scope)
            const row = yield* findFile(tx, scope, fileId)

            if (row.status !== 'uploading') return row

            if (!matches) {
              yield* discardUploads(tx, { runId: row.runId, fileId: row.id }, 'mismatch')

              return { ...row, status: 'rejected' as const }
            }

            const [available] = yield* tx
              .update(runFiles)
              .set({ status: 'available', uploadId: null, updatedAt: yield* currentDate })
              .where(eq(runFiles.id, row.id))
              .returning()

            yield* convertStorage(tx, {
              workspaceId: row.workspaceId,
              purpose: ledgerPurpose(row.purpose),
              bytes: row.byteSize
            })

            if (available !== undefined) yield* announceRunFile(tx, available)

            return available ?? row
          })
        )

      const roomUnderLimit = (files: number) => Math.max(0, limits.maxFilesPerRun - files)

      return RunFileStore.of({
        slot: (scope, input) =>
          Effect.gen(function* () {
            const slotted = yield* db.transaction(tx => slotIn(tx, scope, input))

            if ('refused' in slotted) return yield* slotted.refused
            const { row } = slotted

            return row.status === 'uploading'
              ? { file: toRunFile(row), upload: yield* uploadOf(scope, row) }
              : { file: toRunFile(row) }
          }),
        parts: (scope, input) =>
          Effect.gen(function* () {
            const row = yield* db.transaction(tx =>
              Effect.andThen(requireScope(tx, scope), findFile(tx, scope, input.fileId))
            )

            if (row.status !== 'uploading' || row.uploadId === null)
              return yield* new ApplicationError('run_file_not_uploading', 'The Run File takes no more parts')

            return yield* objects.presignParts(row.objectKey, {
              uploadId: row.uploadId,
              partNumbers: input.partNumbers.filter(part => partNumbersOf(row).includes(part)),
              expiresIn: urlSeconds
            })
          }),
        complete: (scope, input) =>
          Effect.gen(function* () {
            const row = yield* db.transaction(tx =>
              Effect.andThen(requireScope(tx, scope), findFile(tx, scope, input.fileId))
            )

            if (row.status !== 'uploading') return toRunFile(row)

            if (row.uploadId !== null)
              yield* objects
                .completeMultipart(row.objectKey, { uploadId: row.uploadId, parts: input.parts ?? [] })
                .pipe(
                  // An earlier attempt may have completed the upload, which the object store then forgets.
                  Effect.catch(error =>
                    Effect.flatMap(objects.digest(row.objectKey), digest =>
                      digest === undefined ? Effect.fail(error) : Effect.void
                    )
                  )
                )

            return toRunFile(yield* settle(scope, row.id, yield* verify(row)))
          }),
        discardOpen: runId => db.transaction(tx => discardUploads(tx, { runId })),
        list: (run, input) =>
          Effect.map(
            db
              .select({ file: runFiles, removedByName: users.name })
              .from(runFiles)
              .leftJoin(users, eq(users.id, runFiles.removedBy))
              .where(readable(run, input.step))
              .orderBy(asc(runFiles.createdAt), asc(runFiles.id)),
            rows => rows.map(row => toView(row.file, row.removedByName))
          ),
        count: (run, input) =>
          Effect.map(
            db.select({ files: count() }).from(runFiles).where(readable(run, input.step)),
            ([counted]) => counted?.files ?? 0
          ),
        taskEvidence: task => taskEvidenceOf(db, task),
        remove: (run, input) =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [removed] = yield* tx
                .update(runFiles)
                .set({
                  status: 'removing',
                  removedBy: input.by,
                  removedAt: yield* currentDate,
                  reason: input.note ?? null,
                  updatedAt: sql`now()`
                })
                .where(and(readable(run, undefined), eq(runFiles.id, input.fileId), eq(runFiles.status, 'available')))
                .returning()

              if (removed === undefined) return yield* fileNotFound()

              // A removed file stops counting now, not once its object is deleted.
              yield* markForDisposal(tx, [
                { workspaceId: run.workspaceId, objectKey: removed.objectKey, bytes: 0, purpose: 'run_file' }
              ])
              yield* freeStorage(tx, { workspaceId: run.workspaceId, purpose: 'run_file', bytes: removed.byteSize })

              const [remover] = yield* tx.select({ name: users.name }).from(users).where(eq(users.id, input.by))

              return toView(removed, remover?.name ?? null)
            })
          ),
        underRoot: (run, fileId) =>
          Effect.gen(function* () {
            const reading = alias(runs, 'reading_run')
            const keeping = alias(runs, 'keeping_run')

            const [found] = yield* db
              .select({ file: runFiles })
              .from(runFiles)
              .innerJoin(keeping, eq(keeping.id, runFiles.runId))
              .innerJoin(reading, and(eq(reading.id, run.runId), eq(reading.workspaceId, run.workspaceId)))
              .where(
                and(
                  eq(runFiles.id, fileId),
                  eq(runFiles.workspaceId, run.workspaceId),
                  eq(runFiles.purpose, 'evidence'),
                  runReadByEveryReaderOf('keeping_run', { runId: reading.id, teamId: reading.teamId }),
                  sql`${rootOf(keeping.id)} = ${rootOf(reading.id)}`
                )
              )
              .limit(1)

            if (found === undefined) return yield* fileNotFound()
            const { file } = found

            if (file.status === 'available') return toView(file, null)

            return yield* new ApplicationError(
              'run_file_unavailable',
              file.status === 'uploading'
                ? 'The upload of the file has not finished.'
                : (runFileNotKept(file, 'the file') ?? 'Kitman no longer holds the file.')
            )
          }),
        urls: (run, ids) =>
          Effect.gen(function* () {
            const wanted = [...new Set(ids)]

            const rows = yield* db
              .select()
              .from(runFiles)
              .where(and(readable(run, undefined), inArray(runFiles.id, wanted), eq(runFiles.status, 'available')))

            if (rows.length !== wanted.length) return yield* fileNotFound()

            return yield* Effect.forEach(rows, row =>
              Effect.map(
                objects.presignGet(row.objectKey, {
                  // An encoded file downloads as stored, so its digest holds; readText reads its content.
                  ...(row.encoding === 'zstd'
                    ? { contentType: 'application/zstd', filename: `${row.name}.zst` }
                    : { contentType: row.contentType, filename: row.name }),
                  expiresIn: urlSeconds
                }),
                presigned => ({
                  id: row.id,
                  ...presigned,
                  ...(row.encoding === null ? undefined : { encoding: row.encoding })
                })
              )
            )
          }),
        readText: (run, { fileId, offset, length = defaultTextBytes }) =>
          Effect.gen(function* () {
            const [row] = yield* db
              .select()
              .from(runFiles)
              .where(and(readable(run, undefined), eq(runFiles.id, fileId), eq(runFiles.status, 'available')))
              .limit(1)

            if (row === undefined) return yield* fileNotFound()

            if (!isTextFile(row))
              return yield* new ApplicationError('run_file_not_text', `${row.name} is not a text file`)

            const size = contentBytesOf(row)
            const start = Math.min(offset ?? Math.max(0, size - length), size)

            if (start >= size) return { file: toView(row, null), offset: size, end: size, text: '' }

            const window = (bytesWanted: number) =>
              Effect.map(readContent(row, start, Math.min(bytesWanted, size - start)), bytes =>
                wholeCharacters(bytes, start + bytes.byteLength < size)
              )

            const asked = yield* window(length)

            const whole =
              asked.byteLength === 0 && length < wholeCharacterBytes && start < size
                ? yield* window(wholeCharacterBytes)
                : asked

            return {
              file: toView(row, null),
              offset: start + whole.byteOffset,
              end: start + whole.byteOffset + whole.byteLength,
              text: redactCredentials(new TextDecoder().decode(whole))
            }
          }),
        readContentStream: (run, { fileId }) =>
          Effect.gen(function* () {
            const [row] = yield* db
              .select()
              .from(runFiles)
              .where(and(readable(run, undefined), eq(runFiles.id, fileId), eq(runFiles.status, 'available')))
              .limit(1)

            if (row === undefined) return yield* fileNotFound()

            return {
              file: toView(row, null),
              stream: streamRunFileBytes(objects, compression, row)
            }
          }),
        pageSections: (run, { fileId }) =>
          Effect.gen(function* () {
            const [row] = yield* db
              .select()
              .from(runFiles)
              .where(
                and(
                  eq(runFiles.workspaceId, run.workspaceId),
                  eq(runFiles.id, fileId),
                  eq(runFiles.purpose, 'evidence')
                )
              )
              .limit(1)

            if (row === undefined || !(yield* isWithin(db, run, row.runId)))
              return yield* new ApplicationError(
                'run_file_not_found',
                `Neither this Run nor a Run below it has a Run File "${fileId}"`
              )

            if (row.status !== 'available')
              return yield* new ApplicationError(
                'run_file_unavailable',
                runFileNotKept(row, `Run File "${row.name}"`) ?? `Kitman holds no copy of Run File "${row.name}".`
              )

            if (row.kind !== 'html') return { page: false }

            if (contentBytesOf(row) > maxPageBytes) return yield* pageTooLarge(row)

            return {
              page: true,
              ...(yield* readPageSections(withinPageCap(row, streamRunFileBytes(objects, compression, row))))
            }
          }),
        requireLive: scope => db.transaction(tx => Effect.asVoid(requireScope(tx, scope))),
        search: input =>
          searchRunFilesInStore(db, objects, compression, limits.search ?? defaultRunFileSearchLimits, input),
        testFailures: input =>
          queryCheckTestFailures(db, objects, compression, limits.testFailures ?? defaultCheckTestFailureLimits, input),
        fileRoom: run => Effect.map(evidenceFileCount(db, run), roomUnderLimit),
        leasedFileRoom: scope =>
          db.transaction(tx =>
            Effect.andThen(requireScope(tx, scope), Effect.map(evidenceFileCount(tx, scope), roomUnderLimit))
          ),
        storage: workspaceId => storage(db, workspaceId),
        retain: (workspaceId, days) =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* setRunFileRetention(tx, workspaceId, days)

              return {
                ...(yield* storage(tx, workspaceId)),
                willExpire: yield* countPastRetention(tx, workspaceId, days, yield* currentDate)
              }
            })
          ),
        expire: Effect.flatMap(currentDate, now => expireRunFiles(db, now))
      })
    })
  )

export const RunFileStoreLive = runFileStoreLayer(defaultRunFileLimits)
