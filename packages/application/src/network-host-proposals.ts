import { createId, type NetworkHostProposal } from '@kitman/core'
import { changeRequests, repoBindings, runs, users } from '@kitman/db'
import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { StoreContext } from './program-run/shared'
import { allowHostLoop } from './callable-loops'
import { ApplicationError } from './errors'
import { resolveProgramLoop } from './loop-catalog'
import type { Transaction } from './program-journal'
import { admitIn } from './program-run/admission'
import { unsettledStatuses } from './program-run/shared'

type RunRow = typeof runs.$inferSelect

/** Whether a host of the Run can be proposed for its repository: Kitman opens ChangeRequests there, and has the Loop. */
export const proposesNetworkHostsIn = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    if (run.repoBindingId === null) return false

    const [repository] = yield* tx
      .select({ provider: repoBindings.provider })
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.id, run.repoBindingId),
          eq(repoBindings.workspaceId, run.workspaceId),
          eq(repoBindings.status, 'active')
        )
      )
      .limit(1)

    if (repository === undefined || repository.provider === 'generic_git') return false

    const loop = yield* resolveProgramLoop(tx, {
      workspaceId: run.workspaceId,
      ...(run.teamId === null ? undefined : { teamId: run.teamId }),
      loop: allowHostLoop
    })

    return loop !== undefined
  })

/** The unsettled `allow-host` Run for the host and repository, or the one whose ChangeRequest is open. */
const proposedIn = (
  tx: Transaction,
  { workspaceId, repoBindingId, host }: { workspaceId: string; repoBindingId: string; host: string }
) =>
  Effect.map(
    tx
      .select({ runId: runs.id, changeRequestId: changeRequests.id, url: changeRequests.url })
      .from(runs)
      .leftJoin(
        changeRequests,
        and(
          eq(changeRequests.workspaceId, runs.workspaceId),
          eq(changeRequests.createdByActorId, sql`'run:' || ${runs.id}`),
          inArray(changeRequests.status, ['draft', 'open'])
        )
      )
      .where(
        and(
          eq(runs.workspaceId, workspaceId),
          eq(runs.repoBindingId, repoBindingId),
          eq(runs.loopId, allowHostLoop),
          eq(sql`${runs.inputJson}->>'host'`, host),
          or(isNotNull(changeRequests.id), inArray(runs.status, [...unsettledStatuses]))
        )
      )
      .orderBy(sql`${changeRequests.id} IS NULL`, desc(runs.createdAt))
      .limit(1),
    ([found]): NetworkHostProposal | undefined =>
      found === undefined
        ? undefined
        : {
            runId: found.runId,
            ...(found.changeRequestId === null || found.url === null
              ? undefined
              : { changeRequest: { id: found.changeRequestId, url: found.url } })
          }
  )

/**
 * Proposes `host` for the Run's repository as a change to its `kitman.config.ts`, by an `allow-host` Run that `approver`
 * starts; or gives the Run or open ChangeRequest that proposes it already.
 */
export const proposeNetworkHostIn = (
  tx: Transaction,
  {
    run,
    host,
    reason,
    approver,
    redactorForIn
  }: {
    run: RunRow
    host: string
    reason: string
    approver: string
    redactorForIn?: StoreContext['redactorForIn']
  }
) =>
  Effect.gen(function* () {
    const { workspaceId, repoBindingId } = run

    if (repoBindingId === null || !(yield* proposesNetworkHostsIn(tx, run)))
      return yield* new ApplicationError(
        'answer_not_offered',
        'Kitman can open no ChangeRequest on the repository of this Run, so it cannot propose a host there'
      )

    // Two approvals of one host, on two Runs, would each find no other's Run.
    yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`allow_host:${repoBindingId}:${host}`}, 0))`)

    const proposed = yield* proposedIn(tx, { workspaceId, repoBindingId, host })

    if (proposed !== undefined) return proposed

    const [person] = yield* tx.select({ name: users.name }).from(users).where(eq(users.id, approver)).limit(1)
    const runId = createId()

    yield* admitIn(
      tx,
      {
        runId,
        workspaceId,
        ...(run.teamId === null ? undefined : { teamId: run.teamId }),
        loop: allowHostLoop,
        input: { host, reason, askedByRunId: run.id, approvedBy: person?.name ?? approver, repoBindingId },
        actor: { actorType: 'human', actorId: approver },
        requestedByUserId: approver,
        proposesHost: true
      },
      redactorForIn === undefined ? undefined : { redactorForIn }
    )

    return { runId } satisfies NetworkHostProposal
  })
