import { decodeJournalExit, SimilarInput, SimilarResult, type SimilarItem } from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import { runJournalActivities, runs } from '@kitman/db'
import { TeamReader } from '@kitman/db/team-reader'
import { and, desc, eq, like } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { actsForOf } from '../cited-proposals'
import { KitmanDb, type KitmanDbValue } from '../db'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { type ProgramLease, type StoreContext, requireLease } from './shared'

const decodeSimilarResultOption = Schema.decodeUnknownOption(SimilarResult)

const decodeSimilarInput = Schema.decodeUnknownEffect(SimilarInput)

/** The journal activity name for a `similar(stepName, input)` host Step. Matches `SimilarStep.journalName`. */
export const similarJournalName = (stepName: string) => `similar/${stepName}`

/** Decodes a journaled `similar` activity Exit JSON back to a `SimilarResult` page, or `undefined` if not a successful page. */
const decodeJournaledSimilarResult = (exitJson: JsonValue): SimilarResult | undefined => {
  const decoded = Effect.runSync(Effect.option(decodeJournalExit(exitJson)))

  if (Option.isNone(decoded) || Exit.isFailure(decoded.value)) return undefined

  return Option.getOrUndefined(decodeSimilarResultOption(decoded.value.value))
}

/** Reads the journaled `SimilarResult` page for `(runId, stepName)`, or `undefined` if none is recorded. */
export const readJournaledSimilarResult = (
  db: KitmanDbValue | Transaction,
  runId: string,
  stepName: string
): Effect.Effect<SimilarResult | undefined, Error> =>
  db
    .select({ exitJson: runJournalActivities.exitJson })
    .from(runJournalActivities)
    .where(and(eq(runJournalActivities.runId, runId), eq(runJournalActivities.name, similarJournalName(stepName))))
    .orderBy(desc(runJournalActivities.attempt))
    .limit(1)
    .pipe(Effect.map(([entry]) => (entry === undefined ? undefined : decodeJournaledSimilarResult(entry.exitJson))))

/** Reads the ranked references returned by a journaled `similar` step of `runId`; empty for any other Run or missing step. */
export const readJournaledSimilarRefs = (
  db: KitmanDbValue | Transaction,
  runId: string,
  stepName: string
): Effect.Effect<readonly SimilarItem[], Error> =>
  readJournaledSimilarResult(db, runId, stepName).pipe(Effect.map(result => result?.items ?? []))

const similarJournalPrefix = 'similar/'

/** Reads the distinct step names of all journaled `similar` steps for `runId`. */
export const readJournaledSimilarStepNames = (
  db: KitmanDbValue | Transaction,
  runId: string
): Effect.Effect<readonly string[], Error> =>
  db
    .select({ name: runJournalActivities.name })
    .from(runJournalActivities)
    .where(and(eq(runJournalActivities.runId, runId), like(runJournalActivities.name, `${similarJournalPrefix}%`)))
    .pipe(Effect.map(rows => [...new Set(rows.map(row => row.name.slice(similarJournalPrefix.length)))]))

/**
 * Internal reader returning the ranked references a named `similar()` step of `runId` journaled.
 * Returns `[]` when the step was not journaled for that Run (including steps belonging to another Run).
 */
export const journaledSimilarRefs = (
  runId: string,
  stepName: string
): Effect.Effect<readonly SimilarItem[], Error, KitmanDb> =>
  Effect.flatMap(KitmanDb, db => readJournaledSimilarRefs(db, runId, stepName))

export interface SimilarStore {
  /**
   * Executes `similar()` under the Run's actor and `TeamReader`, fenced by the Run's orchestration lease.
   * Replays the journaled page from `run_journal_activities` without calling `similar()` again when already recorded.
   */
  readonly similar: (
    lease: ProgramLease,
    request: { readonly step: string; readonly input: SimilarInput }
  ) => Effect.Effect<SimilarResult, Error>
  /** Returns the journaled references of `(runId, stepName)`, or `[]` if not recorded for that Run. */
  readonly journaledSimilarRefs: (runId: string, stepName: string) => Effect.Effect<readonly SimilarItem[], Error>
}

export const similarStore = ({ db, similarService }: StoreContext): SimilarStore => ({
  similar: (lease, { step, input }) =>
    Effect.gen(function* () {
      // Fence by lease and check the journal in a short transaction so no row lock is held across similar().
      const { run, replayed } = yield* db.transaction(tx =>
        Effect.gen(function* () {
          const unit = yield* requireLease(tx, lease)
          const [found] = yield* tx.select().from(runs).where(eq(runs.id, unit.runId)).limit(1)

          if (found === undefined) return yield* new ApplicationNotFoundError('Run not found')

          return {
            run: found,
            replayed: yield* readJournaledSimilarResult(tx, found.id, step)
          }
        })
      )

      if (replayed !== undefined) return replayed

      const validated = yield* decodeSimilarInput(input).pipe(
        Effect.mapError(
          error => new ApplicationError('invalid_similar_input', `Invalid similar() request: ${error.message}`)
        )
      )

      if (similarService === undefined) {
        return yield* new ApplicationError('similar_unavailable', 'Similar search is not available')
      }

      const actsFor = yield* actsForOf(run)

      return yield* similarService
        .find({
          workspaceId: run.workspaceId,
          actor: {
            actorType: 'delegated_agent',
            actorId: `run:${run.id}`,
            delegatedByUserId: actsFor
          },
          ...validated
        })
        .pipe(Effect.provideService(TeamReader, { person: actsFor }))
    }),
  journaledSimilarRefs: (runId, stepName) => readJournaledSimilarRefs(db, runId, stepName)
})
