import {
  createId,
  journalSuccess,
  safeFailureSummary,
  type ClaimHolder,
  type ClaimOffer,
  type ClaimResult,
  type ResourceClaim,
  type ResourceHold,
  resourceNameOf
} from '@kitman/core'
import { isMergeTurn } from '@kitman/core/resource-claim'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  auditEvents,
  repoBindings,
  resourceClaims,
  resourceHolds,
  runClaimWaits,
  runJournalDeferreds,
  runs,
  teams,
  users
} from '@kitman/db'
import { and, arrayContains, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { resolveDeferred, settleDeferred, type Transaction } from '../program-journal'
import { type ProgramLease, type StoreContext, requireGranted, unsettledStatuses } from './shared'

type ClaimRun = Pick<
  typeof runs.$inferSelect,
  'id' | 'loopId' | 'repoBindingId' | 'status' | 'failureSummary' | 'teamId'
>

export interface ClaimsStore {
  /**
   * Claims `resource` for the Run. Free, or already the Run's, it is granted at once. Held by a Run still going, the
   * Run waits, with no Step running, until it is let go. Kept by a Run whose program died without ending, the Step is
   * told who holds it, or with `takeOver` takes it. A claim sent again, or one a let-go ended, does nothing.
   */
  readonly claimResource: (
    lease: ProgramLease,
    claim: {
      readonly step: string
      readonly deferredName: string
      readonly resource: string
      readonly takeOver: boolean
      readonly changeRequestId?: string
      /** Shown to the Run holding the resource while this one waits. */
      readonly offer?: JsonValue
    }
  ) => Effect.Effect<void, Error>
  /**
   * The Runs waiting for a resource the Run holds, in the order it would be granted to them. It leaves out those a
   * person's hold keeps waiting, and those of a private Team the Run is not in. Refused unless the Run holds it.
   */
  readonly claimOffers: (lease: ProgramLease, resource: string) => Effect.Effect<readonly ClaimOffer[], Error>
  /**
   * Ends the Run's claims on `resource`, and frees it for the oldest waiting Run once no claim of the Run's on it is
   * left. Sent again, it does nothing.
   */
  readonly releaseResource: (
    lease: ProgramLease,
    release: {
      readonly step: string
      readonly deferredName: string
      readonly resource: string
      /** The claims it ends, dropping one still queued; all of the Run's on `resource` when left out. */
      readonly claims?: readonly string[]
      /** Given to the Run it is granted to next, as `handed`; dropped when none waits. */
      readonly hand?: JsonValue
    }
  ) => Effect.Effect<void, Error>
  /**
   * The held resources, by a Run or a person; those of `hiddenTeamIds`' Runs and repositories are left out, and their
   * Runs from the waiting.
   */
  readonly listClaims: (
    workspaceId: string,
    hiddenTeamIds?: ReadonlySet<string>
  ) => Effect.Effect<readonly ResourceClaim[], Error>
  /**
   * A person letting a resource go, audited with why: a person's hold first, else the Run's claim. The oldest waiting
   * Run gets it once neither holds it.
   */
  readonly releaseClaim: (input: {
    readonly workspaceId: string
    readonly resource: string
    readonly reason: string
    readonly actor: ClaimActor
    /** Private Teams the person is not in: a claim their Run holds, or a turn on their repository, reads as not found. */
    readonly hiddenTeamIds?: ReadonlySet<string>
  }) => Effect.Effect<void, Error>
  /**
   * A person holding a resource by hand, audited with why: no Run gets it until it is let go, and a Run holding it
   * now keeps it until it lets go. A resource another person holds is a conflict.
   */
  readonly holdClaim: (input: {
    readonly workspaceId: string
    readonly resource: string
    readonly reason: string
    readonly actor: ClaimActor
    /** Private Teams the person is not in: a turn on their repository reads as not found. */
    readonly hiddenTeamIds?: ReadonlySet<string>
  }) => Effect.Effect<void, Error>
  /**
   * Lets one ChangeRequest's Run take a resource a person holds, which stays held for every other Run; audited. Not
   * found when no person holds it.
   */
  readonly letThrough: (input: {
    readonly workspaceId: string
    readonly resource: string
    readonly changeRequestId: string
    readonly actor: ClaimActor
  }) => Effect.Effect<void, Error>
}

type ClaimActor = { readonly actorType: string; readonly actorId: string; readonly delegatedByUserId?: string }

type Hold = typeof resourceHolds.$inferSelect

const holdWhere = (workspaceId: string, resource: string) =>
  and(eq(resourceHolds.workspaceId, workspaceId), eq(resourceHolds.resource, resource))

/** Whom a hold is for: the person a delegated agent acts for, else the actor. */
const personOf = (actor: ClaimActor) =>
  actor.delegatedByUserId === undefined
    ? { actorType: actor.actorType, actorId: actor.actorId }
    : { actorType: 'human', actorId: actor.delegatedByUserId }

/** The ChangeRequest the Run was started for, whose let-through alone it may claim with. */
const workedChangeRequest = (tx: Transaction, runId: string) =>
  tx
    .select({ changeRequestId: sql<string | null>`${runs.inputJson}->>'changeRequestId'` })
    .from(runs)
    .where(eq(runs.id, runId))
    .pipe(Effect.map(([row]) => row?.changeRequestId ?? undefined))

/** Whether a Run claiming for `changeRequestId` may take a resource `hold` keeps; any may when nobody holds it. */
const letThroughBy = (hold: Hold | undefined, changeRequestId: string | null | undefined) =>
  hold === undefined ||
  (changeRequestId !== null && changeRequestId !== undefined && hold.letThrough.includes(changeRequestId))

const audit = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly actor: ClaimActor },
  action: string,
  entity: { readonly entityType: string; readonly entityId: string },
  metadata: Record<string, string>
) =>
  tx.insert(auditEvents).values({
    id: createId(),
    workspaceId: input.workspaceId,
    actorType: input.actor.actorType,
    actorId: input.actor.actorId,
    delegatedByUserId: input.actor.delegatedByUserId ?? null,
    action,
    ...entity,
    metadataJson: metadata
  })

