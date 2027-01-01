import {
  isTestReportName,
  junitTestCases,
  redactCredentials,
  type CheckTestFailureSample,
  type CheckTestFailuresQuery,
  type CheckTestFailuresResult,
  type CheckTestFailureSummary,
  type RunFileSearchMatch,
  type RunFileSearchQuery,
  type RunFileSearchResult
} from '@kitman/core'
import { type makeCompression } from '@kitman/core/compression'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate, toIso } from '@kitman/core/time'
import { runFiles, runs, runVerifications, tasks, teams, verificationEvidence } from '@kitman/db'
import { cursorInstantOf, isCursorInstant } from '@kitman/db/cursor-instant'
import { and, desc, eq, gte, ilike, inArray, isNull, lt, lte, or, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Stream from 'effect/Stream'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import type { ObjectStorageValue } from './object-storage'
import { lineMatcher, searchTimedOut, type LineMatcher } from './run-file-line-matcher'

type CompressionValue = ReturnType<typeof makeCompression>

export type RunFileReadable = (scope: { readonly teamId?: string }) => Effect.Effect<boolean, Error>

export type RunFileSearchInput = RunFileSearchQuery & {
  readonly workspaceId: string
  readonly readable: RunFileReadable
}

export type CheckTestFailuresInput = CheckTestFailuresQuery & {
  readonly workspaceId: string
  readonly readable: RunFileReadable
}

const searchRefusals = new Set(['invalid_regex', 'invalid_cursor', 'search_timeout'])

/** A search the caller has to change: a pattern that does not compile or takes too long, or a cursor it did not get. */
export const isSearchRefusal = (error: Error) => error instanceof ApplicationError && searchRefusals.has(error.code)

/** What one search request may spend, so no caller holds the API process or its memory for long. */
export type RunFileSearchLimits = {
  /** Matches a page holds when the caller names no limit. */
  readonly pageSize: number
  /** The most matches a page holds, whatever limit the caller names. */
  readonly maxPageSize: number
  /** Content bytes one request reads before it stops with a cursor. */
  readonly scanBytes: number
  /** How long one request matches before it stops with a cursor. */
  readonly scanMillis: number
  /** Bytes of a line matched at a time; a longer line, such as minified JSON, is matched in pieces of this size. */
  readonly lineBytes: number
}

/** What one test failure query may spend, and how much of each test it lists. */
export type CheckTestFailureLimits = {
  /** Failed check results one query reads, newest first; it says so when older ones are left out. */
  readonly maxResults: number
  /** Decompressed bytes of one JUnit report read; a larger report is left unread. */
  readonly reportBytes: number
  /** Decompressed JUnit bytes one query reads in all; reports past it are left unread. */
  readonly readBytes: number
  /** How long one query reads JUnit reports; reports it has not finished by then are left unread. */
  readonly readMillis: number
  /** Recent failing Runs listed for each test. */
  readonly recentSamples: number
}

export const defaultCheckTestFailureLimits: CheckTestFailureLimits = {
  maxResults: 10_000,
  reportBytes: 64 * 1024 ** 2,
  readBytes: 512 * 1024 ** 2,
  readMillis: 10_000,
  recentSamples: 10
}

export const defaultRunFileSearchLimits: RunFileSearchLimits = {
  pageSize: 50,
  maxPageSize: 500,
  scanBytes: 512 * 1024 ** 2,
  scanMillis: 10_000,
  lineBytes: 256 * 1024
}

const chunkBytes = 256 * 1024

const candidateBatchSize = 50

/** Where a line starts in a file's content: its 1-based number and its byte offset. */
export type LinePosition = { readonly lineNumber: number; readonly byteOffset: number }

const fileStart: LinePosition = { lineNumber: 1, byteOffset: 0 }

/** The last file a page read, and the line it stopped before when it stopped inside that file. */
type SearchCursor = { readonly createdAt: string; readonly id: string; readonly resumeAt?: LinePosition }

const encodeCursor = (cursor: SearchCursor) =>
  Buffer.from(
    encodeJsonStringSync({
      createdAt: cursor.createdAt,
      id: cursor.id,
      ...(cursor.resumeAt === undefined
        ? undefined
        : { line: cursor.resumeAt.lineNumber, offset: cursor.resumeAt.byteOffset })
    }),
    'utf8'
  ).toString('base64url')

const isPosition = (value: unknown, least: number): value is number =>
  RuntimeType.isNumber(value) && Number.isSafeInteger(value) && value >= least

const decodeCursor = (raw: string): SearchCursor | undefined => {
  try {
    const parsed = decodeJsonStringOption(Buffer.from(raw, 'base64url').toString('utf8'))

    if (Option.isNone(parsed) || !RuntimeType.isJsonObject(parsed.value)) return undefined
    const { createdAt, id, line, offset } = parsed.value

    if (!RuntimeType.isString(createdAt) || !RuntimeType.isString(id)) return undefined

    if (!isCursorInstant(createdAt)) return undefined

    if (line === undefined && offset === undefined) return { createdAt, id }

    if (!isPosition(line, 1) || !isPosition(offset, 0)) return undefined

    return { createdAt, id, resumeAt: { lineNumber: line, byteOffset: offset } }
  } catch {
    return undefined
  }
}

const emptyChunks: readonly Uint8Array[] = []

/** Streams an object's stored bytes from `start` in fixed-size range reads so large files never buffer whole in memory. */
export const streamStoredObject = (
  objects: Pick<ObjectStorageValue, 'readRange'>,
  objectKey: string,
  byteSize: number,
  start = 0
) =>
  Stream.paginate(start, offset =>
    offset >= byteSize
      ? Effect.succeed([emptyChunks, Option.none<number>()] as const)
      : Effect.map(
          objects.readRange(objectKey, { start: offset, length: Math.min(chunkBytes, byteSize - offset) }),
          bytes => {
            const next = offset + bytes.byteLength

            return [
              bytes.byteLength > 0 ? [bytes] : [],
              bytes.byteLength === 0 || next >= byteSize ? Option.none<number>() : Option.some(next)
            ] as const
          }
        )
  )

type StoredRunFile = { readonly objectKey: string; readonly byteSize: number; readonly encoding: 'zstd' | null }

/** Streams a Run File's decompressed content bytes transparently. */
export const streamRunFileBytes = (
  objects: Pick<ObjectStorageValue, 'readRange'>,
  compression: CompressionValue,
  file: StoredRunFile
) => {
  const raw = streamStoredObject(objects, file.objectKey, file.byteSize)

  return file.encoding === 'zstd' ? compression.zstd.decompressStream(raw) : raw
}

const droppingBytes =
  (count: number) =>
  <E, R>(stream: Stream.Stream<Uint8Array, E, R>) =>
    stream.pipe(
      Stream.mapAccum(
        () => count,
        (left, chunk: Uint8Array) =>
          left >= chunk.byteLength
            ? ([left - chunk.byteLength, emptyChunks] as const)
            : ([0, [left === 0 ? chunk : chunk.subarray(left)]] as const)
      )
    )

/**
 * A Run File's content from byte `offset`; an encoded one decompresses from the frame that holds it, or from its start
 * when it has no frame index.
 */
export const streamRunFileBytesFrom = (
  objects: Pick<ObjectStorageValue, 'readRange'>,
  compression: CompressionValue,
  file: StoredRunFile,
  offset: number
): Stream.Stream<Uint8Array, Error> => {
  if (offset === 0) return streamRunFileBytes(objects, compression, file)

  if (file.encoding !== 'zstd') return streamStoredObject(objects, file.objectKey, file.byteSize, offset)

  const source = {
    size: file.byteSize,
    read: (start: number, length: number) => objects.readRange(file.objectKey, { start, length })
  }

  return Stream.unwrap(
    compression.zstd.frameIndex(source).pipe(
      Effect.map(index => {
        const frame = index.frames.find(each => each.offset + each.size > offset)

        if (frame === undefined) return Stream.empty

        return compression.zstd
          .decompressStream(streamStoredObject(objects, file.objectKey, file.byteSize, frame.compressedOffset))
          .pipe(droppingBytes(offset - frame.offset))
      }),
      Effect.orElseSucceed(() => streamRunFileBytes(objects, compression, file).pipe(droppingBytes(offset)))
    )
  )
}

export const runFileLineLink = (runId: string, fileId: string, lineNumber: number, byteOffset: number) =>
  `/runs/${encodeURIComponent(runId)}?tab=files&file=${encodeURIComponent(fileId)}&line=${lineNumber}&offset=${byteOffset}`

export const runFileLink = (runId: string, fileId: string) =>
  `/runs/${encodeURIComponent(runId)}?tab=files&file=${encodeURIComponent(fileId)}`

type MatchedLine = { readonly lineNumber: number; readonly byteOffset: number; readonly line: string }

/** What one request may still spend: content bytes to read, and the time by which it stops. */
export type ScanBudget = { readonly bytes: number; readonly deadline: number }

export type ScanStop = 'limit' | 'bytes' | 'time'

export type ScanResult = {
  readonly found: readonly MatchedLine[]
  /** Content bytes of the lines matched against. */
  readonly bytesScanned: number
  /** The line the scan stopped before, when it stopped before the end of the file. */
  readonly resumeAt?: LinePosition
  readonly stoppedBy?: ScanStop
}

type PendingLine = LinePosition & { readonly text: string; readonly next: LinePosition }

const positionOf = (line: LinePosition): LinePosition => ({ lineNumber: line.lineNumber, byteOffset: line.byteOffset })

/** How many bytes of `bytes` from its start end on a whole UTF-8 character, at most `most` and at least one. */
const wholeCharacters = (bytes: Uint8Array, most: number) => {
  let end = Math.min(most, bytes.byteLength)

  while (end > 0 && end < bytes.byteLength && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1

  return end === 0 ? Math.min(most, bytes.byteLength) : end
}

/**
 * Scans a UTF-8 byte stream that starts at line `from`, a batch of whole lines at a time, returning 1-based line numbers
 * and exact byte offsets. A line longer than `lineBytes` is matched in pieces of at most that many bytes, each under
 * the line's number and at its own offset, so no line is held whole. It stops after `maxMatches` matches, or before a
 * batch once the budget is spent, saying where it stopped. A pattern that does not finish a batch in the time left stops
 * the scan there too.
 */
export const scanStreamLines = (
  bytes: Stream.Stream<Uint8Array, Error>,
  matcher: LineMatcher,
  options: {
    readonly from?: LinePosition
    readonly maxMatches?: number
    readonly budget: ScanBudget
    readonly lineBytes: number
  }
): Effect.Effect<ScanResult, Error> =>
  Effect.gen(function* () {
    const decoder = new TextDecoder('utf-8')
    const found: MatchedLine[] = []
    let position = options.from ?? fileStart
    let pieces: Uint8Array[] = []
    let pieceBytes = 0
    let bytesScanned = 0
    let stop: { readonly resumeAt: LinePosition; readonly stoppedBy: ScanStop } | undefined

    const lineOf = (bytes: Uint8Array, newline: boolean): PendingLine => {
      const text = decoder.decode(
        bytes.byteLength > 0 && bytes[bytes.byteLength - 1] === 0x0d ? bytes.subarray(0, -1) : bytes
      )

      const line = {
        ...position,
        text,
        next: {
          lineNumber: position.lineNumber + 1,
          byteOffset: position.byteOffset + bytes.byteLength + (newline ? 1 : 0)
        }
      }

      position = line.next

      return line
    }

    /** The first `lineBytes` or so of a line too long to hold whole, matched as a line of its own number. */
    const pieceOf = (bytes: Uint8Array): PendingLine => {
      const line = {
        ...position,
        text: decoder.decode(bytes),
        next: { lineNumber: position.lineNumber, byteOffset: position.byteOffset + bytes.byteLength }
      }

      position = line.next

      return line
    }

    const joinedPieces = (last: Uint8Array) => {
      if (pieces.length === 0) return last
      const joined = new Uint8Array(pieceBytes + last.byteLength)
      let at = 0

      for (const piece of [...pieces, last]) {
        joined.set(piece, at)
        at += piece.byteLength
      }

      pieces = []
      pieceBytes = 0

      return joined
    }

    /** Matches a batch of lines; false once the scan stops. */
    const matchBatch = (lines: readonly PendingLine[]) =>
      Effect.gen(function* () {
        const [first] = lines

        if (first === undefined) return true
        const now = yield* Clock.currentTimeMillis

        if (bytesScanned >= options.budget.bytes || now >= options.budget.deadline) {
          stop = { resumeAt: positionOf(first), stoppedBy: bytesScanned >= options.budget.bytes ? 'bytes' : 'time' }

          return false
        }

        // Matched redacted, so a pattern cannot probe for a credential that a match would hide.
        const texts = lines.map(line => redactCredentials(line.text))

        const matched = yield* matcher.match(texts, Duration.millis(options.budget.deadline - now)).pipe(
          Effect.catchIf(
            error => error instanceof ApplicationError && error.code === 'search_timeout',
            () => Effect.undefined
          )
        )

        if (matched === undefined) {
          stop = { resumeAt: positionOf(first), stoppedBy: 'time' }

          return false
        }

        for (const [index, line] of lines.entries()) {
          bytesScanned += line.next.byteOffset - line.byteOffset

          if (matched[index] !== true) continue
          found.push({ lineNumber: line.lineNumber, byteOffset: line.byteOffset, line: texts[index] ?? '' })

          if (options.maxMatches !== undefined && found.length >= options.maxMatches) {
            stop = { resumeAt: line.next, stoppedBy: 'limit' }

            return false
          }
        }

        return true
      })

    const hold = (bytes: Uint8Array) => {
      if (bytes.byteLength === 0) return
      pieces.push(bytes)
      pieceBytes += bytes.byteLength
    }

    /** Takes pieces of `lineBytes` off the line held so far until what is left fits. */
    const pieceLongLine = (lines: PendingLine[]) => {
      if (pieceBytes <= options.lineBytes) return
      let pending = joinedPieces(new Uint8Array(0))

      while (pending.byteLength > options.lineBytes) {
        const end = wholeCharacters(pending, options.lineBytes)
        lines.push(pieceOf(pending.subarray(0, end)))
        pending = pending.subarray(end)
      }

      hold(pending)
    }

    yield* Stream.runForEachWhile(bytes, chunk => {
      const lines: PendingLine[] = []
      let start = 0

      for (let index = 0; index < chunk.byteLength; index += 1)
        if (chunk[index] === 0x0a) {
          hold(chunk.subarray(start, index))
          pieceLongLine(lines)
          lines.push(lineOf(joinedPieces(new Uint8Array(0)), true))
          start = index + 1
        }

      hold(chunk.subarray(start))
      pieceLongLine(lines)

      return matchBatch(lines)
    })

    if (stop === undefined && pieceBytes > 0) yield* matchBatch([lineOf(joinedPieces(new Uint8Array(0)), false)])

    return {
      found,
      bytesScanned,
      ...(stop === undefined ? undefined : { resumeAt: stop.resumeAt, stoppedBy: stop.stoppedBy })
    }
  })

const checkNameFilter = (check: string): SQL =>
  or(
    sql`EXISTS (
      SELECT 1 FROM ${verificationEvidence} ve
      WHERE ve.verification_id = ${runFiles.verificationId}
        AND ${runFiles.id} = ANY(ve.file_ids)
        AND ve.name = ${check}
    )`,
    and(
      eq(runFiles.madeBy, 'check'),
      inArray(runFiles.name, [`${check}.log`, `rerun-${check}.log`, `baseline-${check}.log`])
    )
  ) ?? sql`false`

const statusFilter = (status: string, check: string | undefined): SQL => {
  if (status === 'passed')
    return sql`EXISTS (
      SELECT 1 FROM ${verificationEvidence} ve
      WHERE ve.verification_id = ${runFiles.verificationId}
        AND ${runFiles.id} = ANY(ve.file_ids)
        AND ve.status = 'passed'
        ${check === undefined ? sql`` : sql`AND ve.name = ${check}`}
    )`

  if (status === 'failed')
    return check !== undefined
      ? sql`EXISTS (
          SELECT 1 FROM ${verificationEvidence} ve
          WHERE ve.verification_id = ${runFiles.verificationId}
            AND ${runFiles.id} = ANY(ve.file_ids)
            AND ve.status = 'failed'
            AND ve.name = ${check}
        )`
      : (or(
          sql`EXISTS (
            SELECT 1 FROM ${verificationEvidence} ve
            WHERE ve.verification_id = ${runFiles.verificationId}
              AND ${runFiles.id} = ANY(ve.file_ids)
              AND ve.status = 'failed'
          )`,
          and(sql`${runFiles.verificationId} IS NULL`, eq(runs.status, 'failed'))
        ) ?? sql`false`)

  return sql`${runs.status} = ${status}`
}

/**
 * Matches rows whose Team the reader may read in SQL, so rows of a Team it may not read never count toward a limit, a
 * cursor or a lookup.
 */
const readableTeams = (
  db: KitmanDbValue,
  workspaceId: string,
  readable: RunFileReadable
): Effect.Effect<(teamColumn: AnyColumn) => SQL, Error> =>
  Effect.gen(function* () {
    const workspaceTeams = yield* db.select({ id: teams.id }).from(teams).where(eq(teams.organizationId, workspaceId))

    const readableIds = (yield* Effect.filter(workspaceTeams, team => readable({ teamId: team.id }))).map(
      team => team.id
    )

    const teamless = yield* readable({})

    return teamColumn =>
      or(
        teamless ? isNull(teamColumn) : undefined,
        readableIds.length === 0 ? undefined : inArray(teamColumn, readableIds)
      ) ?? sql`false`
  })

const escapeLike = (text: string) => text.replace(/[\\%_]/g, match => `\\${match}`)

/** Searches available text Run Files across Runs in a Workspace by literal text or regex, a bounded page at a time. */
export const searchRunFilesInStore = (
  db: KitmanDbValue,
  objects: ObjectStorageValue,
  compression: CompressionValue,
  limits: RunFileSearchLimits,
  input: RunFileSearchInput
): Effect.Effect<RunFileSearchResult, Error> =>
  Effect.gen(function* () {
    const matcher = yield* lineMatcher(input.q, input.mode ?? 'text', input.caseSensitive ?? false)
    const startCursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor)

    if (input.cursor !== undefined && startCursor === undefined)
      return yield* new ApplicationError('invalid_cursor', 'Invalid search cursor')

    const limit = Math.min(input.limit ?? limits.pageSize, limits.maxPageSize)
    const deadline = (yield* Clock.currentTimeMillis) + limits.scanMillis
    const ofReadableTeam = yield* readableTeams(db, input.workspaceId, input.readable)
    const matches: RunFileSearchMatch[] = []
    let filesScanned = 0
    let bytesScanned = 0
    let cursor = startCursor
    let stoppedBy: ScanStop | undefined
    let filesVisited = 0

    /** Why the request stops before its next file, once it has passed one, so every page goes on. */
    const spent = Effect.map(Clock.currentTimeMillis, (now): ScanStop | undefined =>
      filesVisited === 0 ? undefined : bytesScanned >= limits.scanBytes ? 'bytes' : now >= deadline ? 'time' : undefined
    )

    const baseFilters = [
      eq(runFiles.workspaceId, input.workspaceId),
      eq(runFiles.purpose, 'evidence'),
      eq(runFiles.status, 'available'),
      ofReadableTeam(runFiles.teamId),
      inArray(runFiles.kind, ['text', 'html']),
      input.runId === undefined ? undefined : eq(runFiles.runId, input.runId),
      input.loop === undefined ? undefined : eq(runs.loopId, input.loop),
      input.task === undefined
        ? undefined
        : or(eq(runs.taskId, input.task), sql`upper(${tasks.taskKey}) = upper(${input.task})`),
      input.since === undefined ? undefined : gte(runFiles.createdAt, toDate(Date.parse(input.since))),
      input.until === undefined ? undefined : lte(runFiles.createdAt, toDate(Date.parse(input.until))),
      input.name === undefined ? undefined : ilike(runFiles.name, `%${escapeLike(input.name)}%`),
      input.check === undefined ? undefined : checkNameFilter(input.check),
      input.status === undefined ? undefined : statusFilter(input.status, input.check)
    ]

    /** Files after the cursor, newest first; the cursor's own file too when the page before stopped inside it. */
    const afterCursor = (at: SearchCursor | undefined) => {
      if (at === undefined) return undefined
      const createdAt = sql`${at.createdAt}::timestamp`

      return or(
        lt(runFiles.createdAt, createdAt),
        and(
          eq(runFiles.createdAt, createdAt),
          at.resumeAt === undefined ? lt(runFiles.id, at.id) : lte(runFiles.id, at.id)
        )
      )
    }

    scanning: while (true) {
      stoppedBy = yield* spent

      if (stoppedBy !== undefined) break

      const batch = yield* db
        .select({
          file: runFiles,
          cursorAt: cursorInstantOf(runFiles.createdAt),
          loopId: runs.loopId,
          runStatus: runs.status,
          runTaskId: runs.taskId,
          runParentId: runs.parentRunId,
          taskKey: tasks.taskKey
        })
        .from(runFiles)
        .innerJoin(runs, eq(runs.id, runFiles.runId))
        .leftJoin(tasks, eq(tasks.id, runs.taskId))
        .where(and(...baseFilters, afterCursor(cursor)))
        .orderBy(desc(runFiles.createdAt), desc(runFiles.id))
        .limit(candidateBatchSize)

      if (batch.length === 0) break

      const evidenceByFileId = yield* evidenceOfFiles(
        db,
        batch.map(entry => entry.file)
      )

      for (const entry of batch) {
        stoppedBy = yield* spent

        if (stoppedBy !== undefined) break scanning
        filesVisited += 1
        const { file } = entry
        const fileCursor: SearchCursor = { createdAt: entry.cursorAt, id: file.id }
        const from = cursor?.id === file.id ? cursor.resumeAt : undefined

        const scanned = yield* scanStreamLines(
          streamRunFileBytesFrom(objects, compression, file, from?.byteOffset ?? 0),
          matcher,
          {
            ...(from === undefined ? undefined : { from }),
            maxMatches: limit - matches.length,
            budget: { bytes: limits.scanBytes - bytesScanned, deadline },
            lineBytes: limits.lineBytes
          }
        ).pipe(
          // An object that cannot be read is passed over, as one with no match.
          Effect.orElseSucceed((): ScanResult => ({ found: [], bytesScanned: 0 }))
        )

        // A pattern that cannot match even the first lines in a request's time is the caller's to change.
        if (scanned.stoppedBy === 'time' && bytesScanned + scanned.bytesScanned === 0 && matches.length === 0)
          return yield* searchTimedOut()

        filesScanned += scanned.bytesScanned > 0 || scanned.resumeAt === undefined ? 1 : 0
        bytesScanned += scanned.bytesScanned
        const evidence = evidenceByFileId.get(file.id)

        for (const hit of scanned.found) matches.push(searchMatch(entry, evidence, hit))

        if (scanned.resumeAt !== undefined) {
          cursor = { ...fileCursor, resumeAt: scanned.resumeAt }
          stoppedBy = scanned.stoppedBy

          break scanning
        }

        cursor = fileCursor

        if (matches.length >= limit) {
          stoppedBy = 'limit'

          break scanning
        }
      }

      if (batch.length < candidateBatchSize) break
    }

    const hasMore = stoppedBy !== undefined

    return {
      matches,
      filesScanned,
      hasMore,
      ...(hasMore && cursor !== undefined ? { nextCursor: encodeCursor(cursor) } : undefined),
      ...(stoppedBy === 'bytes' || stoppedBy === 'time' ? { stoppedBy } : undefined)
    }
  }).pipe(Effect.scoped)

type Evidence = { readonly id: string; readonly name: string; readonly status: 'passed' | 'failed' }

const evidenceOfFiles = (db: KitmanDbValue, files: readonly (typeof runFiles.$inferSelect)[]) =>
  Effect.gen(function* () {
    const verificationIds = [
      ...new Set(files.flatMap(file => (file.verificationId === null ? [] : [file.verificationId])))
    ]

    const rows =
      verificationIds.length === 0
        ? []
        : yield* db
            .select({
              id: verificationEvidence.id,
              name: verificationEvidence.name,
              status: verificationEvidence.status,
              fileIds: verificationEvidence.fileIds
            })
            .from(verificationEvidence)
            .where(inArray(verificationEvidence.verificationId, verificationIds))

    const byFileId = new Map<string, Evidence>()

    for (const row of rows)
      for (const fileId of row.fileIds) byFileId.set(fileId, { id: row.id, name: row.name, status: row.status })

    return byFileId
  })

const searchMatch = (
  entry: {
    readonly file: typeof runFiles.$inferSelect
    readonly loopId: string
    readonly runStatus: string
    readonly runTaskId: string | null
    readonly runParentId: string | null
    readonly taskKey: string | null
  },
  evidence: Evidence | undefined,
  hit: MatchedLine
): RunFileSearchMatch => {
  const { file } = entry

  return {
    file: {
      id: file.id,
      runId: file.runId,
      name: file.name,
      step: file.step,
      ...(file.verificationAttempt === null ? undefined : { verificationAttempt: file.verificationAttempt }),
      madeBy: file.madeBy,
      contentType: file.contentType,
      byteSize: file.byteSize,
      ...(file.encoding === null || file.contentBytes === null
        ? undefined
        : { encoding: file.encoding, contentBytes: file.contentBytes }),
      createdAt: toIso(file.createdAt)
    },
    run: {
      id: file.runId,
      loopId: entry.loopId,
      status: entry.runStatus,
      ...(entry.runTaskId === null ? undefined : { taskId: entry.runTaskId }),
      ...(entry.taskKey === null ? undefined : { taskKey: entry.taskKey }),
      ...(entry.runParentId === null ? undefined : { parentRunId: entry.runParentId })
    },
    ...(evidence === undefined
      ? undefined
      : { check: { name: evidence.name, status: evidence.status, evidenceId: evidence.id } }),
    lineNumber: hit.lineNumber,
    byteOffset: hit.byteOffset,
    line: hit.line,
    link: runFileLineLink(file.runId, file.id, hit.lineNumber, hit.byteOffset)
  }
}

const hasCheckEntry = (marked: SQL) =>
  sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${runVerifications.checksJson}) AS ran(entry) WHERE ran.entry->>'name' = ${verificationEvidence.name} AND ${verificationEvidence.command} IN (ran.entry->>'command', ran.entry->>'fullCommand') AND COALESCE(ran.entry->>'workingDirectory', '') = ${verificationEvidence.workingDirectory} AND ran.entry @> ${marked})`

const ofVerificationChecks = and(
  eq(verificationEvidence.repoBindingId, runVerifications.repoBindingId),
  eq(verificationEvidence.treeFingerprint, runVerifications.treeFingerprint),
  or(eq(verificationEvidence.readsTarget, false), eq(verificationEvidence.verificationId, runVerifications.id)),
  hasCheckEntry(sql`'{}'::jsonb`),
  sql`${verificationEvidence.readsTarget} = ${hasCheckEntry(sql`'{"readsTarget": true}'::jsonb`)}`
)

/** A stream's bytes, or undefined once they pass `most`, so no more than that is ever held. */
const boundedContent = (bytes: Stream.Stream<Uint8Array, Error>, most: number) =>
  Effect.gen(function* () {
    const chunks: Uint8Array[] = []
    let total = 0

    yield* Stream.runForEachWhile(bytes, chunk =>
      Effect.sync(() => {
        total += chunk.byteLength

        if (total > most) return false
        chunks.push(chunk)

        return true
      })
    )

    if (total > most) return undefined
    const joined = new Uint8Array(total)
    let at = 0

    for (const chunk of chunks) {
      joined.set(chunk, at)
      at += chunk.byteLength
    }

    return joined
  })

/** What reading JUnit reports found, and how many it left unread as too large, past the budget or unreadable. */
export type JunitFailures = { readonly failed: readonly string[]; readonly unread: number; readonly bytesRead: number }

/** Reads failed test names from kept JUnit XML Run Files, within the byte limits it is given. */
export const failedTestsFromJunitFiles = (
  objects: Pick<ObjectStorageValue, 'readRange'>,
  compression: CompressionValue,
  files: readonly Pick<typeof runFiles.$inferSelect, 'objectKey' | 'byteSize' | 'encoding' | 'name'>[],
  limits: { readonly reportBytes: number; readonly readBytes: number; readonly deadline: number }
): Effect.Effect<JunitFailures> =>
  Effect.gen(function* () {
    const names = new Set<string>()
    let unread = 0
    let bytesRead = 0

    for (const report of files.filter(file => isTestReportName(file.name))) {
      const most = Math.min(limits.reportBytes, limits.readBytes - bytesRead)
      const timeLeft = limits.deadline - (yield* Clock.currentTimeMillis)

      const content =
        most <= 0 || timeLeft <= 0
          ? undefined
          : yield* boundedContent(streamRunFileBytes(objects, compression, report), most).pipe(
              Effect.timeoutOption(Duration.millis(timeLeft)),
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined)
            )

      if (content === undefined) {
        unread += 1
        continue
      }

      bytesRead += content.byteLength

      for (const testCase of junitTestCases(new TextDecoder().decode(content)))
        if (testCase.status === 'failed') names.add(redactCredentials(testCase.id))
    }

    return { failed: [...names], unread, bytesRead }
  })

/** A test failure query's answer, and the kept JUnit reports it read to give it. */
export type CheckTestFailuresRead = { readonly result: CheckTestFailuresResult; readonly filesRead: readonly string[] }

/** Queries failed tests across Runs for retrospectives: which tests failed, how often and since when. */
export const queryCheckTestFailures = (
  db: KitmanDbValue,
  objects: ObjectStorageValue,
  compression: CompressionValue,
  limits: CheckTestFailureLimits,
  input: CheckTestFailuresInput
): Effect.Effect<CheckTestFailuresRead, Error> =>
  Effect.gen(function* () {
    const filesRead = new Set<string>()
    const readDeadline = (yield* Clock.currentTimeMillis) + limits.readMillis
    const ofReadableTeam = yield* readableTeams(db, input.workspaceId, input.readable)
    let reportBytesLeft = limits.readBytes
    let reportsUnread = 0
    const occurredExpr = sql<Date>`coalesce(${runVerifications.completedAt}, ${verificationEvidence.createdAt})`

    const fetched = yield* db
      .select({
        verificationId: runVerifications.id,
        runId: runs.id,
        loopId: runs.loopId,
        taskId: runs.taskId,
        taskKey: tasks.taskKey,
        evidenceId: verificationEvidence.id,
        checkName: verificationEvidence.name,
        fileIds: verificationEvidence.fileIds,
        testsJson: verificationEvidence.testsJson,
        occurredAt: occurredExpr
      })
      .from(runVerifications)
      .innerJoin(runs, eq(runs.id, runVerifications.runId))
      .leftJoin(tasks, eq(tasks.id, runs.taskId))
      .innerJoin(verificationEvidence, and(ofVerificationChecks, eq(verificationEvidence.status, 'failed')))
      .where(
        and(
          eq(runVerifications.workspaceId, input.workspaceId),
          eq(runVerifications.status, 'completed'),
          ofReadableTeam(runs.teamId),
          input.runId === undefined ? undefined : eq(runs.id, input.runId),
          input.loop === undefined ? undefined : eq(runs.loopId, input.loop),
          input.task === undefined
            ? undefined
            : or(eq(runs.taskId, input.task), sql`upper(${tasks.taskKey}) = upper(${input.task})`),
          input.check === undefined ? undefined : eq(verificationEvidence.name, input.check),
          input.repoBindingId === undefined ? undefined : eq(runVerifications.repoBindingId, input.repoBindingId),
          input.since === undefined ? undefined : gte(occurredExpr, toDate(Date.parse(input.since))),
          input.until === undefined ? undefined : lte(occurredExpr, toDate(Date.parse(input.until)))
        )
      )
      .orderBy(desc(occurredExpr), desc(runVerifications.id))
      .limit(limits.maxResults + 1)

    const resultsCapped = fetched.length > limits.maxResults
    const rows = resultsCapped ? fetched.slice(0, limits.maxResults) : fetched
    const allFileIds = [...new Set(rows.flatMap(row => row.fileIds))]

    const availableFiles =
      allFileIds.length === 0
        ? []
        : yield* db
            .select({
              id: runFiles.id,
              runId: runFiles.runId,
              name: runFiles.name,
              objectKey: runFiles.objectKey,
              byteSize: runFiles.byteSize,
              encoding: runFiles.encoding
            })
            .from(runFiles)
            .where(
              and(
                eq(runFiles.workspaceId, input.workspaceId),
                eq(runFiles.purpose, 'evidence'),
                eq(runFiles.status, 'available'),
                ofReadableTeam(runFiles.teamId),
                inArray(runFiles.id, allFileIds)
              )
            )

    const fileById = new Map(availableFiles.map(file => [file.id, file]))
    const junitCache = new Map<string, readonly string[]>()
    const testNeedle = input.test?.toLowerCase()

    type Aggregate = {
      readonly testName: string
      readonly checkName: string
      failureCount: number
      readonly runIds: Set<string>
      firstFailedAt: Date
      lastFailedAt: Date
      latestRunId: string
      latestLink: string
      readonly recent: CheckTestFailureSample[]
    }

    const aggregates = new Map<string, Aggregate>()

    for (const row of rows) {
      // Evidence is reused across Runs by tree, so its files can belong to another Team than this Run.
      const linkedFiles = row.fileIds.flatMap(id => fileById.get(id) ?? [])

      const summaryFailed = row.testsJson?.failedTests ?? []
      let failedTests: readonly string[] = summaryFailed

      // If testsJson is absent or hit its cap, read the full list from any kept JUnit XML Run File.
      if (row.testsJson === null || row.testsJson.failed > summaryFailed.length) {
        const cached = junitCache.get(row.evidenceId)

        if (cached !== undefined) failedTests = cached
        else {
          const reports = linkedFiles.filter(file => isTestReportName(file.name))

          for (const report of reports) filesRead.add(report.id)

          const fromJunit = yield* failedTestsFromJunitFiles(objects, compression, reports, {
            reportBytes: limits.reportBytes,
            readBytes: reportBytesLeft,
            deadline: readDeadline
          })

          reportBytesLeft -= fromJunit.bytesRead
          reportsUnread += fromJunit.unread

          const merged =
            fromJunit.failed.length > 0 ? [...new Set([...fromJunit.failed, ...summaryFailed])] : summaryFailed

          junitCache.set(row.evidenceId, merged)
          failedTests = merged
        }
      }

      if (failedTests.length === 0) continue

      const preferredFile =
        linkedFiles.find(file => isTestReportName(file.name)) ??
        linkedFiles.find(file => file.name.endsWith('.log')) ??
        linkedFiles[0]

      const link =
        preferredFile === undefined
          ? `/runs/${encodeURIComponent(row.runId)}`
          : runFileLink(preferredFile.runId, preferredFile.id)

      const occurred = row.occurredAt instanceof Date ? row.occurredAt : toDate(Date.parse(String(row.occurredAt)))

      for (const testName of failedTests) {
        if (testNeedle !== undefined && !testName.toLowerCase().includes(testNeedle)) continue

        const key = `${row.checkName}\0${testName}`
        const existing = aggregates.get(key)

        const sample: CheckTestFailureSample = {
          runId: row.runId,
          ...(row.taskId === null ? undefined : { taskId: row.taskId }),
          ...(row.taskKey === null ? undefined : { taskKey: row.taskKey }),
          loopId: row.loopId,
          evidenceId: row.evidenceId,
          occurredAt: toIso(occurred),
          ...(preferredFile === undefined ? undefined : { fileId: preferredFile.id, fileName: preferredFile.name }),
          link
        }

        if (existing === undefined) {
          aggregates.set(key, {
            testName,
            checkName: row.checkName,
            failureCount: 1,
            runIds: new Set([row.runId]),
            firstFailedAt: occurred,
            lastFailedAt: occurred,
            latestRunId: row.runId,
            latestLink: link,
            recent: limits.recentSamples > 0 ? [sample] : []
          })
        } else {
          existing.failureCount += 1
          existing.runIds.add(row.runId)

          if (occurred < existing.firstFailedAt) existing.firstFailedAt = occurred

          if (occurred > existing.lastFailedAt) {
            existing.lastFailedAt = occurred
            existing.latestRunId = row.runId
            existing.latestLink = link
          }

          if (existing.recent.length < limits.recentSamples) existing.recent.push(sample)
        }
      }
    }

    const sorted: CheckTestFailureSummary[] = [...aggregates.values()]
      .sort(
        (left, right) =>
          right.failureCount - left.failureCount ||
          right.lastFailedAt.getTime() - left.lastFailedAt.getTime() ||
          left.testName.localeCompare(right.testName)
      )
      .map(entry => ({
        testName: entry.testName,
        checkName: entry.checkName,
        failureCount: entry.failureCount,
        runCount: entry.runIds.size,
        firstFailedAt: toIso(entry.firstFailedAt),
        lastFailedAt: toIso(entry.lastFailedAt),
        latestRunId: entry.latestRunId,
        latestLink: entry.latestLink,
        recent: entry.recent
      }))

    const limited = input.limit === undefined ? sorted : sorted.slice(0, input.limit)

    return {
      result: {
        failures: limited,
        total: sorted.length,
        ...(resultsCapped ? { stoppedBy: 'results' as const } : undefined),
        ...(reportsUnread === 0 ? undefined : { reportsUnread })
      },
      filesRead: [...filesRead]
    }
  })
