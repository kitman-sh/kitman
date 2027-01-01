import { createId } from '@kitman/core'
import { runJudgements, runs } from '@kitman/db'
import { recordOrSupersedeSignalIn } from '@kitman/db/signals'
import type { JsonValue } from '@kitman/core/runtime-type'
import { asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { JudgementStore, type JudgementRecord } from '../application/ports'
import { JudgementReading } from '../domain/judgement'
import type { Queryable } from './intent-store'

const decodeReading = Schema.decodeUnknownEffect(JudgementReading)

const encodeReading = Schema.encodeEffect(JudgementReading)

const judgementOf = (row: typeof runJudgements.$inferSelect) =>
  Effect.gen(function* () {
    const reading = row.readingJson === null ? undefined : yield* Effect.orDie(decodeReading(row.readingJson))

    return {
      id: row.id,
      runId: row.runId,
      final: row.final,
      status: row.status,
      ...(row.stepAttemptId === null ? undefined : { stepAttemptId: row.stepAttemptId }),
      ...(row.boundaryStepAttemptId === null ? undefined : { boundaryStepAttemptId: row.boundaryStepAttemptId }),
      ...(row.intentVersion === null ? undefined : { intentVersion: row.intentVersion }),
      ...(reading === undefined ? undefined : { reading }),
      ...(row.skipReason === null ? undefined : { skipReason: row.skipReason }),
      createdAt: row.createdAt,
      ...(row.settledAt === null ? undefined : { settledAt: row.settledAt })
    } satisfies JudgementRecord
  })

/** Judgements and Alignment in Postgres, through `db`, which may be the transaction that records the cause. */
export const judgementStoreOn = (db: Queryable) =>
  Layer.succeed(JudgementStore)({
    list: runId =>
      Effect.flatMap(
        db
          .select()
          .from(runJudgements)
          .where(eq(runJudgements.runId, runId))
          .orderBy(asc(runJudgements.createdAt), asc(runJudgements.id)),
        rows => Effect.forEach(rows, judgementOf)
      ),
    insert: judgement =>
      Effect.flatMap(
        db
          .insert(runJudgements)
          .values({ id: createId(), ...judgement })
          .onConflictDoNothing()
          .returning(),
        ([row]) => (row === undefined ? Effect.undefined : judgementOf(row))
      ),
    save: judgement =>
      Effect.gen(function* () {
        const readingJson: JsonValue | null =
          judgement.reading === undefined ? null : yield* Effect.orDie(encodeReading(judgement.reading))

        yield* db
          .update(runJudgements)
          .set({
            final: judgement.final,
            status: judgement.status,
            stepAttemptId: judgement.stepAttemptId ?? null,
            boundaryStepAttemptId: judgement.boundaryStepAttemptId ?? null,
            intentVersion: judgement.intentVersion ?? null,
            readingJson,
            skipReason: judgement.skipReason ?? null,
            settledAt: judgement.settledAt ?? null
          })
          .where(eq(runJudgements.id, judgement.id))
      }),
    saveAlignment: (runId, alignment) =>
      db
        .update(runs)
        .set({
          alignmentJson: { ...alignment, reasons: [...alignment.reasons], judgedAt: alignment.judgedAt.toISOString() },
          updatedAt: alignment.judgedAt
        })
        .where(eq(runs.id, runId))
        .returning({ workspaceId: runs.workspaceId, teamId: runs.teamId })
        .pipe(
          Effect.flatMap(([updated]) =>
            updated === undefined
              ? Effect.void
              : recordOrSupersedeSignalIn(db, {
                  workspaceId: updated.workspaceId,
                  teamId: updated.teamId,
                  subjectKind: 'run',
                  subjectId: runId,
                  name: 'alignment.verdict',
                  value: { kind: 'enum', value: alignment.verdict },
                  at: alignment.judgedAt,
                  source: 'alignment.judged',
                  key: runId
                }).pipe(Effect.asVoid)
          )
        )
  })
