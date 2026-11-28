import {
  createId,
  journalSuccess,
  safeFailureSummary,
  type ClaimHolder,
  type ClaimResult,
  type ResourceClaim
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { auditEvents, resourceClaims, runClaimWaits, runs, teams } from '@kitman/db'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { settleDeferred, type Transaction } from '../program-journal'
import { type ProgramLease, type StoreContext, requireGranted, unsettledStatuses } from './shared'

type ClaimRun = Pick<
  typeof runs.$inferSelect,
  'id' | 'loopId' | 'repoBindingId' | 'status' | 'failureSummary' | 'teamId'
>

export interface ClaimsStore {
  /**
   * Claims `resource` for the Run. Free, or already the Run's, it is granted at once. Held by a Run still going, the
   * Run waits, with no Step running, until it is let go. Kept by a Run that settled without completing, the Step is
   * told who holds it, or with `takeOver` takes it.
   */
  readonly claimResource: (
    lease: ProgramLease,
    claim: {
      readonly step: string
      readonly deferredName: string
      readonly resource: string
      readonly takeOver: boolean
    }
  ) => Effect.Effect<void, Error>
  /** Lets go of the Run's claim on `resource`, which the oldest waiting Run gets. */
  readonly releaseResource: (
    lease: ProgramLease,
    release: { readonly step: string; readonly deferredName: string; readonly resource: string }
  ) => Effect.Effect<void, Error>
  /** The Workspace's held resources, and who waits for each. */
  /** The held resources; those of `hiddenTeamIds`' Runs are left out, and their Runs from the waiting. */
  readonly listClaims: (
    workspaceId: string,
    hiddenTeamIds?: ReadonlySet<string>
  ) => Effect.Effect<readonly ResourceClaim[], Error>
  /** A person letting a resource go, audited with why; the oldest waiting Run gets it. */
  readonly releaseClaim: (input: {
    readonly workspaceId: string
    readonly resource: string
    readonly reason: string
    readonly actor: { readonly actorType: string; readonly actorId: string }
    /** Private Teams the person is not in: a claim their Run holds reads as not found. */
    readonly hiddenTeamIds?: ReadonlySet<string>
  }) => Effect.Effect<void, Error>
}

/**
 * Who holds a resource, as `asker` may see it: a Run of a private Team the asker's Team is not is `private`, with
 * nothing else about it.
 */
const holderOf = (tx: Transaction, holder: ClaimRun, keptReason: string | null, asker: ClaimRun) =>
  Effect.gen(function* () {
    if (holder.teamId !== null && holder.teamId !== asker.teamId) {
      const [team] = yield* tx
        .select({ visibility: teams.visibility })
        .from(teams)
        .where(eq(teams.id, holder.teamId))
        .limit(1)

      if (team?.visibility !== 'workspace') return { private: true, sameLoop: false } satisfies ClaimHolder
    }

    return seenHolder(holder, keptReason, asker)
  })

const seenHolder = (holder: ClaimRun, keptReason: string | null, asker: ClaimRun): ClaimHolder => {
  const reason = keptReason ?? holder.failureSummary

  return {
    runId: holder.id,
    loopId: holder.loopId,
    status: holder.status,
    ...(reason === null ? undefined : { reason: safeFailureSummary(reason) }),
    sameLoop: holder.loopId === asker.loopId && holder.repoBindingId === asker.repoBindingId
  }
}

const settleClaim = (tx: Transaction, runId: string, deferredName: string, result: ClaimResult, now: Date) =>
  settleDeferred(tx, runId, deferredName, journalSuccess(result), now)

const openWaits = (tx: Transaction, workspaceId: string, resource: string) =>
  tx
    .select({ wait: runClaimWaits, run: runs })
    .from(runClaimWaits)
    .innerJoin(runs, eq(runs.id, runClaimWaits.runId))
    .where(
      and(
        eq(runClaimWaits.workspaceId, workspaceId),
        eq(runClaimWaits.resource, resource),
        isNull(runClaimWaits.settledAt),
        inArray(runs.status, unsettledStatuses)
      )
    )
    .orderBy(asc(runClaimWaits.startedAt))

/** Grants a free resource to the oldest Run waiting for it. */
const grantNext = (tx: Transaction, workspaceId: string, resource: string, now: Date) =>
  Effect.gen(function* () {
    const [next] = yield* openWaits(tx, workspaceId, resource)

    if (next === undefined) return

    const granted = yield* tx
      .insert(resourceClaims)
      .values({ workspaceId, resource, runId: next.run.id, claimedAt: now })
      .onConflictDoNothing()
      .returning({ runId: resourceClaims.runId })

    if (granted.length === 0) return
    yield* tx
      .update(runClaimWaits)
      .set({ settledAt: now })
      .where(and(eq(runClaimWaits.runId, next.run.id), eq(runClaimWaits.deferredName, next.wait.deferredName)))
    yield* settleClaim(tx, next.run.id, next.wait.deferredName, { status: 'granted', resource }, now)
  })

/**
 * At a Run's settling: a completed Run's claims are let go to the next waiting Run; any other Run keeps them, with why,
 * and each waiting Run is told so it can take one over.
 */
export const claimsSettledIn = (tx: Transaction, run: ClaimRun & { readonly workspaceId: string }, now: Date) =>
  Effect.gen(function* () {
    const held = yield* tx.select().from(resourceClaims).where(eq(resourceClaims.runId, run.id))

    if (held.length === 0) return

    if (run.status === 'completed') {
      yield* tx.delete(resourceClaims).where(eq(resourceClaims.runId, run.id))

      return yield* Effect.forEach(held, claim => grantNext(tx, claim.workspaceId, claim.resource, now), {
        discard: true
      })
    }

    yield* tx
      .update(resourceClaims)
      .set({ keptAt: now, keptReason: run.failureSummary })
      .where(eq(resourceClaims.runId, run.id))

    for (const claim of held) {
      for (const waiting of yield* openWaits(tx, claim.workspaceId, claim.resource)) {
        yield* tx
          .update(runClaimWaits)
          .set({ settledAt: now })
          .where(
            and(eq(runClaimWaits.runId, waiting.run.id), eq(runClaimWaits.deferredName, waiting.wait.deferredName))
          )
        yield* settleClaim(
          tx,
          waiting.run.id,
          waiting.wait.deferredName,
          {
            status: 'kept',
            resource: claim.resource,
            holder: yield* holderOf(tx, run, run.failureSummary, waiting.run)
          },
          now
        )
      }
    }
  })

export const claimsStore = ({ db }: StoreContext): ClaimsStore => ({
  claimResource: (lease, claim) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'claim')
        const now = yield* currentDate
        const granted: ClaimResult = { status: 'granted', resource: claim.resource }

        const insert = tx
          .insert(resourceClaims)
          .values({ workspaceId: run.workspaceId, resource: claim.resource, runId: run.id, claimedAt: now })
          .onConflictDoNothing()
          .returning({ runId: resourceClaims.runId })

        const holding = tx
          .select({ claim: resourceClaims, holder: runs })
          .from(resourceClaims)
          .innerJoin(runs, eq(runs.id, resourceClaims.runId))
          .where(and(eq(resourceClaims.workspaceId, run.workspaceId), eq(resourceClaims.resource, claim.resource)))
          .for('update', { of: resourceClaims })

        let held: Effect.Success<typeof holding>[number] | undefined

        // The holder can release between the insert and the read: then the resource is free, so it is claimed again
        // rather than granted with no row saying this Run holds it.
        for (let attempt = 1; held === undefined; attempt++) {
          if ((yield* insert).length > 0) return yield* settleClaim(tx, run.id, claim.deferredName, granted, now)
          ;[held] = yield* holding

          if (held === undefined && attempt >= 3)
            return yield* new ApplicationError(
              'conflict',
              `The claim on ${claim.resource} kept changing hands; try again`
            )
        }

        if (held.holder.id === run.id) return yield* settleClaim(tx, run.id, claim.deferredName, granted, now)

        if (held.claim.keptAt === null && unsettledStatuses.includes(held.holder.status)) {
          yield* tx
            .insert(runClaimWaits)
            .values({
              runId: run.id,
              deferredName: claim.deferredName,
              workspaceId: run.workspaceId,
              resource: claim.resource,
              startedAt: now
            })
            .onConflictDoNothing()

          return
        }

        const holder = yield* holderOf(tx, held.holder, held.claim.keptReason, run)

        if (!claim.takeOver)
          return yield* settleClaim(
            tx,
            run.id,
            claim.deferredName,
            { status: 'kept', resource: claim.resource, holder },
            now
          )

        yield* tx
          .update(resourceClaims)
          .set({ runId: run.id, keptAt: null, keptReason: null, claimedAt: now })
          .where(and(eq(resourceClaims.workspaceId, run.workspaceId), eq(resourceClaims.resource, claim.resource)))
        yield* settleClaim(tx, run.id, claim.deferredName, { ...granted, takenOverFrom: holder }, now)
      })
    ),
  releaseResource: (lease, release) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'claim')
        const now = yield* currentDate

        const released = yield* tx
          .delete(resourceClaims)
          .where(
            and(
              eq(resourceClaims.workspaceId, run.workspaceId),
              eq(resourceClaims.resource, release.resource),
              eq(resourceClaims.runId, run.id)
            )
          )
          .returning({ resource: resourceClaims.resource })

        if (released.length > 0) yield* grantNext(tx, run.workspaceId, release.resource, now)
        yield* settleDeferred(tx, run.id, release.deferredName, journalSuccess(null), now)
      })
    ),
  listClaims: (workspaceId, hiddenTeamIds = new Set()) =>
    Effect.gen(function* () {
      const visible = (run: { readonly teamId: string | null }) => run.teamId === null || !hiddenTeamIds.has(run.teamId)

      const held = yield* db
        .select({ claim: resourceClaims, run: runs })
        .from(resourceClaims)
        .innerJoin(runs, eq(runs.id, resourceClaims.runId))
        .where(eq(resourceClaims.workspaceId, workspaceId))
        .orderBy(asc(resourceClaims.resource))

      const waits = yield* db
        .select({ resource: runClaimWaits.resource, runId: runClaimWaits.runId, teamId: runs.teamId })
        .from(runClaimWaits)
        .innerJoin(runs, eq(runs.id, runClaimWaits.runId))
        .where(
          and(
            eq(runClaimWaits.workspaceId, workspaceId),
            isNull(runClaimWaits.settledAt),
            inArray(runs.status, unsettledStatuses)
          )
        )
        .orderBy(asc(runClaimWaits.startedAt))

      return held
        .filter(({ run }) => visible(run))
        .map(({ claim, run }): ResourceClaim => ({
          resource: claim.resource,
          runId: run.id,
          loopId: run.loopId,
          runStatus: run.status,
          claimedAt: claim.claimedAt.toISOString(),
          ...(claim.keptAt === null ? undefined : { keptAt: claim.keptAt.toISOString() }),
          ...(claim.keptReason === null ? undefined : { keptReason: claim.keptReason }),
          waiting: waits.flatMap(wait => (wait.resource === claim.resource && visible(wait) ? [wait.runId] : []))
        }))
    }),
  releaseClaim: input =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const now = yield* currentDate

        const where = and(
          eq(resourceClaims.workspaceId, input.workspaceId),
          eq(resourceClaims.resource, input.resource)
        )

        const [holder] = yield* tx
          .select({ runId: resourceClaims.runId, teamId: runs.teamId })
          .from(resourceClaims)
          .innerJoin(runs, eq(runs.id, resourceClaims.runId))
          .where(where)

        if (holder === undefined || (holder.teamId !== null && input.hiddenTeamIds?.has(holder.teamId)))
          return yield* new ApplicationNotFoundError('No Run holds that resource')

        // Only the holder checked: a Run that took the claim over since is not released unseen.
        const [released] = yield* tx
          .delete(resourceClaims)
          .where(and(where, eq(resourceClaims.runId, holder.runId)))
          .returning()

        if (released === undefined) return yield* new ApplicationNotFoundError('No Run holds that resource')
        yield* tx.insert(auditEvents).values({
          id: createId(),
          workspaceId: input.workspaceId,
          actorType: input.actor.actorType,
          actorId: input.actor.actorId,
          action: 'resource_claim.released',
          entityType: 'run',
          entityId: released.runId,
          metadataJson: { resource: input.resource, reason: input.reason }
        })
        yield* grantNext(tx, input.workspaceId, input.resource, now)
      })
    )
})
