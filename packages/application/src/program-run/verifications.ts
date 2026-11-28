import {
  createId,
  JournalStepFailed,
  journalFailure,
  type ApprovedCheck,
  type RepositoryCheck,
  type MeasureSpec,
  type ResolveSpec,
  type DeploySpec,
  type VerificationEvidence,
  journalSuccess,
  storableTests,
  testsNotRun,
  type TestsNotRun,
  type TreeEvidence
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { storable } from '@kitman/core/json'
import {
  repoBindings,
  runFiles,
  runs,
  runVerifications,
  approvedVerifications,
  verificationEvidence,
  workUnits
} from '@kitman/db'
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, notExists, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from '../db'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { rootRunCreatedAt, settleDeferred, settleWorkUnit, type Transaction } from '../program-journal'
import { deliveryOwnerOf, notify, resolveRun } from '../notifications'
import { claimableRun, unpausedRun } from '../runner-eligibility'
import { personalDeployRunnerOnline } from '../run-displays'
import {
  type ProgramLease,
  type StoreContext,
  heartbeatLease,
  leaseWorkUnit,
  replicaHasRoom,
  noLease,
  releaseLease,
  requireLease,
  requireGranted,
  anyRow,
  claimOrderBy,
  reachesEveryTeam,
  reachedWorkUnit,
  requestedBy,
  heldByClaim,
  lapsedLease,
  type TeamReach
} from './shared'
import { failedRunner, maxAgentStepAttempts } from './agent-steps'

type Verification = typeof runVerifications.$inferSelect

type LeasedVerification = { readonly verification: Verification; readonly unit: typeof workUnits.$inferSelect }

export type VerificationClaim = LeasedVerification & {
  readonly repoBinding: typeof repoBindings.$inferSelect
  /** The branch the Run's checks are compared with; the default branch when null. */
  readonly baselineBranch: string | null
  /** The claimant is the Run owner's personal Runner, so it runs a deploy's script rather than hand it back. */
  readonly runsDeployScript: boolean
}

/**
 * The Run's base branch, or, when that is a work branch Kitman made for an earlier Run, as for an offered Loop, that
 * Run's, so what the earlier Run broke is not read as already failing.
 */
const baselineBranch = (tx: Transaction, verification: Verification) =>
  Effect.gen(function* () {
    const [run] = yield* tx
      .select({ baseBranch: runs.baseBranch })
      .from(runs)
      .where(eq(runs.id, verification.runId))
      .limit(1)

    const seen = new Set<string>()
    let branch = run?.baseBranch ?? null

    while (branch !== null && !seen.has(branch)) {
      seen.add(branch)

      const [earlier] = yield* tx
        .select({ id: runs.id, baseBranch: runs.baseBranch })
        .from(runs)
        .where(
          and(
            eq(runs.repoBindingId, verification.repoBindingId),
            eq(runs.branch, branch),
            ne(runs.id, verification.runId)
          )
        )
        .orderBy(asc(runs.createdAt))
        .limit(1)

      // A Run on a ChangeRequest takes its source branch, which can be long-lived; only Kitman's own ends in a Run's id.
      if (earlier === undefined || !branch.endsWith(`/${earlier.id}`)) return branch

      branch = earlier.baseBranch
    }

    return branch
  })

export interface VerificationsStore {
  /**
   * Launches a program's `verify` Step as a verification Work Unit with the approved checks it names; a replay gets
   * back the one it launched. Refused when the repository has none of them approved.
   */
  readonly startVerification: (
    lease: ProgramLease,
    launch: {
      readonly step: string
      readonly deferredName: string
      /** The Run's head when left out. */
      readonly revision?: string
      readonly checks?: readonly string[]
      /** Run, labelled as suggested, in place of approved checks when the repository has none approved. */
      readonly suggested?: readonly ApprovedCheck[]
      /**
       * Run besides the named checks, labelled as suggested; one that matches a runnable check's name and command runs
       * as that check, and one that matches only its name is refused.
       */
      readonly extra?: readonly ApprovedCheck[]
      /** Runs a check again whose evidence at the tree failed, and records its new evidence over the failure. */
      readonly rerunFailed?: boolean
      /** Benchmarks the revision against `base`, the Run's base branch head when left out, in place of checks. */
      readonly measure?: Omit<MeasureSpec, 'base'> & { readonly base?: string }
      /** Resolves these revisions to the commits they name now, in place of checks. */
      readonly resolve?: ResolveSpec
      /** Deploys this tag with the repository's `.kitman/deploy` from its base branch head, in place of checks. */
      readonly deploy?: DeploySpec
    }
  ) => Effect.Effect<{ readonly verificationId: string }, Error>
  /** Claims the oldest verification; one whose Runner stopped renewing its lease is claimed again under a new lease. */
  readonly claimVerification: (input: {
    readonly workspaceId: string
    readonly teamIds: readonly string[]
    /** The Runner reaches every Team of the Workspace, so `teamIds` need not list them. */
    readonly everyTeam?: boolean
    /** The personal Runner also serves its owner's work in Workspaces they attached it to. */
    readonly attached?: boolean
    readonly wholeWorkspace?: boolean
    readonly runnerId: string
    readonly runnerReplicaId: string
    readonly capacitySlot: string
    readonly idempotencyKey: string
    readonly personalOwnerUserId?: string
    readonly leaseDurationSeconds?: number
    readonly now?: Date
    /** The Runner reports it benchmarks a measure; otherwise it is offered only verifications with checks. */
    readonly measures?: boolean
    /** The Runner reports it resolves revisions; otherwise it is offered no resolve. */
    readonly resolves?: boolean
    /** The Runner reports it runs a repository's deploy script; otherwise it is offered no deploy. */
    readonly deploys?: boolean
  }) => Effect.Effect<VerificationClaim | undefined, Error>
  readonly heartbeatVerification: (
    lease: ProgramLease,
    leaseDurationSeconds?: number
  ) => Effect.Effect<{ readonly settled: boolean }, Error>
  readonly releaseVerification: (lease: ProgramLease) => Effect.Effect<void, Error>
  /** Checks Kitman already holds evidence for at these trees of the verification's repository. */
  readonly knownEvidence: (
    lease: ProgramLease,
    trees: readonly string[]
  ) => Effect.Effect<
    readonly {
      readonly tree: string
      readonly name: string
      readonly command: string
      readonly unjudgedFailure?: boolean
    }[],
    Error
  >
  /** Records the evidence and resolves the Step with it, or fails the Step. */
  readonly completeVerification: (
    lease: ProgramLease,
    outcome:
      | { readonly status: 'completed'; readonly evidence: VerificationEvidence }
      | { readonly status: 'failed' | 'canceled'; readonly failureSummary: string }
  ) => Effect.Effect<void, Error>
}

export const offeredVerification = (
  q: Pick<Transaction, 'select'>,
  input: TeamReach & {
    readonly runnerId: string
    readonly personalOwnerUserId?: string | undefined
    readonly measures?: boolean | undefined
    readonly resolves?: boolean | undefined
    readonly deploys?: boolean | undefined
  },
  now: Date
) => {
  const deployWhere = (found?: SQL) =>
    q
      .select({ id: runVerifications.id })
      .from(runVerifications)
      .where(and(eq(runVerifications.id, workUnits.id), isNotNull(runVerifications.deployJson), found))

  const foundDeploy = deployWhere(isNotNull(runVerifications.deployScriptFoundAt))

  return and(
    eq(workUnits.kind, 'verification'),
    eq(workUnits.status, 'active'),
    reachedWorkUnit(q, input, false),
    claimableRun(q, workUnits.runId, input),
    unpausedRun(workUnits.runId),
    or(isNull(workUnits.leaseExpiresAt), lte(workUnits.leaseExpiresAt, now)),
    // A Runner from before measures would decode the Work Unit as one with no checks, and fail it.
    input.measures === true
      ? undefined
      : notExists(
          q
            .select({ id: runVerifications.id })
            .from(runVerifications)
            .where(and(eq(runVerifications.id, workUnits.id), isNotNull(runVerifications.measureJson)))
        ),
    // A Runner from before resolves would run it as a verification with no checks, and report no commits.
    input.resolves === true
      ? undefined
      : notExists(
          q
            .select({ id: runVerifications.id })
            .from(runVerifications)
            .where(and(eq(runVerifications.id, workUnits.id), isNotNull(runVerifications.resolveJson)))
        ),
    // Any deploying Runner can find there is no script; one found runs with its Runner's own credentials, so only the
    // Run owner's personal Runner is offered it then.
    input.deploys !== true
      ? notExists(deployWhere())
      : input.personalOwnerUserId === undefined
        ? notExists(foundDeploy)
        : or(notExists(foundDeploy), requestedBy(q, workUnits.runId, input.personalOwnerUserId))
  )
}

export const verificationsStore = ({ db, noticed, storedFailureSummary }: StoreContext): VerificationsStore => ({
  startVerification: (lease, launch) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(
          tx,
          lease,
          launch.deploy !== undefined ? 'publish_release' : launch.measure === undefined ? 'verify' : 'measure'
        )

        const [launched] = yield* tx
          .select({ id: runVerifications.id })
          .from(runVerifications)
          .where(and(eq(runVerifications.runId, run.id), eq(runVerifications.deferredName, launch.deferredName)))
          .limit(1)

        if (launched !== undefined) return { verificationId: launched.id }

        if (run.repoBindingId === null)
          return yield* new ApplicationError('step_refused', 'The Run has no repository to verify')

        const approved = yield* tx
          .select()
          .from(approvedVerifications)
          .where(eq(approvedVerifications.repoBindingId, run.repoBindingId))
          .orderBy(asc(approvedVerifications.name))

        const [repository] = yield* tx
          .select({ defaultTargetBranch: repoBindings.defaultTargetBranch })
          .from(repoBindings)
          .where(eq(repoBindings.id, run.repoBindingId))
          .limit(1)

        const baseHead = `origin/${run.baseBranch ?? repository?.defaultTargetBranch ?? 'HEAD'}`
        const revision = launch.revision ?? run.headRevision ?? baseHead

        if (launch.resolve !== undefined || launch.deploy !== undefined) {
          const verificationId = createId()

          yield* tx.insert(workUnits).values({
            id: verificationId,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            kind: 'verification',
            rootRunCreatedAt: rootRunCreatedAt(run.id)
          })
          yield* tx.insert(runVerifications).values({
            id: verificationId,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            repoBindingId: run.repoBindingId,
            step: launch.step,
            deferredName: launch.deferredName,
            revision: baseHead,
            checksJson: [],
            ...(launch.resolve === undefined ? undefined : { resolveJson: launch.resolve }),
            ...(launch.deploy === undefined ? undefined : { deployJson: launch.deploy })
          })

          return { verificationId }
        }

        if (launch.measure !== undefined) {
          const verificationId = createId()

          yield* tx.insert(workUnits).values({
            id: verificationId,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            kind: 'verification',
            rootRunCreatedAt: rootRunCreatedAt(run.id)
          })
          yield* tx.insert(runVerifications).values({
            id: verificationId,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            repoBindingId: run.repoBindingId,
            step: launch.step,
            deferredName: launch.deferredName,
            revision,
            checksJson: [],
            measureJson: { ...launch.measure, base: launch.measure.base ?? baseHead }
          })

          return { verificationId }
        }

        const suggested =
          approved.every(check => check.pipeline) && launch.checks === undefined
            ? (launch.suggested ?? []).map(check => ({ ...check, suggested: true }))
            : []

        const runnable: readonly RepositoryCheck[] =
          suggested.length > 0
            ? suggested
            : approved.map(check => ({
                name: check.name,
                command: check.command,
                ...(check.workingDirectory === null ? undefined : { workingDirectory: check.workingDirectory }),
                ...(check.pipeline ? { pipeline: true } : undefined),
                ...(check.readsTarget ? { readsTarget: true } : undefined)
              }))

        const sameName = (extra: ApprovedCheck) => runnable.find(check => check.name === extra.name)

        const clashing = (launch.extra ?? []).filter(extra => {
          const found = sameName(extra)

          return (
            found !== undefined &&
            (found.command !== extra.command || found.workingDirectory !== extra.workingDirectory)
          )
        })

        if (clashing.length > 0)
          return yield* new ApplicationError(
            'step_refused',
            `Already a check of this repository with another command: ${clashing.map(check => check.name).join(', ')}`
          )

        const extras = (launch.extra ?? []).filter(extra => sameName(extra) === undefined)

        const named = [
          ...new Set([
            ...(launch.checks ?? runnable.flatMap(check => (check.pipeline === true ? [] : [check.name]))),
            ...(launch.extra ?? []).flatMap(extra => (sameName(extra) === undefined ? [] : [extra.name]))
          ])
        ]

        const unapproved = named.filter(name => !runnable.some(check => check.name === name))

        if ((named.length === 0 && extras.length === 0) || unapproved.length > 0)
          return yield* new ApplicationError(
            'step_refused',
            named.length > 0
              ? `Not approved for this repository: ${unapproved.join(', ')}`
              : approved.length === 0
                ? 'The repository has no approved verifications; approve some with kitman verify add'
                : "The repository's approved verifications are all pipeline checks, which a verify that names no checks leaves out; name them, or approve other checks with kitman verify add"
          )

        const verificationId = createId()

        yield* tx.insert(workUnits).values({
          id: verificationId,
          workspaceId: run.workspaceId,
          teamId: run.teamId,
          runId: run.id,
          kind: 'verification',
          rootRunCreatedAt: rootRunCreatedAt(run.id)
        })
        yield* tx.insert(runVerifications).values({
          id: verificationId,
          workspaceId: run.workspaceId,
          teamId: run.teamId,
          runId: run.id,
          repoBindingId: run.repoBindingId,
          step: launch.step,
          deferredName: launch.deferredName,
          revision,
          checksJson: [
            ...runnable.filter(check => named.includes(check.name)),
            ...extras.map(check => ({ ...check, suggested: true }))
          ],
          rerunFailed: launch.rerunFailed === true
        })

        return { verificationId }
      })
    ),
  claimVerification: input =>
    input.teamIds.length === 0 && !reachesEveryTeam(input) && input.attached !== true
      ? Effect.undefined
      : Effect.gen(function* () {
          const now = input.now ?? (yield* currentDate)

          const heldWhere = and(eq(workUnits.kind, 'verification'), heldByClaim(input, now))

          const offeredWhere = (q: Pick<Transaction, 'select'>) => offeredVerification(q, input, now)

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
              const leased = () =>
                tx
                  .select({ verification: runVerifications, unit: workUnits })
                  .from(runVerifications)
                  .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))

              const [held] = yield* leased().where(heldWhere).limit(1)

              const [offered] =
                held === undefined && (yield* replicaHasRoom(tx, input.runnerReplicaId, now))
                  ? yield* leased()
                      .where(offeredWhere(tx))
                      .orderBy(...claimOrderBy(now))
                      .for('update', { skipLocked: true })
                      .limit(1)
                  : [undefined]

              const candidate = held ?? offered

              if (candidate === undefined) return undefined

              const { verification, unit } = candidate
              const lost = held === undefined && unit.leaseId !== null

              if (lost && verification.attempt >= maxAgentStepAttempts) {
                yield* failOutOfAttempts(tx, verification, now)

                return undefined
              }

              const claimed =
                held ??
                (yield* Effect.gen(function* () {
                  const leasedUnit = yield* leaseWorkUnit(tx, unit, input, now)

                  const [counted] = lost ? yield* countAttempt(tx, verification, now) : [verification]

                  return leasedUnit === undefined || counted === undefined
                    ? undefined
                    : { verification: counted, unit: leasedUnit }
                }))

              if (claimed === undefined) return undefined

              const [repoBinding] = yield* tx
                .select()
                .from(repoBindings)
                .where(eq(repoBindings.id, claimed.verification.repoBindingId))
                .limit(1)

              if (repoBinding === undefined) return yield* new ApplicationNotFoundError('RepoBinding not found')

              const runsDeployScript =
                claimed.verification.deployJson !== null &&
                input.deploys === true &&
                input.personalOwnerUserId !== undefined &&
                (yield* requester(tx, claimed.verification.runId)) === input.personalOwnerUserId

              if (runsDeployScript)
                yield* noticed(
                  resolveRun(claimed.verification.runId, ['no_runner'], deployWaitCause(claimed.verification.id))
                )

              return {
                ...claimed,
                repoBinding,
                baselineBranch: yield* baselineBranch(tx, claimed.verification),
                runsDeployScript
              }
            })
          )
        }),
  heartbeatVerification: (lease, leaseDurationSeconds) =>
    heartbeatLease(db, lease, 'verification', leaseDurationSeconds),
  releaseVerification: lease => Effect.asVoid(releaseLease(db, lease, 'verification')),
  knownEvidence: (lease, trees) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const verification = yield* requireVerificationLease(tx, lease)

        if (trees.length === 0) return []

        const known = yield* tx
          .select({
            tree: verificationEvidence.treeFingerprint,
            name: verificationEvidence.name,
            command: verificationEvidence.command,
            status: verificationEvidence.status,
            readsTarget: verificationEvidence.readsTarget,
            testsJson: verificationEvidence.testsJson
          })
          .from(verificationEvidence)
          .where(
            and(
              eq(verificationEvidence.repoBindingId, verification.repoBindingId),
              inArray(verificationEvidence.treeFingerprint, [...trees])
            )
          )

        // A pipeline can fail on its network or services, so its failure is run again rather than reused.
        return known.flatMap(({ status, readsTarget: ofTarget, testsJson, ...entry }) =>
          ofTarget || readsTarget(verification, entry) || (status === 'failed' && reruns(verification, entry))
            ? []
            : [
                status === 'failed' && testsJson?.environmentJudged !== true
                  ? { ...entry, unjudgedFailure: true }
                  : entry
              ]
        )
      })
    ),
  completeVerification: (lease, reported) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        // A check's output can hold raw bytes, such as a failing assertion printing a gzip body, which Postgres refuses.
        // SAFETY: storable keeps every key, array and non-string value, and only drops characters from strings.
        const outcome = storable(withStorableTestIds(reported)) as typeof reported

        const [current] = yield* tx
          .select({ status: runVerifications.status })
          .from(runVerifications)
          .where(eq(runVerifications.id, lease.workUnitId))
          .limit(1)

        // Whichever settles first wins; a later report for a settled verification is a no-op.
        if (current !== undefined && current.status !== 'waiting') return
        const verification = yield* requireVerificationLease(tx, lease)
        const now = yield* currentDate

        if (
          outcome.status === 'completed' &&
          verification.deployJson !== null &&
          outcome.evidence.deployed === undefined &&
          outcome.evidence.deployScriptFound === true
        ) {
          if (verification.deployScriptFoundAt !== null)
            return yield* new ApplicationError('evidence_missing', 'The deploy script was already found; run it')

          yield* tx
            .update(runVerifications)
            .set({ deployScriptFoundAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          yield* tx
            .update(workUnits)
            .set({ ...noLease, updatedAt: now })
            .where(eq(workUnits.id, verification.id))

          return yield* noticed(noticeIfNoDeployRunner(tx, verification, now))
        }

        yield* settleWorkUnit(tx, verification.id, outcome.status, now)

        if (outcome.status !== 'completed') {
          const failureSummary = yield* storedFailureSummary(verification.runId, outcome.failureSummary)

          yield* tx
            .update(runVerifications)
            .set({
              status: outcome.status,
              failureSummary,
              completedAt: now,
              updatedAt: now
            })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(
            tx,
            verification.runId,
            verification.deferredName,
            journalFailure(JournalStepFailed.make({ step: verification.step, reason: failureSummary })),
            now
          )
        }

        if (verification.deployJson !== null) {
          const { deployed } = outcome.evidence

          if (deployed === undefined)
            return yield* new ApplicationError('evidence_missing', 'A deploy came back without what the script did')

          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: deployed, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(deployed), now)
        }

        if (verification.resolveJson !== null) {
          const { resolved } = outcome.evidence

          if (resolved === undefined || resolved.commits.length !== verification.resolveJson.revisions.length)
            return yield* new ApplicationError(
              'evidence_missing',
              'A resolve came back without a commit for each revision'
            )

          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: resolved, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(resolved), now)
        }

        if (verification.measureJson !== null) {
          const { measurement } = outcome.evidence

          if (measurement === undefined)
            return yield* new ApplicationError('evidence_missing', 'A measurement came back without its samples')

          yield* tx
            .update(runVerifications)
            .set({
              status: 'completed',
              treeFingerprint: outcome.evidence.head.tree,
              resultJson: measurement,
              completedAt: now,
              updatedAt: now
            })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(
            tx,
            verification.runId,
            verification.deferredName,
            journalSuccess(measurement),
            now
          )
        }

        const { head, baseline } = outcome.evidence
        yield* requireCheckFiles(tx, verification, outcome.evidence)
        yield* recordEvidence(tx, verification, head)

        if (baseline !== undefined) yield* recordEvidence(tx, verification, baseline)
        const result = yield* verifyResult(tx, verification, head, baseline?.tree)

        yield* tx
          .update(runVerifications)
          .set({
            status: 'completed',
            treeFingerprint: head.tree,
            baselineTreeFingerprint: baseline?.tree ?? null,
            resultJson: result,
            completedAt: now,
            updatedAt: now
          })
          .where(eq(runVerifications.id, verification.id))

        yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(result), now)
      })
    )
})

