import {
  createId,
  redactCredentialText,
  safeFailureSummary,
  type OrchestrationWorkUnit,
  type ProgramCrash,
  type Run,
  type RunClosure,
  type RunCloseInput,
  type RunWaiting,
  type WorkSize,
  type WorkUnitHold
} from '@kitman/core'
import { storableText } from '@kitman/core/json'
import { awaitsRetry, JournalChildFailed, journalFailure } from '@kitman/core/run-journal'
import type { ClaimTurn } from '@kitman/core/run-queue'
import { currentDate } from '@kitman/core/time'
import { unconfirmedStepOf } from '@kitman/core/unconfirmed-clock'
import {
  emitAttemptEndedSignalsIn,
  emitCanceledStepSettledIfDoneIn,
  emitVerificationSignalIn
} from '../signal-producers'
import {
  kitVersions,
  questions,
  resourceClaims,
  resourceHolds,
  runClaimWaits,
  runClosures,
  runEvents,
  runJournalClocks,
  runConversations,
  runJournalActivities,
  runJournalDeferreds,
  runEventWaits,
  runs,
  runVerifications,
  stepAttempts,
  teams,
  users,
  workUnits,
  type WorkUnitKind
} from '@kitman/db'
import { afterCommit } from '@kitman/db/pg'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, not, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import { buildEndedIn } from '../catalog-measures'
import { branchesWaitedFor } from '../branch-sync-records'
import { deployFinishedIn, releaseFinishedIn } from '../release-events'
import { readyAfterRunIn } from '../change-request-ready-after'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { notifySettled, resolveDeployApprovalWait, resolveRun } from '../notifications'
import { resolveAskedApproval, waitedChangeRequest } from '../event-waits'
import { declaredNetwork, runManifest } from '../loop-catalog'
import { resolveDeferred, settleChild, type Transaction } from '../program-journal'
import { occupationEnded } from '../run-idle'
import { runFromRow } from '../run.service'
import { runSettledIn } from '../oversight'
import { runSettledEventIn } from '../run-events'
import { claimsSettledIn, dropClaimWaitsIn } from './claims'
import {
  type EnvironmentClaim,
  holdUnlessItFits,
  leavesOut,
  sizeInEnvironment,
  unitFitsAfterOutOfMemory
} from './environment-room'
import { releaseProgramOutOfMemory } from './out-of-memory'
import { discardUploads } from '../run-file-uploads'
import { claimableRun, leaseHolderServes, unpausedRun } from '../runner-eligibility'
import { failPendingSteers, failRunSteers } from '../steering'
import { Notifications, type TaskProgress } from '@kitman/tasks/application'
import {
  type ProgramLease,
  type StoreContext,
  heartbeatLease,
  leaseWorkUnit,
  lastLeaseRanOut,
  maxUnrecordedLeases,
  maxProgramCrashes,
  onLastLease,
  heldOrOffered,
  noLease,
  releaseLease,
  releaseUnstartedLease,
  requireLease,
  requireRunLease,
  lockParent,
  anyRow,
  reachesEveryTeam,
  reachedWorkUnit,
  heldByClaim,
  lapsedLease,
  unrecordedLeasesTakenBack,
  claimOrderBy,
  claimOverdueSince,
  type TeamReach,
  unsettledStatuses
} from './shared'
import { maxUnrecordedClaims } from './unrecorded-claims'
import { closeCompletedMissionGrantIfDoneIn, settleDeploysOfEndedRunIn } from '../mission-delivery-grant'
import { endRunIn, readJournal } from './journal'
import { endedPmTurnIfOpen } from './pm-turn'
import { cancelOpenQuestionsIn } from './questions'
import { queuedWork } from './queue'
import { evaluateGuardrailsForRun, liveTrafficGuardrailTargetOf } from '../experiment-traffic'
import { evaluateAutoStopForExperimentIds, evaluateAutoStopForRunCluster } from '../experiment-verdicts'
import { lockExpiredAgentSteps, releaseUnstartedStep, retryIfAbandoned, sideAutoStopTargetOf } from './agent-steps'
import { expireEmbeddingLease, lapsedEmbeddingLease, lockExpiredEmbeddings } from '../embedding-work-units'
import { expireVerificationLease, giveBackUnfetched, lockExpiredVerifications } from './verifications'

/** A claimed orchestration Work Unit; `kitLoop` names the Run's Loop, whose bundle the Runner spawns. */
export type ClaimedOrchestration = Omit<OrchestrationWorkUnit, 'program' | 'blockedHosts'> & {
  readonly kitLoop: string
  readonly workspaceId: string
  /** What it is expected to need, where the Runner runs it in an Environment. */
  readonly expected?: WorkSize
}

