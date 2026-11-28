import { driftReportResolutions, driftReports, runBoundaries, runs } from '@kitman/db'
import type { JsonValue } from '@kitman/core/runtime-type'
import { and, asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { DriftStore, type Boundary } from '../application/ports'
import { ConstraintKind, ConstraintSeverity } from '../domain/intent'
import { DriftStatus, Evidence, type DriftReport } from '../domain/drift'
import type { Queryable } from './intent-store'

const decodeEvidence = Schema.decodeUnknownEffect(Evidence)

const encodeEvidence = Schema.encodeEffect(Evidence)

const decodeKind = Schema.decodeUnknownEffect(ConstraintKind)

const decodeSeverity = Schema.decodeUnknownEffect(ConstraintSeverity)

const decodeStatus = Schema.decodeUnknownEffect(DriftStatus)

const boundaryOf = (row: typeof runBoundaries.$inferSelect) =>
  Effect.gen(function* () {
    const evidence = row.evidenceJson === null ? undefined : yield* Effect.orDie(decodeEvidence(row.evidenceJson))

    return {
      runId: row.runId,
      stepAttemptId: row.stepAttemptId,
      stepKey: row.stepKey,
      ...(row.intentVersion === null ? undefined : { intentVersion: row.intentVersion }),
      ...(evidence === undefined ? undefined : { evidence }),
      ...(row.uncheckedReason === null ? undefined : { uncheckedReason: row.uncheckedReason }),
      at: row.createdAt
    } satisfies Boundary
  })

const resolutionOf = (row: typeof driftReportResolutions.$inferSelect) =>
  Effect.map(Effect.orDie(decodeStatus(row.status)), status => ({
    status,
    intentVersion: row.intentVersion,
    at: row.at,
    ...(row.reason === null ? undefined : { reason: row.reason }),
    ...(row.actorType === null || row.actorId === null
      ? undefined
      : { actor: { actorType: row.actorType, actorId: row.actorId } })
  }))

/** Boundaries and Drift Reports in Postgres, through `db`, which may be the transaction that records the cause. */
export const driftStoreOn = (db: Queryable) =>
  Layer.succeed(DriftStore)({
    recordBoundary: boundary =>
      Effect.gen(function* () {
        const evidenceJson: JsonValue | null =
          boundary.evidence === undefined ? null : yield* Effect.orDie(encodeEvidence(boundary.evidence))

        const inserted = yield* db
          .insert(runBoundaries)
          .values({
            stepAttemptId: boundary.stepAttemptId,
            runId: boundary.runId,
            stepKey: boundary.stepKey,
            intentVersion: boundary.intentVersion ?? null,
            evidenceJson,
            uncheckedReason: boundary.uncheckedReason ?? null,
            createdAt: boundary.at
          })
          .onConflictDoNothing()
          .returning({ stepAttemptId: runBoundaries.stepAttemptId })

        return inserted.length === 1
      }),
    boundaries: runId =>
      Effect.flatMap(
        db.select().from(runBoundaries).where(eq(runBoundaries.runId, runId)).orderBy(asc(runBoundaries.createdAt)),
        rows => Effect.forEach(rows, boundaryOf)
      ),
    reports: runId =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(driftReports)
          .where(eq(driftReports.runId, runId))
          .orderBy(asc(driftReports.createdAt))

        const resolutions = yield* db
          .select()
          .from(driftReportResolutions)
          .where(eq(driftReportResolutions.runId, runId))
          .orderBy(asc(driftReportResolutions.sequence))

        return yield* Effect.forEach(rows, row =>
          Effect.gen(function* () {
            return {
              constraintId: row.constraintId,
              constraintText: row.constraintText,
              kind: yield* Effect.orDie(decodeKind(row.kind)),
              severity: yield* Effect.orDie(decodeSeverity(row.severity)),
              intentVersion: row.intentVersion,
              citedPaths: row.citedPathsJson,
              truncated: row.truncated,
              status: yield* Effect.orDie(decodeStatus(row.status)),
              history: yield* Effect.forEach(
                resolutions.filter(resolution => resolution.constraintId === row.constraintId),
                resolutionOf
              )
            } satisfies DriftReport
          })
        )
      }),
    save: (runId, report) =>
      Effect.gen(function* () {
        const state = {
          constraintText: report.constraintText,
          kind: report.kind,
          severity: report.severity,
          intentVersion: report.intentVersion,
          citedPathsJson: report.citedPaths,
          truncated: report.truncated,
          status: report.status
        }

        yield* db
          .insert(driftReports)
          .values({
            runId,
            workspaceId: sql`(select ${runs.workspaceId} from ${runs} where ${runs.id} = ${runId})`,
            constraintId: report.constraintId,
            ...state,
            ...(report.history[0] === undefined ? undefined : { createdAt: report.history[0].at })
          })
          .onConflictDoUpdate({ target: [driftReports.runId, driftReports.constraintId], set: state })

        const stored = yield* db
          .select({ sequence: driftReportResolutions.sequence })
          .from(driftReportResolutions)
          .where(
            and(eq(driftReportResolutions.runId, runId), eq(driftReportResolutions.constraintId, report.constraintId))
          )

        const added = report.history.slice(stored.length)

        if (added.length > 0)
          yield* db
            .insert(driftReportResolutions)
            .values(
              added.map((entry, index) => ({
                runId,
                constraintId: report.constraintId,
                sequence: stored.length + index,
                status: entry.status,
                intentVersion: entry.intentVersion,
                reason: entry.reason ?? null,
                actorType: entry.actor?.actorType ?? null,
                actorId: entry.actor?.actorId ?? null,
                at: entry.at
              }))
            )
            .onConflictDoNothing()
      })
  })