/** Locks the verification and then its Work Unit, failing unless `lease` still holds it. */
export const requireVerificationLease = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const [verification] = yield* tx
      .select()
      .from(runVerifications)
      .where(eq(runVerifications.id, lease.workUnitId))
      .for('update')
      .limit(1)

    if (verification === undefined) return yield* new ApplicationNotFoundError('Verification not found')
    yield* requireLease(tx, lease, 'verification')

    return verification
  })

const deployWaitCause = (verificationId: string) => `deploy:${verificationId}`

/** Tells the Run's owner when a found deploy script waits for their personal Runner and none is online. */
const noticeIfNoDeployRunner = (tx: Transaction, verification: Verification, now: Date) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, verification.runId)).limit(1)
    const owner = run === undefined ? undefined : deliveryOwnerOf(run)

    if (run === undefined || owner === undefined) return

    if (yield* personalDeployRunnerOnline(tx, { workspaceId: run.workspaceId, ownerUserId: owner, now })) return

    yield* notify(tx, {
      run,
      kind: 'no_runner',
      cause: deployWaitCause(verification.id),
      shown: 'no personal Runner online to run .kitman/deploy'
    })
  })

const requester = (tx: Transaction, runId: string) =>
  Effect.map(
    tx.select({ trigger: runs.triggerJson }).from(runs).where(eq(runs.id, runId)).limit(1),
    ([run]) => run?.trigger.metadata?.requestedByUserId
  )