export interface LifecycleStore {
  /**
   * The first program in line, or the one the claim already holds. Fails with `WorkHeldBack` when it needs an
   * Environment larger than `freeMemoryMib`.
   */
  readonly claimOrchestration: (
    input: EnvironmentClaim & {
      readonly workspaceId: string
      readonly teamIds: readonly string[]
      /** The Runner reaches every Team of the Workspace, so `teamIds` need not list them. */
      readonly everyTeam?: boolean
      /** The Workspaces its owner attached the personal Runner to, where it also serves their work. */
      readonly attachedWorkspaceIds?: readonly string[]
      /** The Runner serves the whole Workspace, so it also takes Runs without a Team. */
      readonly wholeWorkspace?: boolean
      readonly runnerId: string
      readonly runnerReplicaId: string
      readonly capacitySlot: string
      readonly idempotencyKey: string
      /** The claiming Runner's owner when it is a personal Runner. */
      readonly personalOwnerUserId?: string
      /**
       * SandboxBackends the Runner advertises, none when absent; a shared Runner takes an `open` Loop only in docker, and
       * none while it runs programs in Environments.
       */
      readonly sandboxBackends?: readonly string[]
      readonly leaseDurationSeconds?: number
      /** Takes back only a lease this claim already holds, never offered work. */
      readonly heldOnly?: boolean
      /** The turn the claim's order was read on: it fails with `ClaimTurnPassed` once the replica is on another. */
      readonly turn?: ClaimTurn | undefined
      readonly now?: Date
    }
  ) => Effect.Effect<ClaimedOrchestration | undefined, Error>
  readonly workUnit: (workUnitId: string) => Effect.Effect<
    | {
        readonly runId: string
        /** The Run's Workspace, so a caller checks it without reading the Run again. */
        readonly runWorkspaceId: string
        readonly runTeamId: string | null
        readonly kind: WorkUnitKind
        readonly status: string
        readonly leaseId: string | null
        readonly leaseOwnerId: string | null
        /** Whether the Runner holding the lease still serves the Work Unit. */
        readonly holderServes: boolean
      }
    | undefined,
    Error
  >
  /** The Run of a Work Unit whose lease the caller still holds, unexpired; fails as a stale lease otherwise. */
  readonly liveLease: (lease: ProgramLease) => Effect.Effect<{ readonly runId: string }, Error>
  /** `settled` once the Work Unit is no longer active; its holder stops and reports nothing. */
  readonly heartbeat: (
    lease: ProgramLease,
    leaseDurationSeconds?: number
  ) => Effect.Effect<{ readonly settled: boolean }, Error>
  /**
   * Gives the lease back unfinished; the Work Unit is offered again. A crashed program's `maxProgramCrashes`th crash
   * in a row keeps the lease and is `exhausted`: its Run is to be finished as failed, with `failureSummary`. So is any
   * crash of a program Kitman refuses.
   */
  readonly release: (
    lease: ProgramLease,
    crashed?: ProgramCrash
  ) => Effect.Effect<{ readonly exhausted: boolean; readonly failureSummary?: string }, Error>
  /**
   * Gives back work of any kind that never started under the lease: it is offered again as if never claimed. A
   * verification whose repository its Runner could not fetch, as `unfetched` says, waits longer each time first, and
   * fails once its fresh starts are spent.
   */
  readonly releaseUnstarted: (
    lease: ProgramLease,
    kind: WorkUnitKind,
    unfetched?: ProgramCrash
  ) => Effect.Effect<void, Error>
  /**
   * Offers again the work whose Runner stopped renewing its lease: an agent Step is retried as a new attempt, a
   * verification's attempt is counted, and an orchestration lease is cleared. Each write wakes the replicas. A Run whose
   * orchestration leases ran out `maxUnrecordedLeases` times in a row with nothing recorded is failed instead, as died.
   */
  readonly reofferExpiredLeases: (now?: Date, workspaceIds?: readonly string[]) => Effect.Effect<number, Error>
  /** Cancels the Run, its open Steps and Work Units, and its Child Runs. Idempotent. */
  /** `byUserId` is the person who stopped it, when one did. */
  readonly stop: (runId: string, reason?: string, byUserId?: string) => Effect.Effect<void, Error>
  /**
   * Stops what the losing entries of a `first` launched, by the deferreds their results would resolve: drops each
   * wait and queued claim, withdraws each open Question from the Inbox, and cancels each Child Run, agent Step and
   * verification. One already settled is left as it is.
   */
  readonly stopLaunches: (
    lease: ProgramLease,
    stop: { readonly step: string; readonly deferredNames: readonly string[] }
  ) => Effect.Effect<void, Error>
  /** Records a human's Closure of a top-level Run, stopping it first if it is still going. */
  readonly close: (
    input: RunCloseInput & { readonly runId: string; readonly closedByUserId: string }
  ) => Effect.Effect<Run, Error>
  /** Which of these Runs have settled, so a Runner can drop their checkouts. */
  readonly settledRuns: (runIds: readonly string[]) => Effect.Effect<readonly string[], Error>
  /** Which of these Runs have settled, with their terminal status and settlement timestamp. */
  readonly settledRunStates: (runIds: readonly string[]) => Effect.Effect<
    readonly {
      readonly runId: string
      readonly status: 'completed' | 'failed' | 'canceled'
      readonly settledAt: string
    }[],
    Error
  >
  /** Who holds each of these Work Units, as Runner `runnerId` sees it. */
  readonly workUnitHolds: (
    runnerId: string,
    workUnitIds: readonly string[]
  ) => Effect.Effect<readonly WorkUnitHold[], Error>
  readonly waiting: (runId: string) => Effect.Effect<readonly RunWaiting[], Error>
  /**
   * What each of these Runs waits on, read in one pass however many Runs; a Run waiting on nothing has no entry. Names
   * only Child Runs the reader may read.
   */
  readonly waitingOf: (runIds: readonly string[]) => Effect.Effect<ReadonlyMap<string, readonly RunWaiting[]>, Error>
}

/**
 * A Run's orchestration this Runner may take; a shared Runner takes an `open` Loop only in docker, and none while it runs
 * programs in Environments.
 */
export const offeredOrchestration = (
  q: Pick<Transaction, 'select'>,
  input: TeamReach &
    EnvironmentClaim & {
      readonly runnerId: string
      readonly personalOwnerUserId?: string | undefined
      readonly sandboxBackends?: readonly string[] | undefined
    },
  now: Date
) =>
  and(
    sql`${workUnits.kind} = 'orchestration'`,
    sql`${workUnits.status} = 'active'`,
    reachedWorkUnit(q, input, true),
    claimableRun(q, workUnits.runId, input),
    unpausedRun(workUnits.runId),
    // One stuck on its last lease is left for the sweep, which fails its Run.
    or(isNull(workUnits.leaseExpiresAt), and(lte(workUnits.leaseExpiresAt, now), not(onLastLease))),
    leavesOut(input, 'programs') ? sql`false` : undefined,
    unitFitsAfterOutOfMemory(input, 'programs'),
    input.personalOwnerUserId !== undefined ||
      ((input.sandboxBackends ?? []).includes('docker') && input.inEnvironments?.includes('programs') !== true)
      ? undefined
      : sql`NOT EXISTS (SELECT 1 FROM ${runs} JOIN ${kitVersions} ON ${kitVersions.id} = ${runs.kitVersionId} WHERE ${runs.id} = ${workUnits.runId} AND jsonb_path_exists(${kitVersions.declarationsJson}, '$.loops[*] ? (@.id == $loop && @.network == "open")', jsonb_build_object('loop', ${runs.loopId}::text)))`
  )

const claimWaiter = alias(runs, 'claim_waiter')

/** How much of what a crashed program wrote last its Run's failure summary shows. */
const shownCrashOutputChars = 1000

/** Drops what is left of a word, such as a credential, that a cut made at the start of `text` split. */
const withoutCutWord = (text: string) => text.replace(/^\S*/u, '')

