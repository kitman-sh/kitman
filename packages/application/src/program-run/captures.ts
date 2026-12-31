import {
  checkedOutSurface,
  createId,
  isAddressRef,
  journalEntryBytes,
  journalEntryMaxBytes,
  journalSuccess,
  requestedCapture,
  surfaceAddressRefused,
  surfaceDefinitionDigest,
  type CaptureReport,
  type CaptureRequest,
  type RecordedCapture
} from '@kitman/core'
import type { ClaimTurn } from '@kitman/core/run-queue'
import type { ResourcePool } from '@kitman/core/resource-class'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { repoBindings, runFiles, stepAttempts, workUnits } from '@kitman/db'
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { insertAgentStepUnit, settleAgentStep, type Transaction } from '../program-journal'
import { claimableRun, unpausedRun } from '../runner-eligibility'
import { requireStepLease, retryIfAbandoned } from './agent-steps'
import {
  anyRow,
  claimOrderBy,
  claimOverdueSince,
  heldByClaim,
  heldOrOffered,
  inPool,
  leaseWorkUnit,
  reachedWorkUnit,
  requireGranted,
  type ProgramLease,
  type StoreContext,
  type TeamReach
} from './shared'
import { requireRunBinding } from './surfaces'

export type CaptureClaim = {
  readonly attempt: typeof stepAttempts.$inferSelect
  readonly unit: typeof workUnits.$inferSelect
  readonly repoBinding: typeof repoBindings.$inferSelect
  readonly capture: CaptureRequest
}

type CaptureClaimant = TeamReach & {
  readonly workspaceId: string
  readonly runnerId: string
  readonly personalOwnerUserId?: string | undefined
  /** The pool of the slot that claims, of which a capture takes one of `io`; either when left out. */
  readonly pool?: ResourcePool | undefined
  /** As `runnerTakesCaptures` says; otherwise it is offered none. */
  readonly takesCaptures?: boolean | undefined
}

export interface CapturesStore {
  /** Launches a program's `capture` Step as a StepAttempt with no agent; a replay gets back the one it launched. */
  readonly startCapture: (
    lease: ProgramLease,
    launch: CaptureRequest & { readonly step: string; readonly deferredName: string }
  ) => Effect.Effect<{ readonly stepAttemptId: string }, Error>
  /** Claims the first capture in the claim order. An attempt whose Runner was lost is retried as a new attempt. */
  readonly claimCapture: (
    input: CaptureClaimant & {
      readonly pool: ResourcePool
      readonly runnerReplicaId: string
      readonly capacitySlot: string
      readonly idempotencyKey: string
      readonly leaseDurationSeconds?: number
      /** Takes back only a lease this claim already holds, never offered work. */
      readonly heldOnly?: boolean
      /** The turn the claim's order was read on: it fails with `ClaimTurnPassed` once the replica is on another. */
      readonly turn?: ClaimTurn | undefined
      readonly now?: Date
    }
  ) => Effect.Effect<CaptureClaim | undefined, Error>
  /** Resolves the Step with what its Runner captured, each file by the Run File the attempt kept. */
  readonly completeCapture: (lease: ProgramLease, report: CaptureReport) => Effect.Effect<void, Error>
}

/** A `capture` Step of a Run still going, which this Runner can run. */
export const offeredCapture = (q: Pick<Transaction, 'select'>, input: CaptureClaimant, now: Date) =>
  input.takesCaptures === true
    ? and(
        sql`${workUnits.kind} = 'agent_step'`,
        sql`${workUnits.status} = 'active'`,
        eq(stepAttempts.status, 'waiting'),
        isNotNull(stepAttempts.deferredName),
        isNotNull(stepAttempts.captureJson),
        inPool(input.pool),
        reachedWorkUnit(q, input, true),
        or(isNull(workUnits.leaseExpiresAt), lte(workUnits.leaseExpiresAt, now)),
        claimableRun(q, workUnits.runId, input),
        unpausedRun(workUnits.runId)
      )
    : sql`false`

/** Why a report does not answer `request`, or undefined when it holds each target once in each variant, with its file. */
const reportProblem = (request: CaptureRequest, report: CaptureReport, kept: ReadonlySet<string>) => {
  const of = (target: string, variant: string) => encodeURIComponent(target) + '/' + encodeURIComponent(variant)
  const asked = new Set(report.variants.flatMap(variant => request.targets.map(({ id }) => of(id, variant))))
  const answered = report.captures.map(({ target, variant }) => of(target, variant))

  if (
    answered.length !== asked.size ||
    answered.some(each => !asked.has(each)) ||
    new Set(answered).size !== asked.size
  )
    return 'The Runner did not report each target once in each variant'

  return report.captures.some(capture => capture.status === 'captured' && !kept.has(capture.fileId))
    ? 'The Runner reported a Run File this attempt did not keep'
    : undefined
}

/** The Surface that was captured: a baseline's has the definition its own commit declares. */
const capturedSurface = ({ surface, baseDefinition }: RecordedCapture) =>
  baseDefinition === undefined || baseDefinition === null
    ? surface
    : { ...surface, definitionDigest: surfaceDefinitionDigest(baseDefinition) }

const resultOf = (request: RecordedCapture, report: CaptureReport): JsonValue => ({
  request: { surface: capturedSurface(request), targets: request.targets, variants: report.variants },
  surface: report.surface,
  captures: report.captures.map(capture =>
    capture.status === 'missing'
      ? capture
      : {
          target: capture.target,
          variant: capture.variant,
          status: capture.status,
          runFile: { runFile: capture.fileId }
        }
  ),
  problems: report.problems
})