const countAttempt = (tx: Transaction, verification: Verification, now: Date) =>
  tx
    .update(runVerifications)
    .set({ attempt: verification.attempt + 1, updatedAt: now })
    .where(eq(runVerifications.id, verification.id))
    .returning()

/** One whose Runners kept stopping fails at the agent Step's limit rather than being offered forever. */
const failOutOfAttempts = (tx: Transaction, verification: Verification, now: Date) =>
  Effect.gen(function* () {
    const reason = `${failedRunner}, and the verification ran out of attempts`

    yield* tx
      .update(runVerifications)
      .set({ status: 'failed', failureSummary: reason, completedAt: now, updatedAt: now })
      .where(eq(runVerifications.id, verification.id))
    yield* settleWorkUnit(tx, verification.id, 'failed', now)
    yield* settleDeferred(
      tx,
      verification.runId,
      verification.deferredName,
      journalFailure(JournalStepFailed.make({ step: verification.step, reason })),
      now
    )
  })

/** Locks the verifications whose leases lapsed, each followed by its Work Unit. */
export const lockExpiredVerifications = (tx: Transaction, now: Date) =>
  tx
    .select({ verification: runVerifications, unit: workUnits })
    .from(runVerifications)
    .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
    .where(and(sql`${workUnits.kind} = 'verification' AND ${workUnits.status} = 'active'`, lapsedLease(now)))
    .orderBy(asc(runVerifications.id))
    .for('update', { skipLocked: true })
    .limit(100)