export const lifecycleStore = ({
  db,
  noticed,
  redactorFor,
  cutRedactorFor,
  storedFailureSummary
}: StoreContext): LifecycleStore => {
  /** A crashed program's Run's failure summary: why, and the end of what it wrote, with no Secret or credential in part. */
  const crashSummary = (runId: string, crash: ProgramCrash) => {
    const lead = `Its program crashed ${maxProgramCrashes} times in a row: ${crash.reason}`
    const { output } = crash

    if (output === undefined) return Effect.succeed(lead)

    return Effect.gen(function* () {
      // Redacted whole before any cut of Kitman's, as only a whole Secret value or credential is recognised.
      const redacted =
        crash.outputCut === true
          ? withoutCutWord((yield* cutRedactorFor(runId))(output))
          : (yield* redactorFor(runId))(output)

      const checked = redactCredentialText(redacted)
      const tooLong = checked.length > shownCrashOutputChars
      const shown = storableText(tooLong ? withoutCutWord(checked.slice(-shownCrashOutputChars)) : checked).trim()

      if (shown.length === 0) return lead

      return `${lead}: ${crash.outputCut === true || tooLong ? '…' : ''}${shown}`
    }).pipe(
      Effect.orElseSucceed(
        () => `${lead}; Kitman withheld what it wrote, as it could not check it for the Run's Secrets`
      )
    )
  }

  /** The entry last added to the Run's journal, of whichever kind. */
  const lastJournaled = (runId: string) =>
    Effect.gen(function* () {
      const newest = yield* Effect.forEach([runJournalActivities, runJournalDeferreds, runJournalClocks], entries =>
        db
          .select({ name: entries.name, at: entries.createdAt })
          .from(entries)
          .where(eq(entries.runId, runId))
          .orderBy(desc(entries.createdAt))
          .limit(1)
      )

      return newest.flat().toSorted((one, other) => other.at.getTime() - one.at.getTime())[0]?.name
    })

  /** Fails the Run of a Work Unit whose last lease ran out too, unless its program came back meanwhile. */
  const failStuck = (stuck: { readonly id: string; readonly runId: string }, now: Date) =>
    Effect.gen(function* () {
      const last = yield* lastJournaled(stuck.runId)

      const failureSummary = yield* storedFailureSummary(
        stuck.runId,
        `It was stuck: its lease ran out ${maxUnrecordedLeases} times in a row with nothing recorded. ${last === undefined ? 'Its journal is empty.' : `The last entry in its journal is "${last}".`}`
      )

      const failed = yield* db.transaction(tx =>
        Effect.gen(function* () {
          const [child] = yield* tx.select({ parentRunId: runs.parentRunId }).from(runs).where(eq(runs.id, stuck.runId))
          yield* lockParent(tx, child?.parentRunId ?? null)
          const [run] = yield* tx.select().from(runs).where(eq(runs.id, stuck.runId)).for('no key update')

          const settled = yield* tx
            .update(workUnits)
            .set({ status: 'failed', settledAt: now, updatedAt: now })
            .where(and(eq(workUnits.id, stuck.id), sql`${workUnits.status} = 'active'`, lastLeaseRanOut(now)))
            .returning({ id: workUnits.id })

          if (settled.length === 0 || run === undefined) return undefined

          if (unsettledStatuses.includes(run.status)) {
            yield* endRunIn(tx, run.id, { status: 'failed', failureSummary, died: true }, now)

            return { workspaceId: run.workspaceId, runId: run.id }
          }

          return undefined
        })
      )

      if (failed !== undefined) {
        yield* evaluateAutoStopForRunCluster(db, failed.workspaceId, failed.runId)
        yield* Effect.logWarning('run_stuck', { runId: stuck.runId, workUnitId: stuck.id })
      }
    }).pipe(Effect.catch(error => Effect.logWarning('run_stuck_not_failed', { runId: stuck.runId }, error.message)))

  /** Reports a Run whose program is claimed again and again without progress; a failure to never costs the claim. */
  const reportStalled = (runId: string) =>
    Effect.map(Notifications, notifications =>
      db
        .transaction(tx => Effect.flatMap(currentDate, now => occupationEnded(tx, runId, now)))
        .pipe(
          Effect.catchCause(cause => Effect.logWarning('run_stalled_not_reported', { runId }, Cause.pretty(cause))),
          Effect.provideService(Notifications, notifications)
        )
    )

  const waitingOf = (runIds: readonly string[]) =>
    Effect.gen(function* () {
      if (runIds.length === 0) return new Map<string, readonly RunWaiting[]>()

      const now = yield* currentDate
      const reader = yield* TeamReader

      // Independent reads of what the Runs wait on, made at once; each keeps a Run's oldest first.
      const { open, clocks, waits, conversations, claims, steps, verifying, children, queued } = yield* Effect.all(
        {
          queued: queuedWork(db, runIds, now),
          claims: db
            .select({
              runId: runClaimWaits.runId,
              deferredName: runClaimWaits.deferredName,
              resource: runClaimWaits.resource,
              waiterTeamId: claimWaiter.teamId,
              holderId: runs.id,
              holderLoopId: runs.loopId,
              holderTeamId: runs.teamId,
              holderTeamVisibility: teams.visibility,
              changeRequestId: runClaimWaits.changeRequestId,
              hold: resourceHolds,
              holderName: users.name
            })
            .from(runClaimWaits)
            .innerJoin(claimWaiter, eq(claimWaiter.id, runClaimWaits.runId))
            .leftJoin(
              resourceClaims,
              and(
                eq(resourceClaims.workspaceId, runClaimWaits.workspaceId),
                eq(resourceClaims.resource, runClaimWaits.resource)
              )
            )
            .leftJoin(runs, eq(runs.id, resourceClaims.runId))
            .leftJoin(teams, eq(teams.id, runs.teamId))
            .leftJoin(
              resourceHolds,
              and(
                eq(resourceHolds.workspaceId, runClaimWaits.workspaceId),
                eq(resourceHolds.resource, runClaimWaits.resource)
              )
            )
            .leftJoin(users, eq(users.id, resourceHolds.actorId))
            .where(and(inArray(runClaimWaits.runId, runIds), isNull(runClaimWaits.settledAt)))
            .orderBy(asc(runClaimWaits.startedAt)),
          open: db
            .select()
            .from(questions)
            .where(
              and(
                inArray(questions.runId, runIds),
                eq(questions.status, 'open'),
                or(isNotNull(questions.deferredName), isNotNull(questions.stepAttemptId)),
                isNull(questions.networkHost)
              )
            )
            .orderBy(asc(questions.createdAt)),
          clocks: db
            .select()
            .from(runJournalClocks)
            .where(and(inArray(runJournalClocks.runId, runIds), isNull(runJournalClocks.firedAt)))
            .orderBy(asc(runJournalClocks.firesAt)),
          waits: db
            .select()
            .from(runEventWaits)
            .where(and(inArray(runEventWaits.runId, runIds), isNull(runEventWaits.settledAt)))
            .orderBy(asc(runEventWaits.createdAt)),
          conversations: db
            .select({
              runId: runConversations.runId,
              step: runConversations.step,
              leaseExpiresAt: runConversations.leaseExpiresAt
            })
            .from(runConversations)
            .where(and(inArray(runConversations.runId, runIds), isNull(runConversations.settledAt)))
            .orderBy(asc(runConversations.createdAt)),
          steps: db
            .select({ runId: stepAttempts.runId, id: stepAttempts.id, name: stepAttempts.stepKey })
            .from(stepAttempts)
            .where(
              and(
                inArray(stepAttempts.runId, runIds),
                eq(stepAttempts.status, 'waiting'),
                sql`${stepAttempts.deferredName} IS NOT NULL`
              )
            )
            .orderBy(asc(stepAttempts.createdAt)),
          verifying: db
            .select({ runId: runVerifications.runId, id: runVerifications.id, name: runVerifications.step })
            .from(runVerifications)
            .where(and(inArray(runVerifications.runId, runIds), eq(runVerifications.status, 'waiting')))
            .orderBy(asc(runVerifications.createdAt)),
          children: db
            .select({ parentRunId: runs.parentRunId, id: runs.id, deferredName: runs.parentDeferredName })
            .from(runs)
            .where(and(inArray(runs.parentRunId, runIds), eq(runs.status, 'running'), readableRun(reader)))
            .orderBy(asc(runs.createdAt))
        },
        { concurrency: 4 }
      )

      const waiting = new Map<string, RunWaiting[]>()

      const add = (runId: string | null, entry: RunWaiting) => {
        if (runId === null) return
        const entries = waiting.get(runId)

        if (entries === undefined) waiting.set(runId, [entry])
        else entries.push(entry)
      }

      for (const step of steps) add(step.runId, { kind: 'step', name: step.name, stepAttemptId: step.id })

      for (const entry of verifying)
        add(entry.runId, { kind: 'verification', name: entry.name, verificationId: entry.id })

      for (const child of children)
        add(child.parentRunId, {
          kind: 'child',
          name: (child.deferredName ?? '').replace(/^call\//, ''),
          runId: child.id
        })

      for (const question of open)
        add(question.runId, { kind: 'question', name: question.stepKey, questionId: question.id })

      const behind = yield* branchesWaitedFor(
        db,
        reader,
        clocks.flatMap(clock => (unconfirmedStepOf(clock.name) === undefined ? [] : [clock.runId]))
      )

      for (const clock of clocks) {
        const branch = unconfirmedStepOf(clock.name) === undefined ? undefined : behind.get(clock.runId)

        add(clock.runId, {
          kind: 'clock',
          name: clock.name,
          firesAt: clock.firesAt.toISOString(),
          ...(branch === undefined ? undefined : { behind: branch })
        })
      }

      for (const wait of waits)
        add(wait.runId, {
          kind: 'event',
          name: wait.step,
          event: wait.eventType,
          timesOutAt: wait.timeoutAt.toISOString(),
          ...waitedChangeRequest(wait.filterJson)
        })

      for (const conversation of conversations)
        add(conversation.runId, {
          kind: 'conversation',
          name: conversation.step,
          attached: conversation.leaseExpiresAt !== null && conversation.leaseExpiresAt.getTime() > now.getTime()
        })

      for (const wait of claims) {
        // A holder in a private Team the waiting Run is not in stays unnamed, as a claim tells the Run itself.
        const seen =
          wait.holderTeamId === null ||
          wait.holderTeamId === wait.waiterTeamId ||
          wait.holderTeamVisibility === 'workspace'

        const heldBy =
          wait.hold === null || (wait.changeRequestId !== null && wait.hold.letThrough.includes(wait.changeRequestId))
            ? undefined
            : wait.hold

        add(wait.runId, {
          kind: 'claim',
          name: wait.deferredName.replace(/^claim\//, ''),
          resource: wait.resource,
          ...(wait.holderId === null || wait.holderLoopId === null || !seen
            ? undefined
            : { holder: { runId: wait.holderId, loopId: wait.holderLoopId } }),
          ...(heldBy === undefined
            ? undefined
            : {
                heldBy: {
                  actorId: heldBy.actorId,
                  ...(wait.holderName === null ? undefined : { name: wait.holderName }),
                  since: heldBy.heldAt.toISOString(),
                  reason: heldBy.reason
                }
              })
        })
      }

      for (const [runId, entries] of queued) for (const entry of entries) add(runId, entry)

      return waiting
    })

  return {
    claimOrchestration: input =>
      input.teamIds.length === 0 && !reachesEveryTeam(input) && input.personalOwnerUserId === undefined
        ? Effect.undefined
        : Effect.gen(function* () {
            const now = input.now ?? (yield* currentDate)

            const heldWhere = and(eq(workUnits.kind, 'orchestration'), heldByClaim(input, now))

            const offeredWhere = (q: Pick<Transaction, 'select'>) => offeredOrchestration(q, input, now)

            if (
              !(yield* anyRow(
                db
                  .select({ id: workUnits.id })
                  .from(workUnits)
                  .where(heldWhere)
                  .unionAll(db.select({ id: workUnits.id }).from(workUnits).where(offeredWhere(db)))
                  .limit(1)
              ))
            )
              return undefined

            return yield* db.transaction(tx =>
              Effect.gen(function* () {
                const { held, offered } = yield* heldOrOffered(tx, { ...input, pool: 'io' }, now, {
                  held: Effect.suspend(() =>
                    Effect.map(tx.select().from(workUnits).where(heldWhere).limit(1), ([unit]) => unit)
                  ),
                  offered: turn =>
                    Effect.map(
                      tx
                        .select()
                        .from(workUnits)
                        .where(offeredWhere(tx))
                        .orderBy(...claimOrderBy(now, turn, claimOverdueSince(now, input)))
                        .for('update', { skipLocked: true })
                        .limit(1),
                      ([unit]) => unit
                    )
                })

                const candidate = held ?? offered

                if (candidate === undefined || candidate.runId === null) return undefined

                const expected = yield* sizeInEnvironment(tx, input, 'programs', {
                  work: { kind: 'program' },
                  repoBindingId: null,
                  runSandbox: null,
                  ranOutAtMib: candidate.outOfMemoryJson?.memoryMib
                })

                if (held === undefined)
                  yield* holdUnlessItFits(input, { workUnitId: candidate.id, runId: candidate.runId }, expected)

                const unit =
                  held ??
                  (offered === undefined ? undefined : yield* leaseWorkUnit(tx, offered, { ...input, pool: 'io' }, now))

                if (unit === undefined || unit.runId === null) return undefined

                if (held === undefined) {
                  yield* resolveRun(unit.runId, ['no_runner'])

                  // After the claim commits: the Run's lock comes before its orchestration Work Unit's.
                  if (unit.unrecordedClaims >= maxUnrecordedClaims) yield* afterCommit(yield* reportStalled(unit.runId))
                }

                const [run] = yield* tx.select().from(runs).where(eq(runs.id, unit.runId)).limit(1)
                const digest = run?.kitBundleDigest

                if (
                  run === undefined ||
                  digest === undefined ||
                  digest === null ||
                  unit.leaseOwnerId === null ||
                  unit.leaseRunnerReplicaId === null ||
                  unit.leaseId === null ||
                  unit.fencingToken === null ||
                  unit.capacitySlot === null ||
                  unit.leaseExpiresAt === null ||
                  unit.lastHeartbeatAt === null
                )
                  return yield* new ApplicationError('work_unit_not_leased', 'Claimed Work Unit has no lease')

                const network = declaredNetwork(yield* runManifest(tx, run))

                return {
                  kind: 'orchestration' as const,
                  id: unit.id,
                  ...(unit.teamId === null ? undefined : { teamId: unit.teamId }),
                  runId: unit.runId,
                  loopDigest: digest,
                  kitLoop: run.loopId,
                  workspaceId: run.workspaceId,
                  input: run.inputJson,
                  ...(run.contextJson === null ? undefined : { context: run.contextJson }),
                  granted: run.grantedCapabilities ?? [],
                  lease: {
                    leaseOwnerId: unit.leaseOwnerId,
                    runnerReplicaId: unit.leaseRunnerReplicaId,
                    leaseId: unit.leaseId,
                    attempt: unit.leaseAttempt,
                    fencingToken: unit.fencingToken,
                    capacitySlot: unit.capacitySlot,
                    leaseExpiresAt: unit.leaseExpiresAt.toISOString(),
                    lastHeartbeatAt: unit.lastHeartbeatAt.toISOString()
                  },
                  journal: yield* readJournal(tx, unit.runId),
                  ...(network === undefined ? undefined : { network }),
                  ...(expected === undefined ? undefined : { expected })
                }
              })
            )
          }).pipe(noticed),
    workUnit: workUnitId =>
      db
        .select({
          runId: runs.id,
          runWorkspaceId: runs.workspaceId,
          runTeamId: runs.teamId,
          kind: workUnits.kind,
          status: workUnits.status,
          leaseId: workUnits.leaseId,
          leaseOwnerId: workUnits.leaseOwnerId,
          holderServes: sql<boolean>`${leaseHolderServes(workUnits)}`
        })
        .from(workUnits)
        .innerJoin(runs, eq(runs.id, workUnits.runId))
        .where(and(eq(workUnits.id, workUnitId), sql`${workUnits.kind} <> 'embedding'`))
        .limit(1)
        .pipe(Effect.map(rows => rows[0])),
    liveLease: lease =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const unit = yield* requireLease(tx, lease)

          if (unit.runId === null) return yield* new ApplicationNotFoundError('Work Unit not found')

          return { runId: unit.runId }
        })
      ),
    heartbeat: (lease, leaseDurationSeconds) => heartbeatLease(db, lease, 'orchestration', leaseDurationSeconds),
    release: (lease, crashed) =>
      Effect.gen(function* () {
        // Its own transaction, after the Work Unit's: the Run's lock comes before its orchestration Work Unit's.
        const vacated = (runId: string) =>
          db.transaction(tx => Effect.flatMap(currentDate, now => occupationEnded(tx, runId, now))).pipe(noticed)

        const ranOut = crashed?.outOfMemory

        if (ranOut !== undefined) {
          const { runId, failure } = yield* db.transaction(tx => releaseProgramOutOfMemory(tx, lease, ranOut))

          if (failure !== undefined) return { exhausted: true, failureSummary: failure }
          yield* vacated(runId)

          return { exhausted: false }
        }

        const released = yield* releaseLease(db, lease, 'orchestration', crashed !== undefined)

        if (!released.exhausted) yield* vacated(released.runId)

        if (!released.exhausted || crashed === undefined) return { exhausted: released.exhausted }

        if (released.refused !== undefined) return { exhausted: true, failureSummary: released.refused }

        return { exhausted: true, failureSummary: yield* crashSummary(released.runId, crashed) }
      }),
    releaseUnstarted: (lease, kind, unfetched) =>
      Effect.gen(function* () {
        if (kind === 'verification' && unfetched !== undefined)
          return yield* db
            .transaction(tx =>
              Effect.flatMap(currentDate, now => giveBackUnfetched(tx, lease, unfetched, now, storedFailureSummary))
            )
            .pipe(noticed)

        const { runId } = yield* db.transaction(tx =>
          kind === 'agent_step' ? releaseUnstartedStep(tx, lease) : releaseUnstartedLease(tx, lease, kind)
        )

        // Its own transaction, after the Work Unit's, as in `release`.
        if (kind === 'orchestration')
          yield* db.transaction(tx => Effect.flatMap(currentDate, now => occupationEnded(tx, runId, now))).pipe(noticed)
      }),
    waiting: runId => Effect.map(waitingOf([runId]), waiting => waiting.get(runId) ?? []),
    waitingOf,
    reofferExpiredLeases: (candidateNow, workspaceIds) =>
      Effect.gen(function* () {
        if (workspaceIds !== undefined && workspaceIds.length === 0) return 0

        const now = candidateNow ?? (yield* currentDate)
        const inWorkspaces = workspaceIds === undefined ? undefined : inArray(workUnits.workspaceId, [...workspaceIds])

        // The status is a literal so a cached plan still reads the partial lease index, not every row.
        // Only a held lease expires: an unleased Work Unit has nothing to re-offer, and would be read every tick.
        const expiredUnit = and(
          sql`${workUnits.status} = 'active' AND ${workUnits.kind} <> 'embedding'`,
          lapsedLease(now),
          inWorkspaces
        )

        const expiredEmbeddingUnit = and(
          sql`${workUnits.status} = 'active' AND ${workUnits.kind} = 'embedding'`,
          lapsedEmbeddingLease(now),
          inWorkspaces
        )

        const expiredOrchestration = and(sql`${workUnits.kind} = 'orchestration'`, expiredUnit)

        if (
          !(yield* anyRow(db.select({ id: workUnits.id }).from(workUnits).where(expiredUnit).limit(1))) &&
          !(yield* anyRow(db.select({ id: workUnits.id }).from(workUnits).where(expiredEmbeddingUnit).limit(1)))
        )
          return 0

        return yield* db
          .transaction(tx =>
            Effect.gen(function* () {
              const attempts = yield* lockExpiredAgentSteps(tx, now, workspaceIds)
              const verifications = yield* lockExpiredVerifications(tx, now, workspaceIds)
              const embeddings = yield* lockExpiredEmbeddings(tx, now, workspaceIds)

              const sideTargets: { readonly workspaceId: string; readonly experimentId: string }[] = []
              const guardrailRuns: { readonly workspaceId: string; readonly runId: string }[] = []

              for (const attempt of attempts) {
                const retried = yield* retryIfAbandoned(tx, attempt, now)

                if (retried === undefined) {
                  const target = sideAutoStopTargetOf(attempt.attempt)

                  if (target !== undefined) sideTargets.push(target)

                  const guardrailTarget = liveTrafficGuardrailTargetOf(attempt.attempt)

                  if (guardrailTarget !== undefined) guardrailRuns.push(guardrailTarget)
                }
              }

              yield* Effect.forEach(verifications, verification => expireVerificationLease(tx, verification, now), {
                discard: true
              })
              yield* Effect.forEach(embeddings, unit => expireEmbeddingLease(tx, unit, now), { discard: true })

              const lapsed = yield* tx
                .select({
                  id: workUnits.id,
                  runId: runs.id,
                  until: workUnits.leaseExpiresAt,
                  stuck: sql<boolean>`${lastLeaseRanOut(now)}`
                })
                .from(workUnits)
                .innerJoin(runs, eq(runs.id, workUnits.runId))
                .where(expiredOrchestration)
                .for('update', { of: workUnits, skipLocked: true })

              const offered = lapsed.filter(unit => !unit.stuck)

              const units =
                offered.length === 0
                  ? []
                  : yield* tx
                      .update(workUnits)
                      .set({ ...noLease, unrecordedLeases: unrecordedLeasesTakenBack(now), updatedAt: now })
                      .where(
                        inArray(
                          workUnits.id,
                          offered.map(unit => unit.id)
                        )
                      )
                      .returning({ id: workUnits.id })

              return {
                count: attempts.length + verifications.length + embeddings.length + units.length,
                offered,
                stuck: lapsed.filter(unit => unit.stuck),
                sideTargets,
                guardrailRuns
              }
            })
          )
          .pipe(
            // Each in its own transaction, as the Run's lock comes before its orchestration Work Unit's.
            Effect.tap(({ offered }) =>
              Effect.forEach(
                offered,
                unit => db.transaction(tx => occupationEnded(tx, unit.runId, unit.until ?? now)),
                { discard: true }
              )
            ),
            Effect.tap(({ stuck }) => Effect.forEach(stuck, unit => failStuck(unit, now), { discard: true })),
            Effect.tap(({ sideTargets, guardrailRuns }) =>
              Effect.gen(function* () {
                const byWorkspace = new Map<string, string[]>()

                for (const target of sideTargets) {
                  const list = byWorkspace.get(target.workspaceId) ?? []
                  list.push(target.experimentId)
                  byWorkspace.set(target.workspaceId, list)
                }

                yield* Effect.forEach(
                  [...byWorkspace.entries()],
                  ([workspaceId, ids]) => evaluateAutoStopForExperimentIds(db, workspaceId, ids),
                  { discard: true }
                )

                const seenRuns = new Set<string>()

                for (const target of guardrailRuns) {
                  const key = `${target.workspaceId}:${target.runId}`

                  if (seenRuns.has(key)) continue
                  seenRuns.add(key)
                  yield* evaluateGuardrailsForRun(db, target.workspaceId, target.runId)
                }
              })
            ),
            Effect.map(({ count }) => count),
            noticed
          )
      }),
    stop: (runId, reason = 'Stopped', byUserId) =>
      Effect.gen(function* () {
        const stoppedWorkspaceId = yield* db
          .transaction(tx =>
            Effect.gen(function* () {
              yield* stopIn(tx, runId, reason, byUserId)

              const [row] = yield* tx
                .select({ workspaceId: runs.workspaceId })
                .from(runs)
                .where(eq(runs.id, runId))
                .limit(1)

              return row?.workspaceId
            })
          )
          .pipe(noticed)

        if (stoppedWorkspaceId !== undefined) {
          yield* evaluateAutoStopForRunCluster(db, stoppedWorkspaceId, runId)
        }
      }),
    stopLaunches: (lease, stop) =>
      stop.deferredNames.length === 0
        ? Effect.void
        : db.transaction(tx => stopLaunchesIn(tx, lease, stop)).pipe(noticed),
    close: input =>
      db
        .transaction(tx => closeIn(tx, input))
        .pipe(
          Effect.tap(closed => evaluateAutoStopForRunCluster(db, closed.workspaceId, closed.id)),
          noticed
        ),
    settledRuns: runIds =>
      runIds.length === 0
        ? Effect.succeed([])
        : db
            .select({ id: runs.id })
            .from(runs)
            .where(and(inArray(runs.id, [...runIds]), inArray(runs.status, ['completed', 'failed', 'canceled'])))
            .pipe(Effect.map(rows => rows.map(row => row.id))),
    settledRunStates: runIds =>
      runIds.length === 0
        ? Effect.succeed([])
        : db
            .select({ id: runs.id, status: runs.status, completedAt: runs.completedAt, updatedAt: runs.updatedAt })
            .from(runs)
            .where(and(inArray(runs.id, [...runIds]), inArray(runs.status, ['completed', 'failed', 'canceled'])))
            .pipe(
              Effect.map(rows =>
                rows.flatMap(row =>
                  row.status === 'completed' || row.status === 'failed' || row.status === 'canceled'
                    ? [
                        {
                          runId: row.id,
                          status: row.status,
                          settledAt: (row.completedAt ?? row.updatedAt).toISOString()
                        }
                      ]
                    : []
                )
              )
            ),
    workUnitHolds: (runnerId, workUnitIds) =>
      workUnitIds.length === 0
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const units = yield* db
              .select({
                id: workUnits.id,
                status: workUnits.status,
                leaseId: workUnits.leaseId,
                leaseOwnerId: workUnits.leaseOwnerId,
                leaseExpiresAt: workUnits.leaseExpiresAt,
                updatedAt: workUnits.updatedAt
              })
              .from(workUnits)
              .where(inArray(workUnits.id, [...workUnitIds]))

            const now = (yield* currentDate).getTime()

            return units.map((unit): WorkUnitHold => {
              const held = { workUnitId: unit.id }

              if (unit.status === 'completed' || unit.status === 'failed' || unit.status === 'canceled')
                return { ...held, state: 'settled' }
              const leaseEnd = unit.leaseId === null ? null : unit.leaseExpiresAt

              if (leaseEnd !== null && leaseEnd.getTime() > now)
                return { ...held, state: unit.leaseOwnerId === runnerId ? 'held' : 'held_elsewhere' }

              return { ...held, state: 'unclaimed', unclaimedMillis: now - (leaseEnd ?? unit.updatedAt).getTime() }
            })
          })
  }
}

