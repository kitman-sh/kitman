import {
  decodeJournalExit,
  FindingFatesRequest,
  FindingFatesResult,
  type FindingFate,
  type FindingFateEntry
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { runArtifacts, runJournalActivities, runs } from '@kitman/db'
import {
  parseReviewFindingSourceId,
  REVIEW_FINDING_ARTIFACT_KIND,
  REVIEW_FINDING_SOURCE_TYPE
} from '@kitman/db/embeddings'
import { readableRun, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { actsForOf } from '../cited-proposals'
import type { KitmanDbValue } from '../db'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { type ProgramLease, type StoreContext, requireLease } from './shared'
import { readJournaledSimilarRefs, readJournaledSimilarStepNames } from './similar'

const decodeFindingFatesResultOption = Schema.decodeUnknownOption(FindingFatesResult)

const decodeFindingFatesRequest = Schema.decodeUnknownEffect(FindingFatesRequest)

/** The journal activity name for a `findingFates(name, { refs })` host Step. Matches `FindingFatesStep.journalName`. */
export const findingFatesJournalName = (stepName: string) => `finding_fates/${stepName}`

/** Decodes a journaled `finding_fates` activity Exit JSON back to a `FindingFatesResult`, or `undefined` if not a successful result. */
const decodeJournaledFindingFatesResult = (exitJson: JsonValue): FindingFatesResult | undefined => {
  const decoded = Effect.runSync(Effect.option(decodeJournalExit(exitJson)))

  if (Option.isNone(decoded) || Exit.isFailure(decoded.value)) return undefined

  return Option.getOrUndefined(decodeFindingFatesResultOption(decoded.value.value))
}

/** Reads the journaled `FindingFatesResult` for `(runId, stepName)`, or `undefined` if none is recorded. */
export const readJournaledFindingFatesResult = (
  db: KitmanDbValue | Transaction,
  runId: string,
  stepName: string
): Effect.Effect<FindingFatesResult | undefined, Error> =>
  db
    .select({ exitJson: runJournalActivities.exitJson })
    .from(runJournalActivities)
    .where(and(eq(runJournalActivities.runId, runId), eq(runJournalActivities.name, findingFatesJournalName(stepName))))
    .orderBy(desc(runJournalActivities.attempt))
    .limit(1)
    .pipe(
      Effect.map(([entry]) => (entry === undefined ? undefined : decodeJournaledFindingFatesResult(entry.exitJson)))
    )

const withdrawnIdsOf = (data: JsonValue | null): ReadonlySet<string> => {
  if (data === null || !RuntimeType.isJsonObject(data)) return new Set()
  const withdrawn = data.withdrawn

  if (!Array.isArray(withdrawn)) return new Set()

  const ids = new Set<string>()

  for (const entry of withdrawn) {
    if (!RuntimeType.isJsonObject(entry)) continue
    const findingId = entry.findingId

    if (RuntimeType.isString(findingId) && findingId.length > 0) ids.add(findingId)
  }

  return ids
}

const fixedFollowUpIdsOf = (data: JsonValue | null): ReadonlySet<string> => {
  if (data === null || !RuntimeType.isJsonObject(data)) return new Set()
  const followUps = data.followUps

  if (!Array.isArray(followUps)) return new Set()

  const ids = new Set<string>()

  for (const entry of followUps) {
    if (!RuntimeType.isJsonObject(entry)) continue
    const id = entry.id
    const status = entry.status

    if (RuntimeType.isString(id) && id.length > 0 && status === 'fixed') ids.add(id)
  }

  return ids
}

const findingIdsOf = (data: JsonValue | null): ReadonlySet<string> => {
  if (data === null || !RuntimeType.isJsonObject(data)) return new Set()
  const findings = data.findings

  if (!Array.isArray(findings)) return new Set()

  const ids = new Set<string>()

  for (const entry of findings) {
    if (!RuntimeType.isJsonObject(entry)) continue
    const id = entry.id

    if (RuntimeType.isString(id) && id.length > 0) ids.add(id)
  }

  return ids
}

const readAllowedReviewFindingRefs = (
  db: KitmanDbValue | Transaction,
  runId: string
): Effect.Effect<ReadonlySet<string>, Error> =>
  Effect.gen(function* () {
    const stepNames = yield* readJournaledSimilarStepNames(db, runId)
    const allowed = new Set<string>()

    for (const name of stepNames) {
      const items = yield* readJournaledSimilarRefs(db, runId, name)

      for (const item of items) {
        if (item.kind === REVIEW_FINDING_SOURCE_TYPE) allowed.add(item.id)
      }
    }

    return allowed
  })

/**
 * Computes the fate of each requested `review_finding` reference under `reader` by inspecting the `review-findings`
 * artifacts of the referenced artifact's lineage (`root_run_id`) in creation order.
 */
export const readFindingFates = (
  db: KitmanDbValue | Transaction,
  input: {
    readonly workspaceId: string
    readonly refs: readonly string[]
    readonly reader: TeamReaderValue
  }
): Effect.Effect<FindingFatesResult, Error> =>
  Effect.gen(function* () {
    const parsedRefs = input.refs.map(ref => ({ ref, parsed: parseReviewFindingSourceId(ref) }))

    const artifactIds = [
      ...new Set(parsedRefs.flatMap(({ parsed }) => (parsed === undefined ? [] : [parsed.artifactId])))
    ]

    const refArtifactRows =
      artifactIds.length === 0
        ? []
        : yield* db
            .select({ id: runArtifacts.id, rootRunId: runArtifacts.rootRunId })
            .from(runArtifacts)
            .innerJoin(runs, eq(runs.id, runArtifacts.runId))
            .where(
              and(
                inArray(runArtifacts.id, artifactIds),
                eq(runArtifacts.workspaceId, input.workspaceId),
                eq(runs.workspaceId, input.workspaceId),
                eq(runArtifacts.kind, REVIEW_FINDING_ARTIFACT_KIND),
                readableRun(input.reader)
              )
            )

    const refArtifactById = new Map(refArtifactRows.map(row => [row.id, row]))
    const rootRunIds = [...new Set(refArtifactRows.map(row => row.rootRunId))]

    const lineageByRootRun = new Map<string, { readonly id: string; readonly dataJson: JsonValue | null }[]>()

    if (rootRunIds.length > 0) {
      const allLineageRows = yield* db
        .select({ id: runArtifacts.id, rootRunId: runArtifacts.rootRunId, dataJson: runArtifacts.dataJson })
        .from(runArtifacts)
        .innerJoin(runs, eq(runs.id, runArtifacts.runId))
        .where(
          and(
            eq(runArtifacts.workspaceId, input.workspaceId),
            eq(runs.workspaceId, input.workspaceId),
            inArray(runArtifacts.rootRunId, rootRunIds),
            eq(runArtifacts.kind, REVIEW_FINDING_ARTIFACT_KIND),
            readableRun(input.reader)
          )
        )
        .orderBy(asc(runArtifacts.createdAt), asc(runArtifacts.id))

      for (const row of allLineageRows) {
        const group = lineageByRootRun.get(row.rootRunId)

        if (group === undefined) lineageByRootRun.set(row.rootRunId, [{ id: row.id, dataJson: row.dataJson }])
        else group.push({ id: row.id, dataJson: row.dataJson })
      }
    }

    const fates: FindingFateEntry[] = []

    for (const { ref, parsed } of parsedRefs) {
      if (parsed === undefined) {
        fates.push({ ref, fate: 'not-found' })
        continue
      }

      const refArtifact = refArtifactById.get(parsed.artifactId)

      if (refArtifact === undefined) {
        fates.push({ ref, fate: 'not-found' })
        continue
      }

      const lineageRows = lineageByRootRun.get(refArtifact.rootRunId) ?? []

      const refIndex = lineageRows.findIndex(row => row.id === refArtifact.id)

      if (refIndex === -1) {
        fates.push({ ref, fate: 'not-found' })
        continue
      }

      const laterRows = lineageRows.slice(refIndex + 1)
      const latestRow = lineageRows.at(-1)
      let fate: FindingFate = 'unknown'

      if (laterRows.some(row => withdrawnIdsOf(row.dataJson).has(parsed.findingId))) {
        fate = 'dismissed'
      } else if (laterRows.some(row => fixedFollowUpIdsOf(row.dataJson).has(parsed.findingId))) {
        fate = 'fixed'
      } else if (latestRow !== undefined && findingIdsOf(latestRow.dataJson).has(parsed.findingId)) {
        fate = 'open'
      }

      fates.push({ ref, fate })
    }

    return { fates }
  })

export interface FindingFatesStore {
  /**
   * Resolves fates for `review_finding` references returned by a `similar` step of the same Run,
   * fenced by the Run's orchestration lease and replayed from the journal without re-reading artifacts.
   */
  readonly findingFates: (
    lease: ProgramLease,
    request: { readonly step: string; readonly input: FindingFatesRequest }
  ) => Effect.Effect<FindingFatesResult, Error>
}

export interface FindingFatesStoreOptions {
  readonly readFates?: typeof readFindingFates | undefined
}

export const findingFatesStore = ({ db }: StoreContext, options?: FindingFatesStoreOptions): FindingFatesStore => {
  const readFates = options?.readFates ?? readFindingFates

  return {
    findingFates: (lease, { step, input }) =>
      Effect.gen(function* () {
        const { run, replayed } = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const unit = yield* requireLease(tx, lease)
            const [found] = yield* tx.select().from(runs).where(eq(runs.id, unit.runId)).limit(1)

            if (found === undefined) return yield* new ApplicationNotFoundError('Run not found')

            return {
              run: found,
              replayed: yield* readJournaledFindingFatesResult(tx, found.id, step)
            }
          })
        )

        if (replayed !== undefined) return replayed

        const validated = yield* decodeFindingFatesRequest(input).pipe(
          Effect.mapError(
            error => new ApplicationError('step_refused', `Invalid findingFates() request: ${error.message}`)
          )
        )

        if (validated.refs.length === 0) return { fates: [] }

        const allowed = yield* readAllowedReviewFindingRefs(db, run.id)

        for (const ref of validated.refs) {
          if (!allowed.has(ref) || parseReviewFindingSourceId(ref) === undefined) {
            return yield* new ApplicationError(
              'step_refused',
              `Reference "${ref}" was not returned by a review_finding similar() step of this Run`
            )
          }
        }

        const actsFor = yield* actsForOf(run)

        return yield* readFates(db, {
          workspaceId: run.workspaceId,
          refs: validated.refs,
          reader: { person: actsFor }
        })
      })
  }
}