/** Offers an expired verification again as its next attempt, or fails it once it has used its last. */
export const expireVerificationLease = (tx: Transaction, { verification }: LeasedVerification, now: Date) =>
  verification.attempt >= maxAgentStepAttempts
    ? failOutOfAttempts(tx, verification, now)
    : Effect.andThen(
        tx
          .update(workUnits)
          .set({ ...noLease, updatedAt: now })
          .where(eq(workUnits.id, verification.id)),
        countAttempt(tx, verification, now)
      )

/** Fails unless every file the evidence lists was kept by this verification. */
const requireCheckFiles = (tx: Transaction, verification: Verification, evidence: VerificationEvidence) =>
  Effect.gen(function* () {
    const fileIds = [
      ...new Set([...evidence.head.checks, ...(evidence.baseline?.checks ?? [])].flatMap(check => check.fileIds ?? []))
    ]

    if (fileIds.length === 0) return

    const kept = yield* tx
      .select({ id: runFiles.id })
      .from(runFiles)
      .where(
        and(
          eq(runFiles.workspaceId, verification.workspaceId),
          eq(runFiles.runId, verification.runId),
          eq(runFiles.verificationId, verification.id),
          inArray(runFiles.id, fileIds)
        )
      )

    if (kept.length !== fileIds.length) return yield* new ApplicationNotFoundError('Run File not found')
  })