/** The RepoBindings of `hiddenTeamIds`' Teams, by the id a resource names them with. */
const hiddenRepositories = (db: Transaction, workspaceId: string, hiddenTeamIds: ReadonlySet<string> = new Set()) =>
  hiddenTeamIds.size === 0
    ? Effect.succeed(new Set<string>())
    : db
        .select({ id: repoBindings.id })
        .from(repoBindings)
        .where(and(eq(repoBindings.workspaceId, workspaceId), inArray(repoBindings.teamId, [...hiddenTeamIds])))
        .pipe(Effect.map(rows => new Set(rows.map(row => resourceNameOf(row.id)))))

/**
 * Whether `resource` is a turn on one of `repositories`, as `merge:<RepoBinding>:<branch>`,
 * `deploy:<RepoBinding>:<target>` or `release:<RepoBinding>`.
 */
const onRepository = (resource: string, repositories: ReadonlySet<string>) => {
  const [kind, repository, ...rest] = resource.split(':')
  const named = kind === 'release' ? rest.length === 0 : (kind === 'merge' || kind === 'deploy') && rest.length > 0

  return named && repositories.has(repository ?? '')
}

const refuseHiddenTurn = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly resource: string; readonly hiddenTeamIds?: ReadonlySet<string> },
  notFound: string
) =>
  hiddenRepositories(tx, input.workspaceId, input.hiddenTeamIds).pipe(
    Effect.flatMap(repositories =>
      onRepository(input.resource, repositories) ? Effect.fail(new ApplicationNotFoundError(notFound)) : Effect.void
    )
  )

const noHolder = 'No Run holds that resource'

