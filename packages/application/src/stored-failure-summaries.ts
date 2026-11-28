import { ClaimResult, JournalChildFailed, JournalStepFailed, safeFailureSummary } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import {
  resourceClaims,
  runJournalActivities,
  runJournalDeferreds,
  runSecretDeliveries,
  runs,
  runVerifications,
  stepAttempts
} from '@kitman/db'
import { and, asc, eq, gt, isNotNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { KitmanDb, type KitmanDbValue } from './db'
import { uncheckedFailureSummary } from './program-run/shared'
import { SecretStore } from './secret.store'

const pageSize = 500

const tables = [
  { table: runs, runId: runs.id, workspaceId: runs.workspaceId },
  { table: stepAttempts, runId: stepAttempts.runId, workspaceId: stepAttempts.workspaceId },
  { table: runVerifications, runId: runVerifications.runId, workspaceId: runVerifications.workspaceId }
] as const

type Redactor = (summary: string) => string

type Scope = { readonly workspaceId?: string }

const isJournalFailure = Schema.is(Schema.TaggedStruct('Failure', { cause: Schema.Array(Schema.Json) }))

const isJournalFail = Schema.is(Schema.TaggedStruct('Fail', { error: Schema.Json }))

const isStepFailed = Schema.is(JournalStepFailed)

const isChildFailed = Schema.is(JournalChildFailed)

const isReasonedFailure = (error: JsonObject) => isChildFailed(error) || isStepFailed(error)

const isClaimOutcome = Schema.is(Schema.TaggedStruct('Success', { value: ClaimResult }))

/** The same object when its reason needs no change, so a caller can tell an entry that needs no rewrite. */
const withReason = (value: JsonObject, redact: Redactor): JsonObject => {
  if (!RuntimeType.isString(value.reason)) return value

  const reason = redact(value.reason)

  return reason === value.reason ? value : { ...value, reason }
}

const sameItems = (left: readonly JsonValue[], right: readonly JsonValue[]) =>
  left.every((item, index) => item === right[index])

export type JournalRedactors = {
  /** The Run the entry belongs to, with its descendants, whose failure reasons reach it. */
  readonly run: Redactor
  readonly holder: (runId: string | undefined) => Redactor
}

const redactFailure = (failure: JsonValue, redactors: JournalRedactors): JsonValue => {
  if (!RuntimeType.isJsonObject(failure) || !isJournalFail(failure) || !RuntimeType.isJsonObject(failure.error))
    return failure

  const { error } = failure

  const redacted = isReasonedFailure(error) ? withReason(error, redactors.run) : error

  return redacted === error ? failure : { ...failure, error: redacted }
}

const redactClaimHolder = (claim: JsonObject, key: string, redactors: JournalRedactors): JsonObject => {
  const holder = claim[key]

  if (!RuntimeType.isJsonObject(holder)) return claim

  const redacted = withReason(holder, redactors.holder(RuntimeType.isString(holder.runId) ? holder.runId : undefined))

  return redacted === holder ? claim : { ...claim, [key]: redacted }
}

const isClaimDeferred = (name: string) => name.startsWith('claim/')

/**
 * A journaled exit with each failed Step's or Child Run's reason redacted. Returns `exit` itself when none needs a
 * change, and a success as it is: it is a program's own result.
 */
export const redactActivityExit = (exit: JsonValue, redactors: JournalRedactors): JsonValue => {
  if (!RuntimeType.isJsonObject(exit) || !isJournalFailure(exit)) return exit

  const cause = exit.cause.map(failure => redactFailure(failure, redactors))

  return sameItems(cause, exit.cause) ? exit : { ...exit, cause }
}

/** As {@link redactActivityExit}, and a claim deferred's kept holder's reason too. */
export const redactDeferredExit = (name: string, exit: JsonValue, redactors: JournalRedactors): JsonValue => {
  if (
    RuntimeType.isJsonObject(exit) &&
    isClaimDeferred(name) &&
    isClaimOutcome(exit) &&
    RuntimeType.isJsonObject(exit.value)
  ) {
    const claim = exit.value
    const redacted = redactClaimHolder(redactClaimHolder(claim, 'holder', redactors), 'takenOverFrom', redactors)

    return redacted === claim ? exit : { ...exit, value: redacted }
  }

  return redactActivityExit(exit, redactors)
}

/**
 * Each Run's redactor: the delivered Secret values of the Run and of every Run below it, then credentials. A failed
 * Child Run's reason is copied into its parent's, so a summary can hold a value only a descendant was given.
 */
const runRedactors = Effect.gen(function* () {
  const db = yield* KitmanDb
  const store = yield* SecretStore

  // Only a delivered Secret can have reached a Runner's output.
  const delivered = new Set(
    (yield* db.selectDistinct({ runId: runSecretDeliveries.runId }).from(runSecretDeliveries)).map(row => row.runId)
  )

  const childrenOf = new Map<string, string[]>()

  for (const edge of yield* db
    .select({ id: runs.id, parentRunId: runs.parentRunId })
    .from(runs)
    .where(isNotNull(runs.parentRunId)))
    if (edge.parentRunId !== null)
      childrenOf.set(edge.parentRunId, [...(childrenOf.get(edge.parentRunId) ?? []), edge.id])

  const subtree = (runId: string) => {
    const found = new Set([runId])

    for (const id of found) for (const child of childrenOf.get(id) ?? []) found.add(child)

    return [...found]
  }

  /** `undefined` for a Run whose Secrets could not be opened. */
  const secretsOf = new Map<string, Redactor | undefined>()
  const opened = new Map<string, Redactor>()

  const open = (runId: string | undefined) =>
    Effect.gen(function* () {
      if (runId === undefined || opened.has(runId)) return

      const sources = subtree(runId).filter(id => delivered.has(id))

      for (const id of sources)
        if (!secretsOf.has(id))
          secretsOf.set(
            id,
            yield* store.redactor(id).pipe(
              Effect.match({
                onFailure: () => undefined,
                onSuccess:
                  (redact): Redactor =>
                  summary =>
                    redact(summary)
              })
            )
          )

      const redactors = sources.flatMap(id => secretsOf.get(id) ?? [])

      opened.set(
        runId,
        redactors.length < sources.length
          ? () => uncheckedFailureSummary
          : summary => safeFailureSummary(redactors.reduce((text, redact) => redact(text), summary))
      )
    })

  /** Open the Run first; one not opened gets only credential redaction. */
  const of = (runId: string | undefined): Redactor =>
    (runId === undefined ? undefined : opened.get(runId)) ?? safeFailureSummary

  return { open, of }
})

type RunRedactors = Effect.Success<typeof runRedactors>

const redactSummaryColumns = (db: KitmanDbValue, redactors: RunRedactors, scope: Scope) =>
  Effect.gen(function* () {
    let rewritten = 0

    for (const { table, runId, workspaceId } of tables) {
      let after = ''

      for (;;) {
        const page = yield* db
          .select({ id: table.id, runId, failureSummary: table.failureSummary })
          .from(table)
          .where(
            and(
              isNotNull(table.failureSummary),
              gt(table.id, after),
              scope.workspaceId === undefined ? undefined : eq(workspaceId, scope.workspaceId)
            )
          )
          .orderBy(asc(table.id))
          .limit(pageSize)

        for (const row of page) {
          if (row.failureSummary === null) continue
          yield* redactors.open(row.runId)

          const redacted = redactors.of(row.runId)(row.failureSummary)

          if (redacted === row.failureSummary) continue

          const updated = yield* db
            .update(table)
            .set({ failureSummary: redacted })
            .where(and(eq(table.id, row.id), eq(table.failureSummary, row.failureSummary)))
            .returning({ id: table.id })

          rewritten += updated.length
        }

        const last = page.at(-1)

        if (last === undefined || page.length < pageSize) break
        after = last.id
      }
    }

    return rewritten
  })

/** A kept claim holds its holder's failure summary as it was when the holder settled. */
const redactKeptReasons = (db: KitmanDbValue, redactors: RunRedactors, scope: Scope) =>
  Effect.gen(function* () {
    let rewritten = 0

    const kept = yield* db
      .select({
        workspaceId: resourceClaims.workspaceId,
        resource: resourceClaims.resource,
        runId: resourceClaims.runId,
        keptReason: resourceClaims.keptReason
      })
      .from(resourceClaims)
      .where(
        and(
          isNotNull(resourceClaims.keptReason),
          scope.workspaceId === undefined ? undefined : eq(resourceClaims.workspaceId, scope.workspaceId)
        )
      )

    for (const claim of kept) {
      if (claim.keptReason === null) continue
      yield* redactors.open(claim.runId)

      const redacted = redactors.of(claim.runId)(claim.keptReason)

      if (redacted === claim.keptReason) continue

      const updated = yield* db
        .update(resourceClaims)
        .set({ keptReason: redacted })
        .where(
          and(
            eq(resourceClaims.workspaceId, claim.workspaceId),
            eq(resourceClaims.resource, claim.resource),
            eq(resourceClaims.keptReason, claim.keptReason)
          )
        )
        .returning({ runId: resourceClaims.runId })

      rewritten += updated.length
    }

    return rewritten
  })

const holderRunId = (name: string, exit: JsonValue): string | undefined => {
  if (!isClaimDeferred(name) || !isClaimOutcome(exit)) return

  const claim = exit.value

  return ('holder' in claim ? claim.holder : claim.takenOverFrom)?.runId
}

const mentionsReason = (exitJson: typeof runJournalDeferreds.exitJson | typeof runJournalActivities.exitJson) =>
  sql`${exitJson}::text like '%"reason"%'`

/** The journal keeps a copy of each failure reason a deferred resolved with, which the Runner reads back. */
const redactDeferredCopies = (db: KitmanDbValue, redactors: RunRedactors, scope: Scope) =>
  Effect.gen(function* () {
    let rewritten = 0
    let afterRun = ''
    let afterName = ''

    for (;;) {
      const page = yield* db
        .select({
          runId: runJournalDeferreds.runId,
          name: runJournalDeferreds.name,
          exitJson: runJournalDeferreds.exitJson
        })
        .from(runJournalDeferreds)
        .innerJoin(runs, eq(runs.id, runJournalDeferreds.runId))
        .where(
          and(
            mentionsReason(runJournalDeferreds.exitJson),
            or(
              gt(runJournalDeferreds.runId, afterRun),
              and(eq(runJournalDeferreds.runId, afterRun), gt(runJournalDeferreds.name, afterName))
            ),
            scope.workspaceId === undefined ? undefined : eq(runs.workspaceId, scope.workspaceId)
          )
        )
        .orderBy(asc(runJournalDeferreds.runId), asc(runJournalDeferreds.name))
        .limit(pageSize)

      for (const entry of page) {
        yield* redactors.open(entry.runId)
        yield* redactors.open(holderRunId(entry.name, entry.exitJson))

        const redacted = redactDeferredExit(entry.name, entry.exitJson, {
          run: redactors.of(entry.runId),
          holder: redactors.of
        })

        if (redacted === entry.exitJson) continue

        // A resumed Run deletes a failed deferred, and its retry may settle the name again meanwhile.
        const updated = yield* db
          .update(runJournalDeferreds)
          .set({ exitJson: redacted })
          .where(
            and(
              eq(runJournalDeferreds.runId, entry.runId),
              eq(runJournalDeferreds.name, entry.name),
              eq(runJournalDeferreds.exitJson, entry.exitJson)
            )
          )
          .returning({ name: runJournalDeferreds.name })

        rewritten += updated.length
      }

      const last = page.at(-1)

      if (last === undefined || page.length < pageSize) break
      afterRun = last.runId
      afterName = last.name
    }

    return rewritten
  })

/** An Activity that failed with a Step's or Child Run's failure keeps a copy of its reason. */
const redactActivityCopies = (db: KitmanDbValue, redactors: RunRedactors, scope: Scope) =>
  Effect.gen(function* () {
    let rewritten = 0
    let after = { runId: '', name: '', attempt: 0 }

    for (;;) {
      const page = yield* db
        .select({
          runId: runJournalActivities.runId,
          name: runJournalActivities.name,
          attempt: runJournalActivities.attempt,
          exitJson: runJournalActivities.exitJson
        })
        .from(runJournalActivities)
        .innerJoin(runs, eq(runs.id, runJournalActivities.runId))
        .where(
          and(
            mentionsReason(runJournalActivities.exitJson),
            sql`(${runJournalActivities.runId}, ${runJournalActivities.name}, ${runJournalActivities.attempt}) > (${after.runId}, ${after.name}, ${after.attempt})`,
            scope.workspaceId === undefined ? undefined : eq(runs.workspaceId, scope.workspaceId)
          )
        )
        .orderBy(asc(runJournalActivities.runId), asc(runJournalActivities.name), asc(runJournalActivities.attempt))
        .limit(pageSize)

      for (const entry of page) {
        yield* redactors.open(entry.runId)

        const redacted = redactActivityExit(entry.exitJson, {
          run: redactors.of(entry.runId),
          holder: redactors.of
        })

        if (redacted === entry.exitJson) continue

        const updated = yield* db
          .update(runJournalActivities)
          .set({ exitJson: redacted })
          .where(
            and(
              eq(runJournalActivities.runId, entry.runId),
              eq(runJournalActivities.name, entry.name),
              eq(runJournalActivities.attempt, entry.attempt),
              eq(runJournalActivities.exitJson, entry.exitJson)
            )
          )
          .returning({ name: runJournalActivities.name })

        rewritten += updated.length
      }

      const last = page.at(-1)

      if (last === undefined || page.length < pageSize) break
      after = last
    }

    return rewritten
  })

/**
 * Rewrites every stored failure summary, and each copy of one, as writes now store it: without the Run's delivered
 * Secret values or a credential. Rows stored before writes did this may hold either; returns how many it rewrote.
 */
export const redactStoredFailureSummaries = (scope: Scope = {}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const redactors = yield* runRedactors

    const summaries = yield* redactSummaryColumns(db, redactors, scope)
    const kept = yield* redactKeptReasons(db, redactors, scope)
    const deferreds = yield* redactDeferredCopies(db, redactors, scope)
    const activities = yield* redactActivityCopies(db, redactors, scope)

    return summaries + kept + deferreds + activities
  })