const isPipelineCheck = (
  verification: Pick<Verification, 'checksJson'>,
  evidence: { readonly name: string; readonly command: string }
) =>
  verification.checksJson.some(
    check => check.pipeline === true && check.name === evidence.name && check.command === evidence.command
  )

/** Whether this check reads the target branch, so its evidence belongs to the verification that ran it. */
const readsTarget = (
  verification: Pick<Verification, 'checksJson'>,
  evidence: { readonly name: string; readonly command: string }
) =>
  verification.checksJson.some(
    check => check.readsTarget === true && check.name === evidence.name && check.command === evidence.command
  )

/** Whether a failure of this check at a tree is run again, and its new evidence recorded over the failure. */
const reruns = (
  verification: Pick<Verification, 'checksJson' | 'rerunFailed'>,
  evidence: { readonly name: string; readonly command: string }
) => verification.rerunFailed || isPipelineCheck(verification, evidence)

const treeWithStorableTestIds = (tree: TreeEvidence): TreeEvidence => ({
  ...tree,
  checks: tree.checks.map(({ tests, ...check }) =>
    tests === undefined ? check : { ...check, tests: storableTests(tests) }
  )
})

/** `reported` with its skipped tests' ids escaped, so storing it keeps them distinct and matching their digests. */
const withStorableTestIds = (reported: Parameters<VerificationsStore['completeVerification']>[1]): typeof reported =>
  reported.status !== 'completed'
    ? reported
    : {
        ...reported,
        evidence: {
          ...reported.evidence,
          head: treeWithStorableTestIds(reported.evidence.head),
          ...(reported.evidence.baseline === undefined
            ? undefined
            : { baseline: treeWithStorableTestIds(reported.evidence.baseline) })
        }
      }