/** Serialises claims, releases and hand-ons of `resource`, so none misses another's hand-on; taken after any Run row. */
const lockResource = (tx: Transaction, workspaceId: string, resource: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`resource_claim:${workspaceId}:${resource}`}, 0))`)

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
  settleDeferred(
    tx,
    runId,
    deferredName,
    journalSuccess(result),
    now,
    result.status === 'granted' ? { resource: result.resource } : undefined
  )

/** The claims a let-go names that are not another resource's, granted or queued. */
const ofResource = (
  tx: Transaction,
  runId: string,
  release: { readonly resource: string; readonly claims?: readonly string[] }
) =>
  Effect.gen(function* () {
    const named = [...new Set(release.claims ?? [])]

    if (named.length === 0) return []

    const granted = yield* tx
      .select({ name: runJournalDeferreds.name, resource: runJournalDeferreds.resource })
      .from(runJournalDeferreds)
      .where(and(eq(runJournalDeferreds.runId, runId), inArray(runJournalDeferreds.name, named)))

    const queued = yield* tx
      .select({ name: runClaimWaits.deferredName, resource: runClaimWaits.resource })
      .from(runClaimWaits)
      .where(and(eq(runClaimWaits.runId, runId), inArray(runClaimWaits.deferredName, named)))

    const elsewhere = new Set(
      [...granted, ...queued].flatMap(claim =>
        claim.resource !== null && claim.resource !== release.resource ? [claim.name] : []
      )
    )

    return named.filter(name => name.startsWith('claim/') && !elsewhere.has(name))
  })

/** Whether a let-go of the Run's ended the claim `deferredName`, which is then never granted or queued again. */
const isEnded = (tx: Transaction, runId: string, deferredName: string) =>
  tx
    .select({ name: runJournalDeferreds.name })
    .from(runJournalDeferreds)
    .where(and(eq(runJournalDeferreds.runId, runId), arrayContains(runJournalDeferreds.ends, [deferredName])))
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

/** The Run's claims granted `resource` that no let-go has ended. */
const liveClaims = (tx: Transaction, runId: string, resource: string) =>
  Effect.gen(function* () {
    const ofRun = and(eq(runJournalDeferreds.runId, runId), eq(runJournalDeferreds.resource, resource))

    const rows = yield* tx
      .select({ name: runJournalDeferreds.name, ends: runJournalDeferreds.ends })
      .from(runJournalDeferreds)
      .where(ofRun)

    const ended = new Set(rows.flatMap(row => row.ends ?? []))

    return rows.flatMap(row => (row.name.startsWith('claim/') && !ended.has(row.name) ? [row.name] : []))
  })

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

/** Whether the waiting Run is still going, read under its lock, so a Run settling at once is never granted anything. */
const stillWaiting = (tx: Transaction, runId: string) =>
  tx
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .for('no key update')
    .pipe(Effect.map(([run]) => run !== undefined && unsettledStatuses.includes(run.status)))

/** Grants `resource` to the Run's other queued claims of it, as it holds it now. */
const grantOwnWaits = (tx: Transaction, workspaceId: string, resource: string, runId: string, now: Date) =>
  Effect.gen(function* () {
    const waits = yield* tx
      .select()
      .from(runClaimWaits)
      .where(
        and(
          eq(runClaimWaits.workspaceId, workspaceId),
          eq(runClaimWaits.resource, resource),
          eq(runClaimWaits.runId, runId),
          isNull(runClaimWaits.settledAt)
        )
      )
      .orderBy(asc(runClaimWaits.startedAt))

    for (const wait of waits) yield* settleWait(tx, wait, { status: 'granted', resource }, now)
  })

/** Grants a free resource to the oldest Run waiting for it that a person holding it, if any, let through. */
const grantNext = (tx: Transaction, workspaceId: string, resource: string, now: Date, handed?: JsonValue) =>
  Effect.gen(function* () {
    const [hold] = yield* tx.select().from(resourceHolds).where(holdWhere(workspaceId, resource))

    for (const next of yield* openWaits(tx, workspaceId, resource)) {
      if (!letThroughBy(hold, next.wait.changeRequestId) || !(yield* stillWaiting(tx, next.run.id))) continue

      const granted = yield* tx
        .insert(resourceClaims)
        .values({ workspaceId, resource, runId: next.run.id, claimedAt: now })
        .onConflictDoNothing()
        .returning({ runId: resourceClaims.runId })

      if (granted.length === 0) return
      yield* settleWait(
        tx,
        next.wait,
        { status: 'granted', resource, ...(handed === undefined ? undefined : { handed }) },
        now
      )

      return yield* grantOwnWaits(tx, workspaceId, resource, next.run.id, now)
    }
  })

const settleWait = (tx: Transaction, wait: typeof runClaimWaits.$inferSelect, result: ClaimResult, now: Date) =>
  Effect.gen(function* () {
    yield* tx
      .update(runClaimWaits)
      .set({ settledAt: now })
      .where(and(eq(runClaimWaits.runId, wait.runId), eq(runClaimWaits.deferredName, wait.deferredName)))
    yield* settleClaim(tx, wait.runId, wait.deferredName, result, now)
  })

/**
 * Hands `resource` on after who may hold it changed: free, to the oldest waiting Run let through; kept by a settled Run,
 * to the oldest let-through Run taking it over, each let-through Run before it told who keeps it.
 */
const handOn = (tx: Transaction, workspaceId: string, resource: string, now: Date) =>
  Effect.gen(function* () {
    // A resume clears keptAt without the resource lock, so the claim is locked and its holder read after it.
    const [claim] = yield* tx
      .select()
      .from(resourceClaims)
      .where(and(eq(resourceClaims.workspaceId, workspaceId), eq(resourceClaims.resource, resource)))
      .for('update')

    if (claim === undefined) return yield* grantNext(tx, workspaceId, resource, now)
    const [holder] = yield* tx.select().from(runs).where(eq(runs.id, claim.runId))

    if (holder === undefined) return
    const held = { claim, holder }

    if (held.claim.keptAt === null && unsettledStatuses.includes(held.holder.status)) return
    const [hold] = yield* tx.select().from(resourceHolds).where(holdWhere(workspaceId, resource))

    for (const waiting of yield* openWaits(tx, workspaceId, resource)) {
      if (!letThroughBy(hold, waiting.wait.changeRequestId) || !(yield* stillWaiting(tx, waiting.run.id))) continue
      const holder = yield* holderOf(tx, held.holder, held.claim.keptReason, waiting.run)

      if (!waiting.wait.takeOver) {
        yield* settleWait(tx, waiting.wait, { status: 'kept', resource, holder }, now)
        continue
      }

      yield* tx
        .update(resourceClaims)
        .set({ runId: waiting.run.id, keptAt: null, keptReason: null, claimedAt: now })
        .where(and(eq(resourceClaims.workspaceId, workspaceId), eq(resourceClaims.resource, resource)))

      yield* settleWait(tx, waiting.wait, { status: 'granted', resource, takenOverFrom: holder }, now)

      return yield* grantOwnWaits(tx, workspaceId, resource, waiting.run.id, now)
    }
  })

/** Drops the Run's queued claims these deferreds belong to, under each resource's lock, before one is granted. */
export const dropClaimWaitsIn = (
  tx: Transaction,
  run: { readonly id: string; readonly workspaceId: string },
  deferredNames: readonly string[]
) =>
  Effect.gen(function* () {
    const open = and(
      eq(runClaimWaits.runId, run.id),
      inArray(runClaimWaits.deferredName, [...deferredNames]),
      isNull(runClaimWaits.settledAt)
    )

    const waits = yield* tx.select({ resource: runClaimWaits.resource }).from(runClaimWaits).where(open)

    if (waits.length === 0) return

    for (const resource of [...new Set(waits.map(wait => wait.resource))].toSorted())
      yield* lockResource(tx, run.workspaceId, resource)
    yield* tx.delete(runClaimWaits).where(open)
  })

/**
 * At a Run's settling: its queued claims are dropped, and a Run that ended, however it ended, lets its claims go to the
 * next waiting Run. One whose program `died` without ending keeps them, with why, each waiting Run a person's hold lets through told who keeps them, or
 * granted one when it asked to take it over; but not a merge turn, as its next holder reads the branch as it stands.
 */
export const claimsSettledIn = (
  tx: Transaction,
  run: ClaimRun & { readonly workspaceId: string },
  now: Date,
  died = false
) =>
  Effect.gen(function* () {
    // A hand-on rechecks a waiting Run under its lock, so these go without the resources' locks.
    yield* tx.delete(runClaimWaits).where(and(eq(runClaimWaits.runId, run.id), isNull(runClaimWaits.settledAt)))

    const resources = (yield* tx
      .select({ resource: resourceClaims.resource })
      .from(resourceClaims)
      .where(eq(resourceClaims.runId, run.id))).map(claim => claim.resource)

    if (resources.length === 0) return

    for (const resource of resources.toSorted()) yield* lockResource(tx, run.workspaceId, resource)

    const held = yield* tx.select().from(resourceClaims).where(eq(resourceClaims.runId, run.id))

    const kept = died ? held.filter(claim => !isMergeTurn(claim.resource)) : []
    const freed = held.filter(claim => !kept.includes(claim))

    const own = (claims: typeof held) =>
      and(
        eq(resourceClaims.runId, run.id),
        inArray(
          resourceClaims.resource,
          claims.map(claim => claim.resource)
        )
      )

    if (freed.length > 0) yield* tx.delete(resourceClaims).where(own(freed))

    if (kept.length > 0)
      yield* tx.update(resourceClaims).set({ keptAt: now, keptReason: run.failureSummary }).where(own(kept))

    yield* Effect.forEach(held, claim => handOn(tx, claim.workspaceId, claim.resource, now), { discard: true })
  })

export const claimsStore = ({ db }: StoreContext): ClaimsStore => ({
  claimResource: (lease, claim) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'claim')

        yield* lockResource(tx, run.workspaceId, claim.resource)
        const now = yield* currentDate

        // Sent again, or after a let-go ended it, it neither holds nor queues anything.
        const [answered] = yield* tx
          .select({ name: runJournalDeferreds.name })
          .from(runJournalDeferreds)
          .where(and(eq(runJournalDeferreds.runId, run.id), eq(runJournalDeferreds.name, claim.deferredName)))

        if (answered !== undefined || (yield* isEnded(tx, run.id, claim.deferredName))) return
        const granted: ClaimResult = { status: 'granted', resource: claim.resource }

        // Only the ChangeRequest the Run was started for takes a person's let-through; any other claims as for none.
        const changeRequestId =
          claim.changeRequestId !== undefined && claim.changeRequestId === (yield* workedChangeRequest(tx, run.id))
            ? claim.changeRequestId
            : undefined

        const wait = tx
          .insert(runClaimWaits)
          .values({
            runId: run.id,
            deferredName: claim.deferredName,
            workspaceId: run.workspaceId,
            resource: claim.resource,
            ...(changeRequestId === undefined ? undefined : { changeRequestId }),
            takeOver: claim.takeOver,
            ...(claim.offer === undefined ? undefined : { offerJson: claim.offer }),
            startedAt: now
          })
          .onConflictDoNothing()

        const [hold] = yield* tx.select().from(resourceHolds).where(holdWhere(run.workspaceId, claim.resource))

        if (!letThroughBy(hold, changeRequestId)) {
          const [own] = yield* tx
            .select({ runId: resourceClaims.runId })
            .from(resourceClaims)
            .where(
              and(
                eq(resourceClaims.workspaceId, run.workspaceId),
                eq(resourceClaims.resource, claim.resource),
                eq(resourceClaims.runId, run.id)
              )
            )

          if (own !== undefined) return yield* settleClaim(tx, run.id, claim.deferredName, granted, now)

          return yield* wait
        }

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
          if ((yield* insert).length > 0) {
            yield* settleClaim(tx, run.id, claim.deferredName, granted, now)

            return yield* grantOwnWaits(tx, run.workspaceId, claim.resource, run.id, now)
          }

          ;[held] = yield* holding

          if (held === undefined && attempt >= 3)
            return yield* new ApplicationError(
              'conflict',
              `The claim on ${claim.resource} kept changing hands; try again`
            )
        }

        if (held.holder.id === run.id) return yield* settleClaim(tx, run.id, claim.deferredName, granted, now)

        if (held.claim.keptAt === null && unsettledStatuses.includes(held.holder.status)) return yield* wait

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
        yield* grantOwnWaits(tx, run.workspaceId, claim.resource, run.id, now)
      })
    ),
  releaseResource: (lease, release) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'claim')

        yield* lockResource(tx, run.workspaceId, release.resource)
        const now = yield* currentDate

        const [done] = yield* tx
          .select({ name: runJournalDeferreds.name })
          .from(runJournalDeferreds)
          .where(and(eq(runJournalDeferreds.runId, run.id), eq(runJournalDeferreds.name, release.deferredName)))

        if (done !== undefined) return
        const live = yield* liveClaims(tx, run.id, release.resource)
        const ends = release.claims === undefined ? live : yield* ofResource(tx, run.id, release)

        if (ends.length > 0)
          yield* tx
            .delete(runClaimWaits)
            .where(
              and(
                eq(runClaimWaits.runId, run.id),
                eq(runClaimWaits.resource, release.resource),
                inArray(runClaimWaits.deferredName, ends),
                isNull(runClaimWaits.settledAt)
              )
            )

        const note = { resource: release.resource, ends }

        // Only the Loop's own let-go is awaited; the one a Step's end sends is not, so it offers the Run nothing.
        yield* release.deferredName.startsWith('let_go/')
          ? settleDeferred(tx, run.id, release.deferredName, journalSuccess(null), now, note)
          : resolveDeferred(tx, run.id, release.deferredName, journalSuccess(null), note)

        if (live.some(name => !ends.includes(name))) return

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

        if (released.length > 0) yield* grantNext(tx, run.workspaceId, release.resource, now, release.hand)
      })
    ),
  claimOffers: (lease, resource) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'claim')

        const [held] = yield* tx
          .select({ runId: resourceClaims.runId })
          .from(resourceClaims)
          .where(
            and(
              eq(resourceClaims.workspaceId, run.workspaceId),
              eq(resourceClaims.resource, resource),
              eq(resourceClaims.runId, run.id)
            )
          )

        if (held === undefined)
          return yield* new ApplicationError('step_refused', `Only the Run holding ${resource} may read who waits`)

        const [hold] = yield* tx.select().from(resourceHolds).where(holdWhere(run.workspaceId, resource))
        const waits = yield* openWaits(tx, run.workspaceId, resource)

        const seen = yield* tx
          .select({ id: teams.id })
          .from(teams)
          .where(and(eq(teams.organizationId, run.workspaceId), eq(teams.visibility, 'workspace')))

        const visible = new Set([...seen.map(team => team.id), run.teamId])

        // A Run may queue two claims of one resource; it is granted both at once, so it is one place in the line.
        return [
          ...new Map(
            waits
              .filter(({ run: waiting }) => waiting.teamId === null || visible.has(waiting.teamId))
              .filter(({ wait }) => letThroughBy(hold, wait.changeRequestId))
              .toReversed()
              .map(({ wait }) => [
                wait.runId,
                {
                  runId: wait.runId,
                  ...(wait.changeRequestId === null ? undefined : { changeRequestId: wait.changeRequestId }),
                  ...(wait.offerJson === null ? undefined : { offer: wait.offerJson })
                } satisfies ClaimOffer
              ])
          ).values()
        ].toReversed()
      })
    ),
  listClaims: (workspaceId, hiddenTeamIds = new Set()) =>
    Effect.gen(function* () {
      const visible = (run: { readonly teamId: string | null }) => run.teamId === null || !hiddenTeamIds.has(run.teamId)
      const hidden = yield* hiddenRepositories(db, workspaceId, hiddenTeamIds)

      const held = yield* db
        .select({ claim: resourceClaims, run: runs })
        .from(resourceClaims)
        .innerJoin(runs, eq(runs.id, resourceClaims.runId))
        .where(eq(resourceClaims.workspaceId, workspaceId))

      const holds = yield* db
        .select({ hold: resourceHolds, name: users.name })
        .from(resourceHolds)
        .leftJoin(users, eq(users.id, resourceHolds.actorId))
        .where(eq(resourceHolds.workspaceId, workspaceId))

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

      const byRun = new Map(held.filter(({ run }) => visible(run)).map(entry => [entry.claim.resource, entry]))
      const byPerson = new Map(holds.map(entry => [entry.hold.resource, entry]))

      return [...new Set([...byRun.keys(), ...byPerson.keys()])]
        .filter(resource => !onRepository(resource, hidden))
        .toSorted()
        .map((resource): ResourceClaim => {
          const ran = byRun.get(resource)
          const person = byPerson.get(resource)

          return {
            resource,
            ...(ran === undefined
              ? undefined
              : {
                  runId: ran.run.id,
                  loopId: ran.run.loopId,
                  runStatus: ran.run.status,
                  claimedAt: ran.claim.claimedAt.toISOString(),
                  ...(ran.claim.keptAt === null ? undefined : { keptAt: ran.claim.keptAt.toISOString() }),
                  ...(ran.claim.keptReason === null ? undefined : { keptReason: ran.claim.keptReason })
                }),
            ...(person === undefined ? undefined : { heldBy: holdOf(person.hold, person.name) }),
            waiting: waits.flatMap(wait => (wait.resource === resource && visible(wait) ? [wait.runId] : []))
          }
        })
    }),
  releaseClaim: input =>
    db.transaction(tx =>
      Effect.gen(function* () {
        yield* refuseHiddenTurn(tx, input, noHolder)
        yield* lockResource(tx, input.workspaceId, input.resource)

        const now = yield* currentDate

        const [hold] = yield* tx.delete(resourceHolds).where(holdWhere(input.workspaceId, input.resource)).returning()

        if (hold !== undefined) {
          yield* audit(
            tx,
            input,
            'resource_claim.hold_released',
            { entityType: 'resource', entityId: input.resource },
            { resource: input.resource, reason: input.reason, heldBy: hold.actorId }
          )

          return yield* handOn(tx, input.workspaceId, input.resource, now)
        }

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
          return yield* new ApplicationNotFoundError(noHolder)

        // Only the holder checked: a Run that took the claim over since is not released unseen.
        const [released] = yield* tx
          .delete(resourceClaims)
          .where(and(where, eq(resourceClaims.runId, holder.runId)))
          .returning()

        if (released === undefined) return yield* new ApplicationNotFoundError(noHolder)
        yield* audit(
          tx,
          input,
          'resource_claim.released',
          { entityType: 'run', entityId: released.runId },
          { resource: input.resource, reason: input.reason }
        )
        yield* grantNext(tx, input.workspaceId, input.resource, now)
      })
    ),
  holdClaim: input =>
    db.transaction(tx =>
      Effect.gen(function* () {
        yield* refuseHiddenTurn(tx, input, `No resource ${input.resource}`)
        yield* lockResource(tx, input.workspaceId, input.resource)

        const now = yield* currentDate

        const held = yield* tx
          .insert(resourceHolds)
          .values({
            workspaceId: input.workspaceId,
            resource: input.resource,
            ...personOf(input.actor),
            reason: input.reason,
            heldAt: now
          })
          .onConflictDoNothing()
          .returning({ resource: resourceHolds.resource })

        if (held.length === 0) {
          const [other] = yield* tx
            .select({ actorId: resourceHolds.actorId, name: users.name, reason: resourceHolds.reason })
            .from(resourceHolds)
            .leftJoin(users, eq(users.id, resourceHolds.actorId))
            .where(holdWhere(input.workspaceId, input.resource))

          return yield* new ApplicationError(
            'conflict',
            `${input.resource} is already held by ${other?.name ?? other?.actorId ?? 'a person'}${other === undefined ? '' : `: ${other.reason}`}`
          )
        }

        yield* audit(
          tx,
          input,
          'resource_claim.held',
          { entityType: 'resource', entityId: input.resource },
          { resource: input.resource, reason: input.reason }
        )
      })
    ),
  letThrough: input =>
    db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockResource(tx, input.workspaceId, input.resource)

        const now = yield* currentDate

        const [hold] = yield* tx
          .update(resourceHolds)
          .set({
            letThrough: sql`array_append(array_remove(${resourceHolds.letThrough}, ${input.changeRequestId}), ${input.changeRequestId})`
          })
          .where(holdWhere(input.workspaceId, input.resource))
          .returning()

        if (hold === undefined) return yield* new ApplicationNotFoundError(`Nobody holds ${input.resource}`)
        yield* audit(
          tx,
          input,
          'resource_claim.let_through',
          { entityType: 'change_request', entityId: input.changeRequestId },
          { resource: input.resource }
        )

        yield* handOn(tx, input.workspaceId, input.resource, now)
      })
    )
})

const holdOf = (hold: Hold, name: string | null): ResourceHold => ({
  actorType: hold.actorType,
  actorId: hold.actorId,
  ...(name === null ? undefined : { name }),
  reason: hold.reason,
  heldAt: hold.heldAt.toISOString(),
  letThrough: hold.letThrough
})
