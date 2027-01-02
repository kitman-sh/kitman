import {
  ReviewFindingOpenFates,
  ReviewFindingSeverities,
  type ReviewFinding,
  type ReviewFindingFate,
  type ReviewFindingFateEntry,
  type ReviewFindingList,
  type ReviewFindingSeverity
} from '@kitman/core'
import { agentRoundOf, refusedRoundOf } from '@kitman/core/agent-round'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { changeRequests, reviewFindings, runJournalActivities, runs, stepAttempts } from '@kitman/db'
import { readableRun, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, gt, inArray, like, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import { pairCompletedSideAttemptsForReferenceRunIn } from './experiment-finding-pairings'
import type { Transaction } from './program-journal'
import { emitFindingFateSignalsIn, emitFindingRaisedSignalIn } from './signal-producers'

type ReviewFindingRow = typeof reviewFindings.$inferSelect

type FollowUpStatus = 'fixed' | 'changed' | 'still_there'

const followUpStatuses = new Set<string>(['fixed', 'changed', 'still_there'])

const severities = new Set<string>(ReviewFindingSeverities)

const openFates = new Set<string>(ReviewFindingOpenFates)

const seatedReviewKey = /^seated\[(.+?)\](?:#\d+)?\/review$/u

const directReviewKey = /^review:(.+)$/u

const defaultLimit = 50

const maxLimit = 100

const maxContinuationHops = 100

const isSeverity = (value: JsonValue | undefined): value is ReviewFindingSeverity =>
  RuntimeType.isString(value) && severities.has(value)

const isFollowUpStatus = (value: JsonValue | undefined): value is FollowUpStatus =>
  RuntimeType.isString(value) && followUpStatuses.has(value)

const isOpenFate = (fate: ReviewFindingFate): fate is 'open' | 'changed' | 'still_there' => openFates.has(fate)

const toReviewFinding = (row: ReviewFindingRow): ReviewFinding => ({
  reviewLineage: row.reviewLineage,
  findingId: row.findingId,
  reviewRunId: row.reviewRunId,
  ...(row.taskId === null ? undefined : { taskId: row.taskId }),
  ...(row.changeRequestId === null ? undefined : { changeRequestId: row.changeRequestId }),
  raisedBy: [...row.raisedBy],
  seats: [...row.seats],
  severity: row.severity,
  blocking: row.blocking,
  fate: row.fate,
  fateHistory: [...row.fateHistoryJson]
})

const objectOf = (value: JsonValue | null | undefined): JsonObject | undefined =>
  value !== null && value !== undefined && RuntimeType.isJsonObject(value) ? value : undefined

const stringArrayOf = (value: JsonValue | undefined): readonly string[] =>
  Array.isArray(value) ? [...new Set(value.filter(RuntimeType.isString).filter(item => item.length > 0))] : []

type ParsedFinding = {
  readonly id: string
  readonly severity: ReviewFindingSeverity
  readonly seats: readonly string[]
}

const parseFindings = (value: JsonValue | undefined): readonly ParsedFinding[] => {
  if (!Array.isArray(value)) return []
  const parsed: ParsedFinding[] = []
  const seen = new Set<string>()

  for (const item of value) {
    if (!RuntimeType.isJsonObject(item)) continue
    const id = item.id
    const severity = item.severity

    if (!RuntimeType.isString(id) || id.length === 0 || !isSeverity(severity) || seen.has(id)) continue
    seen.add(id)
    parsed.push({ id, severity, seats: stringArrayOf(item.seats) })
  }

  return parsed
}

const parseFollowUps = (
  value: JsonValue | undefined
): readonly { readonly id: string; readonly status: FollowUpStatus }[] => {
  if (!Array.isArray(value)) return []
  const parsed: { readonly id: string; readonly status: FollowUpStatus }[] = []

  for (const item of value) {
    if (!RuntimeType.isJsonObject(item)) continue
    const id = item.id
    const status = item.status

    if (!RuntimeType.isString(id) || id.length === 0 || !isFollowUpStatus(status)) continue
    parsed.push({ id, status })
  }

  return parsed
}

const parseVerdicts = (
  value: JsonValue | undefined
): readonly { readonly findingId: string; readonly accepted: boolean }[] => {
  if (!Array.isArray(value)) return []
  const parsed: { readonly findingId: string; readonly accepted: boolean }[] = []

  for (const item of value) {
    if (!RuntimeType.isJsonObject(item)) continue
    const findingId = item.findingId
    const accepted = item.accepted

    if (!RuntimeType.isString(findingId) || findingId.length === 0 || !RuntimeType.isBoolean(accepted)) continue
    parsed.push({ findingId, accepted })
  }

  return parsed
}

const parseRebuttalIds = (input: JsonObject | undefined): ReadonlySet<string> => {
  if (input === undefined || !('rebuttals' in input) || !Array.isArray(input.rebuttals)) return new Set()
  const ids = new Set<string>()

  for (const item of input.rebuttals) {
    if (!RuntimeType.isJsonObject(item)) continue
    const findingId = item.findingId

    if (RuntimeType.isString(findingId) && findingId.length > 0) ids.add(findingId)
  }

  return ids
}

const seatFromStepKey = (stepKey: string): string | undefined =>
  seatedReviewKey.exec(stepKey)?.[1] ?? directReviewKey.exec(stepKey)?.[1]

type AttemptCandidate = {
  readonly id: string
  readonly stepKey: string
  readonly attempt: number
  readonly deferredName: string | null
  readonly launchJson: { readonly role?: string } | null
  readonly completedAt: Date | null
}

const roundOf = (deferredName: string | null): number =>
  deferredName === null ? 0 : (agentRoundOf(deferredName)?.round ?? 0)

const compareAttempts = (left: AttemptCandidate, right: AttemptCandidate) => {
  if (left.attempt !== right.attempt) return right.attempt - left.attempt
  const leftTime = left.completedAt?.getTime() ?? 0
  const rightTime = right.completedAt?.getTime() ?? 0

  if (leftTime !== rightTime) return rightTime - leftTime

  const leftRound = roundOf(left.deferredName)
  const rightRound = roundOf(right.deferredName)

  if (leftRound !== rightRound) return rightRound - leftRound

  return right.id.localeCompare(left.id)
}

const resolveDeliveringAttempt = (attempts: readonly AttemptCandidate[], seat: string): string | undefined => {
  const byStepKey = attempts.filter(attempt => seatFromStepKey(attempt.stepKey) === seat)

  if (byStepKey.length > 0) return byStepKey.toSorted(compareAttempts)[0]?.id
  const byRole = attempts.filter(attempt => attempt.launchJson?.role === seat)

  return byRole.toSorted(compareAttempts)[0]?.id
}

export const rootContinuationRunId = (
  tx: Pick<Transaction, 'select'>,
  run: Pick<typeof runs.$inferSelect, 'id' | 'continuesRunId'>
) =>
  Effect.gen(function* () {
    const visited = new Set<string>([run.id])
    let currentId = run.id
    let nextId = run.continuesRunId

    for (let hop = 0; hop < maxContinuationHops && nextId !== null; hop++) {
      if (visited.has(nextId)) break
      visited.add(nextId)

      const [parent] = yield* tx
        .select({ id: runs.id, continuesRunId: runs.continuesRunId })
        .from(runs)
        .where(eq(runs.id, nextId))
        .limit(1)

      if (parent === undefined) break
      currentId = parent.id
      nextId = parent.continuesRunId
    }

    return currentId
  })

/**
 * Indexes a completed Review Run's findings into `review_findings`: new findings start `open` (or `out_of_scope` when
 * kept apart under Out of scope) linked to the delivering `StepAttempt` for each raising seat; carried findings keep
 * their original record and raising attempts while follow-ups, accepted rebuttals, and out-of-scope moves update fate.
 */
export const indexReviewRunFindingsIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  outputJson: JsonValue,
  now: Date
) =>
  Effect.gen(function* () {
    if (run.role !== 'review') return

    const output = objectOf(outputJson)

    if (output === undefined) return

    const input = objectOf(run.inputJson)
    const findings = parseFindings(output.findings)
    const outOfScopeFindings = parseFindings(output.outOfScopeFindings)
    const followUps = parseFollowUps(output.followUps)
    const verdicts = parseVerdicts(output.verdicts)
    const rebuttedIds = parseRebuttalIds(input)

    const allIds = [
      ...new Set([
        ...findings.map(item => item.id),
        ...outOfScopeFindings.map(item => item.id),
        ...followUps.map(item => item.id),
        ...verdicts.map(item => item.findingId)
      ])
    ]

    const completedAttempts = yield* tx
      .select({
        id: stepAttempts.id,
        stepKey: stepAttempts.stepKey,
        attempt: stepAttempts.attempt,
        deferredName: stepAttempts.deferredName,
        launchJson: stepAttempts.launchJson,
        completedAt: stepAttempts.completedAt
      })
      .from(stepAttempts)
      .where(and(eq(stepAttempts.runId, run.id), eq(stepAttempts.status, 'completed')))

    const refusedActivities = yield* tx
      .select({ name: runJournalActivities.name })
      .from(runJournalActivities)
      .where(and(eq(runJournalActivities.runId, run.id), like(runJournalActivities.name, 'output_invalid/%')))

    const refusedRounds = new Set(
      refusedActivities.flatMap(activity => {
        const round = refusedRoundOf(activity.name)

        return round === undefined ? [] : [round]
      })
    )

    const acceptedAttempts = completedAttempts.filter(
      attempt => attempt.deferredName === null || !refusedRounds.has(attempt.deferredName)
    )

    if (allIds.length === 0) {
      for (const attempt of acceptedAttempts) {
        if (seatFromStepKey(attempt.stepKey) === undefined) continue
        yield* emitFindingRaisedSignalIn(tx, {
          workspaceId: run.workspaceId,
          teamId: run.teamId,
          attemptId: attempt.id,
          count: 0,
          at: now,
          source: run.id
        })
      }

      yield* pairCompletedSideAttemptsForReferenceRunIn(tx, { ...run, outputJson }, now)

      return
    }

    const requestedCrId =
      input !== undefined && RuntimeType.isString(input.changeRequestId) && input.changeRequestId.length > 0
        ? input.changeRequestId
        : undefined

    const [changeRequest] =
      requestedCrId === undefined
        ? []
        : yield* tx
            .select({ id: changeRequests.id })
            .from(changeRequests)
            .where(and(eq(changeRequests.id, requestedCrId), eq(changeRequests.workspaceId, run.workspaceId)))
            .limit(1)

    const changeRequestId = changeRequest?.id ?? null
    const reviewLineage = changeRequestId ?? (yield* rootContinuationRunId(tx, run))
    const nowIso = now.toISOString()

    const raisedByFor = (seats: readonly string[]): readonly string[] => [
      ...new Set(
        seats.flatMap(seat => {
          const attemptId = resolveDeliveringAttempt(acceptedAttempts, seat)

          return attemptId === undefined ? [] : [attemptId]
        })
      )
    ]

    const existingRows = yield* tx
      .select()
      .from(reviewFindings)
      .where(and(eq(reviewFindings.reviewLineage, reviewLineage), inArray(reviewFindings.findingId, allIds)))
      .orderBy(asc(reviewFindings.findingId))
      .for('update')

    const byId = new Map<string, ReviewFindingRow>(existingRows.map(row => [row.findingId, row]))
    const toInsert: (typeof reviewFindings.$inferInsert)[] = []
    const inScopeIds = new Set(findings.map(item => item.id))

    for (const finding of findings) {
      if (byId.has(finding.id)) continue
      const initialHistory: readonly ReviewFindingFateEntry[] = [{ fate: 'open', at: nowIso, source: run.id }]

      const row: typeof reviewFindings.$inferInsert = {
        reviewLineage,
        findingId: finding.id,
        workspaceId: run.workspaceId,
        reviewRunId: run.id,
        taskId: run.taskId,
        changeRequestId,
        raisedBy: [...raisedByFor(finding.seats)],
        seats: [...finding.seats],
        severity: finding.severity,
        blocking: finding.severity !== 'minor',
        fate: 'open',
        fateHistoryJson: initialHistory,
        createdAt: now,
        updatedAt: now
      }

      toInsert.push(row)
      byId.set(finding.id, {
        ...row,
        taskId: row.taskId ?? null,
        changeRequestId: row.changeRequestId ?? null,
        createdAt: now,
        updatedAt: now
      })
    }

    for (const finding of outOfScopeFindings) {
      if (inScopeIds.has(finding.id) || byId.has(finding.id)) continue
      const initialHistory: readonly ReviewFindingFateEntry[] = [{ fate: 'out_of_scope', at: nowIso, source: run.id }]

      const row: typeof reviewFindings.$inferInsert = {
        reviewLineage,
        findingId: finding.id,
        workspaceId: run.workspaceId,
        reviewRunId: run.id,
        taskId: run.taskId,
        changeRequestId,
        raisedBy: [...raisedByFor(finding.seats)],
        seats: [...finding.seats],
        severity: finding.severity,
        blocking: false,
        fate: 'out_of_scope',
        fateHistoryJson: initialHistory,
        createdAt: now,
        updatedAt: now
      }

      toInsert.push(row)
      byId.set(finding.id, {
        ...row,
        taskId: row.taskId ?? null,
        changeRequestId: row.changeRequestId ?? null,
        createdAt: now,
        updatedAt: now
      })
    }

    const insertedRows =
      toInsert.length > 0 ? yield* tx.insert(reviewFindings).values(toInsert).onConflictDoNothing().returning() : []

    const raisedCounts = new Map<string, number>()

    for (const inserted of insertedRows) {
      yield* emitFindingFateSignalsIn(tx, inserted, inserted.fate, now, run.id, run.teamId)

      for (const attemptId of new Set(inserted.raisedBy))
        raisedCounts.set(attemptId, (raisedCounts.get(attemptId) ?? 0) + 1)
    }

    const raisedAttemptIds = new Set<string>(raisedCounts.keys())

    for (const attempt of acceptedAttempts) {
      if (seatFromStepKey(attempt.stepKey) !== undefined) raisedAttemptIds.add(attempt.id)
    }

    for (const attemptId of raisedAttemptIds) {
      yield* emitFindingRaisedSignalIn(tx, {
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        attemptId,
        count: raisedCounts.get(attemptId) ?? 0,
        at: now,
        source: run.id
      })
    }

    const updates = new Map<
      string,
      { readonly fate: ReviewFindingFate; readonly entries: readonly ReviewFindingFateEntry[] }
    >()

    const setFate = (findingId: string, nextFate: ReviewFindingFate) => {
      const current = byId.get(findingId)

      if (current === undefined) return
      const pending = updates.get(findingId)
      const currentFate = pending?.fate ?? current.fate

      if (!isOpenFate(currentFate) || currentFate === nextFate) return
      updates.set(findingId, {
        fate: nextFate,
        entries: [...(pending?.entries ?? []), { fate: nextFate, at: nowIso, source: run.id }]
      })
    }

    for (const followUp of followUps) setFate(followUp.id, followUp.status)

    const verdictsByFinding = new Map<string, boolean[]>()

    for (const verdict of verdicts) {
      const existing = verdictsByFinding.get(verdict.findingId) ?? []
      existing.push(verdict.accepted)
      verdictsByFinding.set(verdict.findingId, existing)
    }

    for (const [findingId, outcomes] of verdictsByFinding) {
      if (!rebuttedIds.has(findingId)) continue

      if (outcomes.length > 0 && outcomes.every(Boolean)) setFate(findingId, 'dismissed')
    }

    for (const finding of outOfScopeFindings) setFate(finding.id, 'out_of_scope')

    for (const [findingId, change] of updates) {
      const updatedRows = yield* tx
        .update(reviewFindings)
        .set({
          fate: change.fate,
          fateHistoryJson: sql`${reviewFindings.fateHistoryJson} || ${encodeJsonStringSync(change.entries)}::jsonb`,
          updatedAt: now
        })
        .where(
          and(
            eq(reviewFindings.reviewLineage, reviewLineage),
            eq(reviewFindings.findingId, findingId),
            inArray(reviewFindings.fate, [...ReviewFindingOpenFates])
          )
        )
        .returning()

      for (const updated of updatedRows)
        yield* emitFindingFateSignalsIn(tx, updated, updated.fate, now, run.id, run.teamId)
    }

    yield* pairCompletedSideAttemptsForReferenceRunIn(tx, { ...run, outputJson }, now)
  })

/**
 * Settles every open (`open`, `changed`, `still_there`) Review finding on a ChangeRequest when it merges
 * (`merged_unfixed`) or closes unmerged (`abandoned`). `fixed`, `dismissed`, and `out_of_scope` stay unchanged.
 */
export const settleChangeRequestFindingsIn = (
  tx: Transaction,
  input: {
    readonly changeRequestId: string
    readonly outcome: 'merged' | 'closed'
    readonly source: string
    readonly now: Date
  }
) =>
  Effect.gen(function* () {
    const nextFate: ReviewFindingFate = input.outcome === 'merged' ? 'merged_unfixed' : 'abandoned'
    const entry: ReviewFindingFateEntry = { fate: nextFate, at: input.now.toISOString(), source: input.source }

    const updatedRows = yield* tx
      .update(reviewFindings)
      .set({
        fate: nextFate,
        fateHistoryJson: sql`${reviewFindings.fateHistoryJson} || ${encodeJsonStringSync([entry])}::jsonb`,
        updatedAt: input.now
      })
      .where(
        and(
          eq(reviewFindings.reviewLineage, input.changeRequestId),
          inArray(reviewFindings.fate, [...ReviewFindingOpenFates])
        )
      )
      .returning()

    for (const updated of updatedRows) yield* emitFindingFateSignalsIn(tx, updated, nextFate, input.now, input.source)

    return updatedRows
  })

const FindingsCursorSchema = Schema.Struct({
  reviewLineage: Schema.String,
  findingId: Schema.String
})

const FindingsCursorJson = Schema.fromJsonString(FindingsCursorSchema)

const encodeCursor = (cursor: typeof FindingsCursorSchema.Type): string =>
  Buffer.from(encodeJsonStringSync(cursor), 'utf8').toString('base64url')

const invalidCursor = () => new ApplicationError('invalid_cursor', 'The cursor is invalid')

const decodeCursor = (
  token: string | undefined
): Effect.Effect<typeof FindingsCursorSchema.Type | undefined, ApplicationError> => {
  if (token === undefined) return Effect.undefined
  const raw = Buffer.from(token, 'base64url')

  if (raw.toString('base64url') !== token) return Effect.fail(invalidCursor())

  return Effect.fromOption(Schema.decodeOption(FindingsCursorJson)(raw.toString('utf8'))).pipe(
    Effect.mapError(invalidCursor)
  )
}

export const listReviewFindings = (
  db: KitmanDbValue | Transaction,
  input: {
    readonly workspaceId: string
    readonly runId?: string
    readonly changeRequestId?: string
    readonly cursor?: string
    readonly limit?: number
    readonly reader: TeamReaderValue | undefined
  }
) =>
  Effect.gen(function* () {
    const limit = Math.min(Math.max(input.limit ?? defaultLimit, 1), maxLimit)
    const after = yield* decodeCursor(input.cursor)

    const afterCondition =
      after === undefined
        ? undefined
        : or(
            gt(reviewFindings.reviewLineage, after.reviewLineage),
            and(eq(reviewFindings.reviewLineage, after.reviewLineage), gt(reviewFindings.findingId, after.findingId))
          )

    const rows =
      input.runId !== undefined
        ? yield* db
            .select({ finding: reviewFindings })
            .from(reviewFindings)
            .innerJoin(runs, eq(runs.id, reviewFindings.reviewRunId))
            .where(
              and(
                eq(reviewFindings.workspaceId, input.workspaceId),
                eq(reviewFindings.reviewRunId, input.runId),
                readableRun(input.reader),
                afterCondition
              )
            )
            .orderBy(asc(reviewFindings.reviewLineage), asc(reviewFindings.findingId))
            .limit(limit + 1)
        : input.changeRequestId !== undefined
          ? yield* db
              .select({ finding: reviewFindings })
              .from(reviewFindings)
              .innerJoin(runs, eq(runs.id, reviewFindings.reviewRunId))
              .where(
                and(
                  eq(reviewFindings.workspaceId, input.workspaceId),
                  eq(reviewFindings.changeRequestId, input.changeRequestId),
                  readableRun(input.reader),
                  afterCondition
                )
              )
              .orderBy(asc(reviewFindings.reviewLineage), asc(reviewFindings.findingId))
              .limit(limit + 1)
          : []

    const page = rows.slice(0, limit)
    const last = page.at(-1)?.finding

    return {
      items: page.map(row => toReviewFinding(row.finding)),
      ...(rows.length > limit && last !== undefined
        ? { nextCursor: encodeCursor({ reviewLineage: last.reviewLineage, findingId: last.findingId }) }
        : undefined)
    } satisfies ReviewFindingList
  })