/**
 * One EvidenceRef per check at a tree; evidence a tree already has is kept, save a failure run again. A check that reads
 * the target gets a row of its own per verification.
 */
// ponytail: two verifications of one new tree may both run its checks; the first recorded wins. Lock per tree if that costs.
const recordEvidence = (tx: Transaction, verification: Verification, evidence: TreeEvidence) =>
  Effect.gen(function* () {
    const rows = evidence.checks.map(check => ({
      id: createId(),
      workspaceId: verification.workspaceId,
      teamId: verification.teamId,
      repoBindingId: verification.repoBindingId,
      treeFingerprint: evidence.tree,
      revision: evidence.revision,
      name: check.name,
      command: check.command,
      status: check.status,
      ...(check.exitCode === undefined ? undefined : { exitCode: check.exitCode }),
      durationMs: check.durationMs,
      outputTail: check.outputTail,
      verificationId: verification.id,
      fileIds: [...(check.fileIds ?? [])],
      ...(check.tests === undefined ? undefined : { testsJson: check.tests })
    }))

    const ofTarget = rows.filter(row => readsTarget(verification, row)).map(row => ({ ...row, readsTarget: true }))

    // A check runs over its stored failure only when that is to be rerun or no fresh service judged it.
    const replaces = (row: (typeof rows)[number]) =>
      reruns(verification, row) || row.status === 'passed' || row.testsJson?.environmentJudged === true

    const rerun = rows.filter(row => !readsTarget(verification, row) && replaces(row))
    const others = rows.filter(row => !readsTarget(verification, row) && !replaces(row))

    if (others.length > 0) yield* tx.insert(verificationEvidence).values(others).onConflictDoNothing()

    if (rerun.length > 0)
      yield* tx
        .insert(verificationEvidence)
        .values(rerun)
        .onConflictDoUpdate({
          target: [
            verificationEvidence.repoBindingId,
            verificationEvidence.treeFingerprint,
            verificationEvidence.name,
            verificationEvidence.command
          ],
          targetWhere: sql`${verificationEvidence.readsTarget} = false`,
          set: {
            revision: sql`excluded.revision`,
            status: sql`excluded.status`,
            exitCode: sql`excluded.exit_code`,
            durationMs: sql`excluded.duration_ms`,
            outputTail: sql`excluded.output_tail`,
            verificationId: sql`excluded.verification_id`,
            fileIds: sql`excluded.file_ids`,
            testsJson: sql`excluded.tests_json`
          },
          setWhere: eq(verificationEvidence.status, 'failed')
        })

    if (ofTarget.length > 0) yield* tx.insert(verificationEvidence).values(ofTarget)
  })