/**
 * Locks the Run after the StepAttempts and verifications stopping it cancels, each followed by its Work Unit: a
 * settling Step or verification holds its row and then takes its Run, so taking them the other way round deadlocked a
 * stop that met a finishing Step. A Child Run's parent comes first.
 */
export const lockRunAfterItsSteps = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const [child] = yield* tx.select({ parentRunId: runs.parentRunId }).from(runs).where(eq(runs.id, runId)).limit(1)
    yield* lockParent(tx, child?.parentRunId ?? null)
    yield* tx
      .select({ id: stepAttempts.id })
      .from(stepAttempts)
      .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
      .where(and(eq(stepAttempts.runId, runId), inArray(stepAttempts.status, ['pending', 'waiting'])))
      .orderBy(asc(stepAttempts.id))
      .for('update')
    yield* tx
      .select({ id: runVerifications.id })
      .from(runVerifications)
      .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
      .where(and(eq(runVerifications.runId, runId), eq(runVerifications.status, 'waiting')))
      .orderBy(asc(runVerifications.id))
      .for('update')

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    return run
  })

export const stopIn = (
  tx: Transaction,
  runId: string,
  requestedReason: string,
  byUserId?: string
): Effect.Effect<void, Error, Notifications | TaskProgress> =>
  Effect.gen(function* () {
    const reason = safeFailureSummary(requestedReason)
    const run = yield* lockRunAfterItsSteps(tx, runId)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    if (!unsettledStatuses.includes(run.status)) return
    const now = yield* currentDate

    const [stopped] = yield* tx
      .update(runs)
      .set({
        status: 'canceled',
        failureSummary: reason,
        resumeRequested: false,
        completedAt: now,
        updatedAt: now,
        resourceVersion: sql`${runs.resourceVersion} + 1`
      })
      .where(eq(runs.id, runId))
      .returning()

    yield* tx
      .update(workUnits)
      .set({ status: 'canceled', settledAt: now, updatedAt: now })
      .where(and(eq(workUnits.runId, runId), eq(workUnits.status, 'active')))

    const canceledAttempts = yield* tx
      .update(stepAttempts)
      .set({ status: 'canceled', failureSummary: reason, completedAt: now, updatedAt: now })
      .where(and(eq(stepAttempts.runId, runId), inArray(stepAttempts.status, ['pending', 'waiting'])))
      .returning()

    const settledSteps = new Set<string>()

    for (const canceled of canceledAttempts) {
      yield* emitAttemptEndedSignalsIn(tx, canceled, now)
      const stepId = `${canceled.runId}:${canceled.stepKey}`

      if (!settledSteps.has(stepId)) {
        settledSteps.add(stepId)
        yield* emitCanceledStepSettledIfDoneIn(
          tx,
          {
            workspaceId: canceled.workspaceId,
            teamId: canceled.teamId,
            runId: canceled.runId,
            stepKey: canceled.stepKey
          },
          now
        )
      }
    }

    yield* failRunSteers(tx, runId)

    if (stopped !== undefined) yield* cancelOpenQuestionsIn(tx, stopped, now)

    const canceledVerifications = yield* tx
      .update(runVerifications)
      .set({ status: 'canceled', failureSummary: reason, completedAt: now, updatedAt: now })
      .where(and(eq(runVerifications.runId, runId), eq(runVerifications.status, 'waiting')))
      .returning()

    for (const verification of canceledVerifications) yield* emitVerificationSignalIn(tx, verification, now)

    const children = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.parentRunId, runId), inArray(runs.status, unsettledStatuses)))

    yield* Effect.forEach(children, child => stopIn(tx, child.id, 'Its parent Run was stopped'), { discard: true })
    yield* discardUploads(tx, { runId })

    if (stopped !== undefined) {
      yield* claimsSettledIn(tx, stopped, now)
      yield* settleChild(tx, stopped, now)
      yield* notifySettled(tx, stopped, byUserId)
      yield* readyAfterRunIn(tx, stopped, now)
      yield* buildEndedIn(tx, stopped)
      yield* settleDeploysOfEndedRunIn(tx, stopped)
      yield* deployFinishedIn(tx, stopped)
      yield* releaseFinishedIn(tx, stopped)
      yield* closeCompletedMissionGrantIfDoneIn(tx, stopped, now)
      yield* runSettledEventIn(tx, stopped)
    }

    // Last: it takes the Run's Intent lock, after every Task row this transaction locks.
    yield* runSettledIn(tx, runId)
  })

