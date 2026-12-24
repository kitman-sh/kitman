import { claimRankOf, compareClaimOrder, type RunnerCapability } from '@kitman/core/run-queue'
import { currentDate } from '@kitman/core/time'
import { claimedKinds, type WorkUnitClaimInput } from '@kitman/core'
import { kitVersions, runs, runVerifications, stepAttempts, workUnits, type WorkUnitKind } from '@kitman/db'
import { and, eq, isNotNull, like, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import { judgementPrefix } from '../oversight'
import { settleAgentStep, type Transaction } from '../program-journal'
import { onlineRunnersIn, unrunnable, verificationNeed, verificationNeedColumns, type WorkNeed } from '../runner-fit'
import { offeredFinishedJudgement, offeredStep, requireStepLease } from './agent-steps'
import { offeredOrchestration } from './lifecycle'
import { stepHarnesses } from './queue'
import {
  claimOrderBy,
  claimOverdueSince,
  claimPriority,
  claimShips,
  claimUrgency,
  heldByClaim,
  replicaHasRoom,
  runRequester,
  type ClaimScope,
  type ProgramLease,
  type StoreContext,
  type TeamReach
} from './shared'
import { offeredVerification } from './verifications'

/** A kind of Work Unit, with a completed Run's Judgement apart from the agent Steps that move a Run forward. */
export type ClaimKind = WorkUnitKind | 'finished_judgement'

/** `takesVerifications: false` while the Runner process runs as many Verifications as it may. */
type TakesVerifications = { readonly takesVerifications?: boolean }

type Claimant = TeamReach & {
  readonly runnerId: string
  readonly personalOwnerUserId?: string
  readonly harnesses: readonly string[]
  readonly defaultHarness?: string
  readonly sandboxBackends: readonly string[]
  /** The Runner benchmarks a measure. */
  readonly measures: boolean
  /** The Runner resolves revisions. */
  readonly resolves?: boolean
  /** The Runner runs a repository's deploy script. */
  readonly deploys?: boolean
  /** The Runner reads tags for versions. */
  readonly readsVersions?: boolean
  /** The Runner compares revisions' histories. */
  readonly compares?: boolean
  /** The Runner runs a repository's approved commands. */
  readonly runsCommands?: boolean
  /** The Runner reads the Repository Profile at a Run's base branch head. */
  readonly readsProfiles?: boolean
  /** The Runner runs a verify isolated. */
  readonly isolates?: boolean
  /** The Runner applies a merged change. */
  readonly appliesChanges?: boolean
  readonly now?: Date
}

/** Work a Runner reaches but cannot run, for want of a capability no online Runner that reaches it has. */
export interface WorkWaitingOnRunner {
  readonly workUnitId: string
  readonly runId: string
  readonly step: string
  readonly capability: RunnerCapability
  /** Why no online Runner can run it, naming the Runners that reach it. */
  readonly why: string
}

type VerificationCapability = Exclude<RunnerCapability, 'applyChange'>

const VerificationCapabilities: readonly VerificationCapability[] = [
  'compare',
  'deploy',
  'measure',
  'resolve',
  'versions',
  'command',
  'profile',
  'isolate'
]

const capabilityOf = (claimant: Claimant): Record<VerificationCapability, boolean> => ({
  compare: claimant.compares === true,
  deploy: claimant.deploys === true,
  measure: claimant.measures,
  resolve: claimant.resolves === true,
  versions: claimant.readsVersions === true,
  command: claimant.runsCommands === true,
  profile: claimant.readsProfiles === true,
  isolate: claimant.isolates === true
})

const needsCapability: Record<VerificationCapability, SQL | undefined> = {
  compare: isNotNull(runVerifications.compareJson),
  deploy: isNotNull(runVerifications.deployJson),
  measure: isNotNull(runVerifications.measureJson),
  resolve: isNotNull(runVerifications.resolveJson),
  versions: isNotNull(runVerifications.versionsJson),
  command: isNotNull(runVerifications.commandJson),
  profile: or(isNotNull(runVerifications.requestJson), isNotNull(runVerifications.commandJson)),
  isolate: sql`(${runVerifications.requestJson} ->> 'isolated') = 'true'`
}

export interface ClaimOrderStore {
  /**
   * What to claim, in turn, for this Runner: the kind of the first work in the claim order (`compareClaimOrder`)
   * comes first, whatever the kind, and a completed Run's Judgement after all that moves a Run forward. A lease the
   * claim already holds, from a retry, is the only kind: claiming anything else would take a second Work Unit for the
   * slot, and it comes back whatever kinds the claim takes. With `heldOnly` there is no other.
   */
  readonly claimOrder: (
    input: Claimant &
      Pick<WorkUnitClaimInput, 'takesVerifications' | 'takesAgentSteps'> & {
        readonly idempotencyKey: string
        readonly heldOnly?: boolean | undefined
      }
  ) => Effect.Effect<readonly ClaimKind[], Error>
  /**
   * The work this Runner would be offered if it had every capability, that needs one it lacks and that no online Runner
   * can run: what waits on its version, the oldest 20 of each kind in the claim order. None for a Runner with every capability.
   */
  readonly workWaitingOnRunner: (claimant: Claimant) => Effect.Effect<readonly WorkWaitingOnRunner[], Error>
  /**
   * Cancels the completed Run's Judgement `lease` holds when its replica has no room left and work that moves a Run
   * forward waits for this Runner, so that work takes the slot. True when it was canceled. `claimant` is read only for
   * such a Judgement. A process that takes no Verifications keeps the slot for a waiting Verification.
   */
  readonly yieldFinishedJudgement: (
    lease: ProgramLease,
    claimant: Effect.Effect<Claimant, Error>,
    options?: TakesVerifications
  ) => Effect.Effect<boolean, Error>
}

const yieldedReason = 'It gave its Runner slot to a Run still working'

const overdueSinceColumn = 'overdue_since'

/** Orders by the selected `overdueSince`, so the query tallies its queue once rather than again in its ORDER BY. */
const unitsOrderBy = (now: Date, scope: ClaimScope) => claimOrderBy(now, scope, sql.raw(overdueSinceColumn))

const units = (q: Pick<Transaction, 'select'>, now: Date, scope: ClaimScope) =>
  q
    .select({
      kind: workUnits.kind,
      claimRank: workUnits.claimRank,
      ships: claimShips,
      urgency: claimUrgency(now),
      overdueSince: claimOverdueSince(now, scope).as(overdueSinceColumn),
      priority: claimPriority,
      rootRunCreatedAt: workUnits.rootRunCreatedAt,
      createdAt: workUnits.createdAt,
      id: workUnits.id
    })
    .from(workUnits)

const oldest = (q: Pick<Transaction, 'select'>, now: Date, scope: ClaimScope, where: SQL | undefined) =>
  units(q, now, scope)
    .where(where)
    .orderBy(...unitsOrderBy(now, scope))
    .limit(1)

const oldestStep = (q: Pick<Transaction, 'select'>, now: Date, scope: ClaimScope, where: SQL | undefined) =>
  units(q, now, scope)
    .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
    .where(where)
    .orderBy(...unitsOrderBy(now, scope))
    .limit(1)

/** The first Work Unit of each kind that moves a Run forward and that this Runner can claim. */
const liveHeads = (q: Pick<Transaction, 'select'>, input: Claimant, now: Date, options: TakesVerifications = {}) =>
  Effect.all([
    oldest(q, now, input, offeredOrchestration(q, input, now)),
    oldestStep(q, now, input, offeredStep(q, input, now)),
    options.takesVerifications === false
      ? Effect.succeed([])
      : oldest(q, now, input, offeredVerification(q, input, now))
  ])

export const claimOrderStore = ({ db, noticed }: StoreContext): ClaimOrderStore => ({
  claimOrder: input =>
    Effect.gen(function* () {
      const now = input.now ?? (yield* currentDate)

      const [held] = yield* db.select({ kind: workUnits.kind }).from(workUnits).where(heldByClaim(input, now)).limit(1)

      if (held !== undefined) return [held.kind]

      if (input.heldOnly === true) return []

      const [[orchestration, step, verification], judgement] = yield* Effect.all([
        liveHeads(db, input, now, input),
        oldestStep(db, now, input, offeredFinishedJudgement(db, input, now))
      ])

      const heads = [...orchestration, ...step, ...verification]
        .map(head => ({ ...head, rank: claimRankOf(head.claimRank, head.ships) }))
        .toSorted(compareClaimOrder)

      const kinds: readonly ClaimKind[] = heads.map(head => head.kind)

      return claimedKinds(judgement.length > 0 ? [...kinds, 'finished_judgement'] : kinds, input)
    }),
  workWaitingOnRunner: claimant =>
    Effect.gen(function* () {
      const has = capabilityOf(claimant)
      const lacked = VerificationCapabilities.filter(capability => !has[capability])
      const now = claimant.now ?? (yield* currentDate)

      const unitColumns = {
        id: workUnits.id,
        runId: workUnits.runId,
        workspaceId: workUnits.workspaceId,
        teamId: workUnits.teamId,
        devFor: kitVersions.deployedForUserId,
        devStatus: kitVersions.status
      }

      const verifications =
        lacked.length === 0
          ? []
          : yield* db
              .select({ ...unitColumns, step: runVerifications.step, ...verificationNeedColumns })
              .from(workUnits)
              .innerJoin(runVerifications, eq(runVerifications.id, workUnits.id))
              .innerJoin(runs, eq(runs.id, workUnits.runId))
              .leftJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
              .where(
                and(
                  offeredVerification(
                    db,
                    {
                      ...claimant,
                      measures: true,
                      resolves: true,
                      deploys: true,
                      readsVersions: true,
                      compares: true,
                      runsCommands: true,
                      readsProfiles: true,
                      isolates: true
                    },
                    now
                  ),
                  or(...lacked.map(capability => needsCapability[capability]))
                )
              )
              .orderBy(...claimOrderBy(now, claimant))
              .limit(20)

      const steps =
        claimant.appliesChanges === true
          ? []
          : yield* db
              .select({
                ...unitColumns,
                step: stepAttempts.stepKey,
                harnesses: stepHarnesses,
                sandbox: sql<string | null>`${stepAttempts.launchJson}->>'sandbox'`,
                requestedByUserId: runRequester
              })
              .from(workUnits)
              .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
              .innerJoin(runs, eq(runs.id, workUnits.runId))
              .leftJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
              .where(
                and(
                  offeredStep(db, { ...claimant, appliesChanges: true }, now),
                  sql`${stepAttempts.launchJson}->'applyChange' IS NOT NULL`
                )
              )
              .orderBy(...claimOrderBy(now, claimant))
              .limit(20)

      const waiting = [
        ...steps.map(({ harnesses, sandbox, ...step }) => ({
          ...step,
          need: {
            kind: 'agent_step',
            harnesses: harnesses ?? [null],
            sandbox,
            capability: 'applyChange'
          } satisfies WorkNeed
        })),
        ...verifications.map(row => ({ ...row, need: verificationNeed(row) }))
      ]

      const onlineIn = yield* onlineRunnersIn(db, waiting, now)

      return waiting.flatMap(work => {
        const fit = unrunnable(
          onlineIn.get(work.workspaceId) ?? [],
          { ...work, heldFor: work.devStatus === 'dev' ? work.devFor : null },
          work.need
        )

        const onThisRunner = fit?.lacking.some(
          runner => runner.runnerId === claimant.runnerId && runner.lack.kind === 'capability'
        )

        return fit === undefined || work.need.capability === undefined || onThisRunner !== true
          ? []
          : [
              {
                workUnitId: work.id,
                runId: work.runId,
                step: work.step,
                capability: work.need.capability,
                why: fit.why
              }
            ]
      })
    }),
  yieldFinishedJudgement: (lease, claimant, options) =>
    Effect.gen(function* () {
      // Read without a lock: nearly every agent Step heartbeating here is not a completed Run's Judgement.
      const [judging] = yield* db
        .select({ id: stepAttempts.id })
        .from(stepAttempts)
        .innerJoin(runs, eq(runs.id, stepAttempts.runId))
        .where(
          and(
            eq(stepAttempts.id, lease.workUnitId),
            eq(stepAttempts.status, 'waiting'),
            like(stepAttempts.deferredName, `${judgementPrefix}%`),
            eq(runs.status, 'completed')
          )
        )
        .limit(1)

      if (judging === undefined) return false
      const input = yield* claimant
      const now = input.now ?? (yield* currentDate)

      return yield* db.transaction(tx =>
        Effect.gen(function* () {
          if (yield* replicaHasRoom(tx, lease.runnerReplicaId, now)) return false

          if ((yield* liveHeads(tx, input, now, options)).every(heads => heads.length === 0)) return false

          // It may have settled since the read above; the heartbeat then says so.
          const attempt = yield* requireStepLease(tx, lease).pipe(
            Effect.catchIf(
              error => error instanceof ApplicationError && error.code === 'stale_lease',
              () => Effect.undefined
            )
          )

          if (attempt === undefined) return false

          yield* settleAgentStep(tx, attempt, { status: 'canceled', reason: yieldedReason }, now)

          return true
        })
      )
    }).pipe(noticed)
})