/**
 * Each approved check's evidence at the head tree; a failure the baseline tree shares is pre-existing, and `notRun`
 * names the tests the head skipped that the baseline ran or did not have.
 */
export const verificationChecks = (
  db: KitmanDbValue | Transaction,
  verification: Pick<typeof runVerifications.$inferSelect, 'id' | 'repoBindingId' | 'checksJson'>,
  headTree: string,
  baselineTree: string | undefined
) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(verificationEvidence)
      .where(
        and(
          eq(verificationEvidence.repoBindingId, verification.repoBindingId),
          inArray(
            verificationEvidence.treeFingerprint,
            baselineTree === undefined ? [headTree] : [headTree, baselineTree]
          )
        )
      )

    // A check that reads the target shows only what this verification found.
    const at = (tree: string, check: ApprovedCheck) =>
      rows.find(
        row =>
          row.treeFingerprint === tree &&
          row.name === check.name &&
          row.command === check.command &&
          (readsTarget(verification, check)
            ? row.readsTarget && row.verificationId === verification.id
            : !row.readsTarget)
      )

    const heads = verification.checksJson.map(check => at(headTree, check))
    // A test one check skipped ran at the head when another check ran it.
    const ranAtHead = new Set(heads.flatMap(head => head?.testsJson?.ranDigests ?? []))

    return verification.checksJson.map((check, index) => {
      const head = heads[index]
      const baseline = baselineTree === undefined ? undefined : at(baselineTree, check)

      return {
        check,
        head,
        preExisting: head?.status === 'failed' && baseline?.status === 'failed',
        notRun: testsNotRun(head?.testsJson ?? undefined, baseline?.testsJson ?? undefined, ranAtHead)
      }
    })
  })

