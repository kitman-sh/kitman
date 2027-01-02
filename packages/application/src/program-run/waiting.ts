import type { RunWaiting } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { unconfirmedStepOf } from '@kitman/core/unconfirmed-clock'
import {
  questions,
  resourceClaims,
  resourceHolds,
  runClaimWaits,
  runConversations,
  runEventWaits,
  runJournalClocks,
  runs,
  runVerifications,
  stepAttempts,
  teams,
  users
} from '@kitman/db'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from '../db'
import { branchesWaitedFor } from '../branch-sync-records'
import { waitedChangeRequest } from '../event-waits'
import { queuedWork } from './queue'

const claimWaiter = alias(runs, 'claim_waiter')

/** What each of these Runs waits on, oldest first, by its id. */
export const waitingOf = (db: KitmanDbValue, runIds: readonly string[]) =>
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