/**
 * Stops what a `first`'s losing entries launched and has not settled. The agent Steps and verifications it cancels are
 * locked before the Run, in the order a settling Step takes them.
 */
const stopLaunchesIn = (
  tx: Transaction,
  lease: ProgramLease,
  stop: { readonly step: string; readonly deferredNames: readonly string[] }
) =>
  Effect.gen(function* () {
    const deferredNames = [...stop.deferredNames]
    const reason = `Its Run's "${stop.step}" took another of the things it waited for`
    const childReason = `Its parent Run's "${stop.step}" took another of the things it waited for`

    const [leased] = yield* tx
      .select({ runId: workUnits.runId })
      .from(workUnits)
      .where(eq(workUnits.id, lease.workUnitId))
      .limit(1)

    const runId = leased?.runId ?? ''

    const attempts = yield* tx
      .select({ id: stepAttempts.id })
      .from(stepAttempts)
      .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
      .where(
        and(
          eq(stepAttempts.runId, runId),
          inArray(stepAttempts.deferredName, deferredNames),
          inArray(stepAttempts.status, ['pending', 'waiting'])
        )
      )
      .orderBy(asc(stepAttempts.id))
      .for('update')

    const verifications = yield* tx
      .select({ id: runVerifications.id })
      .from(runVerifications)
      .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
      .where(
        and(
          eq(runVerifications.runId, runId),
          inArray(runVerifications.deferredName, deferredNames),
          eq(runVerifications.status, 'waiting')
        )
      )
      .orderBy(asc(runVerifications.id))
      .for('update')

    const { run } = yield* requireRunLease(tx, lease)
    const now = yield* currentDate
    const verificationIds = verifications.map(row => row.id)
    const canceled = [...attempts.map(row => row.id), ...verificationIds]

    const canceledAttempts =
      attempts.length > 0
        ? yield* tx
            .update(stepAttempts)
            .set({ status: 'canceled', failureSummary: reason, completedAt: now, updatedAt: now })
            .where(
              inArray(
                stepAttempts.id,
                attempts.map(row => row.id)
              )
            )
            .returning()
        : []

    const settledSteps = new Set<string>()

    for (const canceledAttempt of canceledAttempts) {
      yield* emitAttemptEndedSignalsIn(tx, canceledAttempt, now)
      const stepId = `${canceledAttempt.runId}:${canceledAttempt.stepKey}`

      if (!settledSteps.has(stepId)) {
        settledSteps.add(stepId)
        yield* emitCanceledStepSettledIfDoneIn(
          tx,
          {
            workspaceId: canceledAttempt.workspaceId,
            teamId: canceledAttempt.teamId,
            runId: canceledAttempt.runId,
            stepKey: canceledAttempt.stepKey
          },
          now
        )
      }
    }

    const canceledVerifications =
      verifications.length > 0
        ? yield* tx
            .update(runVerifications)
            .set({ status: 'canceled', failureSummary: reason, completedAt: now, updatedAt: now })
            .where(inArray(runVerifications.id, verificationIds))
            .returning()
        : []

    for (const canceledVerification of canceledVerifications)
      yield* emitVerificationSignalIn(tx, canceledVerification, now)

    yield* Effect.forEach(attempts, attempt => failPendingSteers(tx, attempt.id), { discard: true })

    if (canceled.length > 0)
      yield* tx
        .update(workUnits)
        .set({ status: 'canceled', settledAt: now, updatedAt: now })
        .where(and(inArray(workUnits.id, canceled), eq(workUnits.status, 'active')))

    const dropped = yield* tx
      .delete(runEventWaits)
      .where(
        and(
          eq(runEventWaits.runId, run.id),
          inArray(runEventWaits.deferredName, deferredNames),
          isNull(runEventWaits.settledAt)
        )
      )
      .returning()

    yield* Effect.forEach(dropped, resolveAskedApproval, { discard: true })

    const withdrawn = yield* tx
      .update(questions)
      .set({
        status: 'cancelled',
        ...endedPmTurnIfOpen(now),
        resolvedAt: now,
        updatedAt: now
      })
      .where(
        and(
          eq(questions.runId, run.id),
          eq(questions.status, 'open'),
          or(
            inArray(questions.deferredName, deferredNames),
            inArray(
              questions.stepAttemptId,
              attempts.map(row => row.id)
            ),
            inArray(questions.approvesDeployId, verificationIds),
            inArray(questions.heldVerificationId, verificationIds)
          )
        )
      )
      .returning({ waitId: questions.waitId })

    yield* Effect.forEach(withdrawn, question => resolveRun(run.id, ['question_waiting'], question.waitId), {
      discard: true
    })
    yield* Effect.forEach(verificationIds, resolveDeployApprovalWait, { discard: true })
    yield* dropClaimWaitsIn(tx, run, deferredNames)
    yield* tx
      .delete(runConversations)
      .where(
        and(
          eq(runConversations.runId, run.id),
          inArray(runConversations.deferredName, deferredNames),
          isNull(runConversations.settledAt)
        )
      )

    const children = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.parentRunId, run.id),
          inArray(runs.parentDeferredName, deferredNames),
          inArray(runs.status, unsettledStatuses)
        )
      )

    yield* Effect.forEach(children, child => stopIn(tx, child.id, childReason), { discard: true })
    // A retry nobody admitted yet is no longer awaited, so a later one runs on its own.
    yield* Effect.forEach(
      deferredNames.filter(awaitsRetry),
      name =>
        Effect.gen(function* () {
          const [failed] = yield* tx
            .select({ loopId: runs.loopId })
            .from(runs)
            .where(
              and(eq(runs.id, name.slice(name.lastIndexOf('/retry:') + '/retry:'.length)), eq(runs.parentRunId, run.id))
            )
            .limit(1)

          yield* resolveDeferred(
            tx,
            run.id,
            name,
            journalFailure(
              JournalChildFailed.make({
                step: name.slice('call/'.length),
                loop: failed?.loopId ?? run.loopId,
                reason: `Its "${stop.step}" stopped awaiting a retry`
              })
            )
          )
        }).pipe(
          Effect.catchIf(
            error => error instanceof ApplicationError && error.code === 'deferred_already_resolved',
            () => Effect.void
          )
        ),
      { discard: true }
    )
  })

