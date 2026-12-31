import {
  decodeJournalExit,
  SuggestRelationsRequest,
  SuggestRelationsResult,
  type SuggestRelationResultEntry
} from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import { runJournalActivities, runs, tasks } from '@kitman/db'
import { and, desc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from '../db'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { upsertRelationSuggestionIn } from '../relation-suggestions'
import { type ProgramLease, type StoreContext, requireLease } from './shared'
import { readJournaledSimilarRefs, readJournaledSimilarStepNames } from './similar'

const decodeSuggestRelationsResultOption = Schema.decodeUnknownOption(SuggestRelationsResult)

const decodeSuggestRelationsRequest = Schema.decodeUnknownEffect(SuggestRelationsRequest)

/** The journal activity name for a `suggestRelations(name, { taskId, suggestions })` host Step. Matches `SuggestRelationsStep.journalName`. */
export const suggestRelationsJournalName = (stepName: string) => `suggest_relations/${stepName}`

/** Decodes a journaled `suggest_relations` activity Exit JSON back to a `SuggestRelationsResult`, or `undefined` if not a successful result. */
const decodeJournaledSuggestRelationsResult = (exitJson: JsonValue): SuggestRelationsResult | undefined => {
  const decoded = Effect.runSync(Effect.option(decodeJournalExit(exitJson)))

  if (Option.isNone(decoded) || Exit.isFailure(decoded.value)) return undefined

  return Option.getOrUndefined(decodeSuggestRelationsResultOption(decoded.value.value))
}

/** Reads the journaled `SuggestRelationsResult` for `(runId, stepName)`, or `undefined` if none is recorded. */
export const readJournaledSuggestRelationsResult = (
  db: KitmanDbValue | Transaction,
  runId: string,
  stepName: string
): Effect.Effect<SuggestRelationsResult | undefined, Error> =>
  db
    .select({ exitJson: runJournalActivities.exitJson })
    .from(runJournalActivities)
    .where(
      and(eq(runJournalActivities.runId, runId), eq(runJournalActivities.name, suggestRelationsJournalName(stepName)))
    )
    .orderBy(desc(runJournalActivities.attempt))
    .limit(1)
    .pipe(
      Effect.map(([entry]) => (entry === undefined ? undefined : decodeJournaledSuggestRelationsResult(entry.exitJson)))
    )

const readAllowedTaskSimilarRefs = (
  db: KitmanDbValue | Transaction,
  runId: string
): Effect.Effect<ReadonlySet<string>, Error> =>
  Effect.gen(function* () {
    const stepNames = yield* readJournaledSimilarStepNames(db, runId)
    const allowed = new Set<string>()

    for (const name of stepNames) {
      const items = yield* readJournaledSimilarRefs(db, runId, name)

      for (const item of items) {
        if (item.kind === 'task') allowed.add(item.id)
      }
    }

    return allowed
  })

export interface SuggestRelationsStore {
  /**
   * Upserts `relation_suggestions` rows (`source: 'run'`, `run_id`, `step`) for candidate Tasks returned by a
   * `similar` step of the same Run, fenced by the Run's orchestration lease.
   * Refuses any candidate missing from the Run's journaled `similar` task references.
   * Replays the journaled result from `run_journal_activities` without writing again when already recorded.
   */
  readonly suggestRelations: (
    lease: ProgramLease,
    request: { readonly step: string; readonly input: SuggestRelationsRequest }
  ) => Effect.Effect<SuggestRelationsResult, Error>
}

export interface SuggestRelationsStoreOptions {
  readonly upsert?: typeof upsertRelationSuggestionIn | undefined
}

export const suggestRelationsStore = (
  { db }: StoreContext,
  options?: SuggestRelationsStoreOptions
): SuggestRelationsStore => {
  const upsert = options?.upsert ?? upsertRelationSuggestionIn

  return {
    suggestRelations: (lease, { step, input }) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const unit = yield* requireLease(tx, lease)
          const [run] = yield* tx.select().from(runs).where(eq(runs.id, unit.runId)).limit(1)

          if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

          const replayed = yield* readJournaledSuggestRelationsResult(tx, run.id, step)

          if (replayed !== undefined) return replayed

          const validated = yield* decodeSuggestRelationsRequest(input).pipe(
            Effect.mapError(
              error => new ApplicationError('step_refused', `Invalid suggestRelations() request: ${error.message}`)
            )
          )

          if (validated.suggestions.length === 0) return { suggestions: [] }

          const [taskRow] = yield* tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.id, validated.taskId), eq(tasks.workspaceId, run.workspaceId)))
            .limit(1)

          if (taskRow === undefined) {
            return yield* new ApplicationError(
              'step_refused',
              `Task "${validated.taskId}" was not found in this Workspace`
            )
          }

          const allowed = yield* readAllowedTaskSimilarRefs(tx, run.id)
          const uniqueCandidateIds: string[] = []
          const seenCandidates = new Set<string>()

          for (const entry of validated.suggestions) {
            if (seenCandidates.has(entry.candidateTaskId)) {
              return yield* new ApplicationError(
                'step_refused',
                `Duplicate candidate Task "${entry.candidateTaskId}" in suggestRelations() request`
              )
            }

            seenCandidates.add(entry.candidateTaskId)
            uniqueCandidateIds.push(entry.candidateTaskId)

            if (!allowed.has(entry.candidateTaskId)) {
              return yield* new ApplicationError(
                'step_refused',
                `Candidate Task "${entry.candidateTaskId}" was not returned by a task similar() step of this Run`
              )
            }

            if (entry.candidateTaskId === validated.taskId) {
              return yield* new ApplicationError(
                'invalid_relation_suggestion',
                'A Task cannot be suggested as a duplicate of itself.'
              )
            }
          }

          const workspaceCandidates = yield* tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(inArray(tasks.id, uniqueCandidateIds), eq(tasks.workspaceId, run.workspaceId)))

          const knownInWorkspace = new Set(workspaceCandidates.map(row => row.id))

          for (const candidateId of uniqueCandidateIds) {
            if (!knownInWorkspace.has(candidateId)) {
              return yield* new ApplicationError(
                'step_refused',
                `Candidate Task "${candidateId}" was not found in this Workspace`
              )
            }
          }

          const stored: SuggestRelationResultEntry[] = []

          for (const entry of validated.suggestions) {
            const record = yield* upsert(tx, {
              workspaceId: run.workspaceId,
              taskId: validated.taskId,
              candidateTaskId: entry.candidateTaskId,
              source: 'run',
              runId: run.id,
              step,
              verdict: entry.verdict,
              reason: entry.reason
            })

            stored.push({
              candidateTaskId: record.candidateTaskId,
              verdict: record.verdict,
              reason: record.reason,
              state: record.state
            })
          }

          return { suggestions: stored }
        })
      )
  }
}
