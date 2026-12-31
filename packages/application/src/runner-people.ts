import { type HarnessWayIn, revokeLoginAdvice, runnerOwnershipFromStorage } from '@kitman/core'
import { members, runners, workUnits } from '@kitman/db'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { Notifications } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import type { Transaction } from './program-journal'

export type RunnerProblemNotice = { readonly cause: string; readonly message: string; readonly fix: string }

/** The Workspace's owners and admins. */
export const workspaceAdminsOf = (database: Pick<Transaction, 'select'>, workspaceId: string) =>
  Effect.map(
    database
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.organizationId, workspaceId), inArray(members.role, ['owner', 'admin']))),
    rows => rows.map(member => member.userId)
  )

/** Tells a personal Runner's owner, or a shared Runner's Workspace owners and admins, once per `cause`. */
export const notifyRunnerPeople = (
  database: Pick<Transaction, 'select'>,
  runner: typeof runners.$inferSelect,
  problem: RunnerProblemNotice
) =>
  Effect.gen(function* () {
    const ownership = runnerOwnershipFromStorage(runner)

    const recipients =
      ownership.kind === 'personal' ? [ownership.ownerUserId] : yield* workspaceAdminsOf(database, runner.workspaceId)

    const notifications = yield* Notifications

    yield* notifications.notify({
      kind: 'runner_problem',
      recipients: recipients.map(userId => UserId.make(userId)),
      workspaceId: runner.workspaceId,
      subject: { kind: 'runner', id: runner.id },
      cause: problem.cause,
      payload: { runnerName: runner.name, problem: problem.message, fix: problem.fix }
    })
  })

/** Tells a personal Runner's owner, or a shared Runner's Workspace owners and admins, that a Harness's login was refused. */
export const tellOfRefusedLogin = (
  tx: Pick<Transaction, 'select'>,
  refused: {
    readonly runnerId: string
    readonly harness: string
    readonly createdAt: Date
    readonly summary: string
    readonly wayIn?: HarnessWayIn
  }
) =>
  Effect.gen(function* () {
    const [runner] = yield* tx.select().from(runners).where(eq(runners.id, refused.runnerId)).limit(1)

    if (runner === undefined) return

    const fix =
      refused.wayIn === 'subscription' && (refused.harness === 'claude' || refused.harness === 'codex')
        ? `Check or replace the login with \`kitman runner login add ${refused.harness} ${runner.id}\` on its machine, or remove it with \`kitman runner login remove ${refused.harness} ${runner.id}\`.`
        : `Sign in to ${refused.harness} again on this Runner's machine, or check its API key.`

    yield* notifyRunnerPeople(tx, runner, {
      cause: `login_refused:${refused.harness}:${refused.createdAt.toISOString()}`,
      message: `${refused.harness}'s login was refused: ${refused.summary}`,
      fix
    })
  })

/** Tells the people of the Runner that runs the StepAttempt `id`, once in a Run, that its login was found. */
export const tellOfFoundLogin = (
  tx: Pick<Transaction, 'select'>,
  attempt: { readonly id: string; readonly runId: string }
) =>
  Effect.gen(function* () {
    const [leased] = yield* tx
      .select({ runner: runners })
      .from(workUnits)
      .innerJoin(runners, eq(runners.id, workUnits.leaseOwnerId))
      .where(eq(workUnits.id, attempt.id))
      .limit(1)

    if (leased === undefined) return

    yield* notifyRunnerPeople(tx, leased.runner, {
      cause: `login_found:${attempt.runId}`,
      message: `Its subscription login was in what Run ${attempt.runId} left. Kitman kept its text out of what it saves.`,
      fix: revokeLoginAdvice
    })
  })