const closeIn = (
  tx: Transaction,
  input: RunCloseInput & { readonly runId: string; readonly closedByUserId: string }
): Effect.Effect<Run, Error, Notifications | TaskProgress> =>
  Effect.gen(function* () {
    const run = yield* lockRunAfterItsSteps(tx, input.runId)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    if (run.parentRunId !== null)
      return yield* new ApplicationError(
        'run_child_not_closable',
        'A Child Run belongs to its parent; close the parent Run'
      )

    yield* stopIn(tx, run.id, `Closed as ${input.kind}`, input.closedByUserId)
    const now = yield* currentDate

    const closure: RunClosure = {
      kind: input.kind,
      ...(input.reason === undefined ? undefined : { reason: input.reason }),
      closedByUserId: input.closedByUserId,
      closedAt: now.toISOString()
    }

    yield* tx.insert(runClosures).values({
      id: createId(),
      runId: run.id,
      kind: closure.kind,
      reason: closure.reason ?? null,
      closedByUserId: closure.closedByUserId,
      createdAt: now
    })

    const [last] = yield* tx
      .select({ sequence: runEvents.sequence })
      .from(runEvents)
      .where(eq(runEvents.streamId, run.id))
      .orderBy(desc(runEvents.sequence))
      .limit(1)

    yield* tx.insert(runEvents).values({
      id: createId(),
      streamId: run.id,
      sequence: (last?.sequence ?? 0) + 1,
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      subjectJson: { kind: 'run', id: run.id },
      rootRunId: run.id,
      type: 'run.closed',
      actorJson: { actorType: 'human', actorId: closure.closedByUserId },
      occurredAt: now,
      dataJson: { type: 'run.closed', value: closure }
    })

    const [closed] = yield* tx
      .update(runs)
      .set({ latestClosureJson: closure, updatedAt: now, resourceVersion: sql`${runs.resourceVersion} + 1` })
      .where(eq(runs.id, run.id))
      .returning()

    if (closed === undefined) return yield* new ApplicationNotFoundError('Run not found')

    return runFromRow(closed)
  })