export const capturesStore = ({ db, noticed, redactorFor }: StoreContext): CapturesStore => ({
  startCapture: (lease, { step, deferredName, ...capture }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'surfaces')

        const [launched] = yield* tx
          .select({ id: stepAttempts.id })
          .from(stepAttempts)
          .where(and(eq(stepAttempts.runId, run.id), eq(stepAttempts.deferredName, deferredName)))
          .orderBy(asc(stepAttempts.attempt))
          .limit(1)

        if (launched !== undefined) return { stepAttemptId: launched.id }

        yield* requireRunBinding(run, capture.surface)

        if (capture.baseline !== undefined && isAddressRef(capture.surface))
          return yield* new ApplicationError(
            surfaceAddressRefused,
            `Surface ${capture.surface.name} at ${capture.surface.url} has no baseline to capture`
          )

        const now = yield* currentDate
        const stepAttemptId = createId()

        yield* tx.insert(stepAttempts).values({
          id: stepAttemptId,
          workspaceId: run.workspaceId,
          teamId: run.teamId,
          ...(run.taskId === null ? undefined : { taskId: run.taskId }),
          runId: run.id,
          stepKey: step,
          sequence: 0,
          // The migrated table has no defaults for these.
          required: true,
          outputRejections: 0,
          reviewEvidenceJson: [],
          attempt: 1,
          status: 'waiting',
          inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
          executionJson: { metadata: {} },
          deferredName,
          checkout: 'none',
          repoBindingId: capture.surface.repoBindingId,
          baseRevision: checkedOutSurface(capture.surface).commit,
          captureJson: capture,
          createdAt: now,
          updatedAt: now
        })
        yield* insertAgentStepUnit(tx, {
          id: stepAttemptId,
          workspaceId: run.workspaceId,
          teamId: run.teamId,
          runId: run.id,
          launchJson: null,
          createdAt: now
        })

        return { stepAttemptId }
      })
    ),
  claimCapture: input =>
    Effect.gen(function* () {
      const now = input.now ?? (yield* currentDate)
      const heldWhere = and(isNotNull(stepAttempts.captureJson), heldByClaim(input, now))

      const unitIds = () =>
        db.select({ id: workUnits.id }).from(workUnits).innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))

      if (
        !(yield* anyRow(
          unitIds()
            .where(heldWhere)
            .unionAll(unitIds().where(offeredCapture(db, input, now)))
            .limit(1)
        ))
      )
        return undefined

      return yield* db.transaction(tx =>
        Effect.gen(function* () {
          const leased = () =>
            tx
              .select({ attempt: stepAttempts, unit: workUnits })
              .from(stepAttempts)
              .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))

          const { held, offered } = yield* heldOrOffered(tx, input, now, {
            held: Effect.suspend(() => Effect.map(leased().where(heldWhere).limit(1), ([step]) => step)),
            offered: turn =>
              Effect.map(
                leased()
                  .where(offeredCapture(tx, input, now))
                  .orderBy(...claimOrderBy(now, turn, claimOverdueSince(now, input)))
                  .for('update', { skipLocked: true })
                  .limit(1),
                ([step]) => step
              )
          })

          const claimed =
            held ??
            (yield* Effect.gen(function* () {
              const candidate = offered === undefined ? undefined : yield* retryIfAbandoned(tx, offered, now)

              if (candidate === undefined) return undefined

              const [attempt] = yield* tx
                .update(stepAttempts)
                .set({ startedAt: now, updatedAt: now })
                .where(eq(stepAttempts.id, candidate.attempt.id))
                .returning()

              const unit = yield* leaseWorkUnit(tx, candidate.unit, input, now)

              return attempt === undefined || unit === undefined ? undefined : { attempt, unit }
            }))

          const capture = claimed?.attempt.captureJson

          if (claimed === undefined || capture === undefined || capture === null) return undefined

          const [repoBinding] = yield* tx
            .select()
            .from(repoBindings)
            .where(eq(repoBindings.id, capture.surface.repoBindingId))
            .limit(1)

          if (repoBinding === undefined) return yield* new ApplicationNotFoundError('RepoBinding not found')

          return { ...claimed, repoBinding, capture: requestedCapture(capture) }
        })
      )
    }).pipe(noticed),
  completeCapture: (lease, report) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const [current] = yield* tx
            .select({ status: stepAttempts.status })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, lease.workUnitId))
            .limit(1)

          // Whichever settles first wins, as for an agent Step.
          if (current !== undefined && current.status !== 'waiting') return
          const attempt = yield* requireStepLease(tx, lease)
          const now = yield* currentDate
          const request = attempt.captureJson

          if (request === null) return yield* new ApplicationNotFoundError('Capture not found')

          const fail = (reason: string) => settleAgentStep(tx, attempt, { status: 'failed', reason }, now)

          const fileIds = report.captures.flatMap(capture => (capture.status === 'captured' ? [capture.fileId] : []))

          const kept =
            fileIds.length === 0
              ? []
              : yield* tx
                  .select({ id: runFiles.id })
                  .from(runFiles)
                  .where(
                    and(
                      inArray(runFiles.id, fileIds),
                      eq(runFiles.stepAttemptId, attempt.id),
                      eq(runFiles.status, 'available')
                    )
                  )

          const problem = reportProblem(request, report, new Set(kept.map(file => file.id)))

          if (problem !== undefined) return yield* fail(problem)

          const output = (yield* redactorFor(attempt.runId))(resultOf(request, report))

          if (journalEntryBytes(journalSuccess(output)) > journalEntryMaxBytes)
            return yield* fail(
              `Its result is over the ${journalEntryMaxBytes} bytes one journal entry holds. Capture fewer targets or variants in one Step.`
            )

          yield* settleAgentStep(tx, attempt, { status: 'completed', output }, now)
        })
      )
      .pipe(noticed)
})