/** The `verify` Step's result, as the program receives it. */
const verifyResult = (
  tx: Transaction,
  verification: Verification,
  checked: { readonly revision: string; readonly tree: string },
  baselineTree: string | undefined
) =>
  Effect.gen(function* () {
    const headTree = checked.tree
    const checks = yield* verificationChecks(tx, verification, headTree, baselineTree)
    const missing = checks.filter(entry => entry.head === undefined).map(entry => entry.check.name)

    if (missing.length > 0)
      return yield* new ApplicationError(
        'evidence_missing',
        `No evidence at tree ${headTree} for: ${missing.join(', ')}`
      )

    const recorded = checks.flatMap(({ check, head, preExisting, notRun }) =>
      head === undefined
        ? []
        : [
            {
              name: head.name,
              command: head.command,
              status: head.status,
              preExisting,
              durationMs: head.durationMs,
              evidenceId: head.id,
              ...(head.status === 'failed'
                ? { outputTail: head.outputTail, ...failedTestsField(head) }
                : environmentFailureField(head)),
              ...(check.suggested === true ? { suggested: true } : undefined),
              ...notRunFields(notRun)
            }
          ]
    )

    return {
      // The commit the Runner checked: a branch asked for may have moved on since.
      revision: checked.revision,
      tree: headTree,
      passed: recorded.every(check => check.status === 'passed' || check.preExisting),
      ...(baselineTree === undefined ? { unchanged: true } : undefined),
      checks: recorded
    }
  })

export const failedTestsField = (evidence: Pick<typeof verificationEvidence.$inferSelect, 'testsJson'>) => ({
  ...(evidence.testsJson?.failedTests === undefined ? undefined : { failedTests: evidence.testsJson.failedTests }),
  ...environmentFailureField(evidence)
})

const environmentFailureField = (evidence: Pick<typeof verificationEvidence.$inferSelect, 'testsJson'>) =>
  evidence.testsJson?.environmentFailure === undefined
    ? undefined
    : { environmentFailure: evidence.testsJson.environmentFailure }

/** The tests verify never ran, as evidence lists them; left out when there are none. */
export const notRunFields = (notRun: TestsNotRun | undefined) => ({
  ...(notRun === undefined || notRun.skippedSinceBaseline.length === 0
    ? undefined
    : { skippedSinceBaseline: notRun.skippedSinceBaseline }),
  ...(notRun === undefined || notRun.newNotRun.length === 0 ? undefined : { newNotRun: notRun.newNotRun })
})
