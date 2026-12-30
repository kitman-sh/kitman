import { revokeLoginAdvice, RunnerLoginHarnesses, runnerOwnershipFromStorage } from '@kitman/core'
import { members, runnerLogins, runners, workUnits } from '@kitman/db'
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

/** Tells the owner of the Runner `runnerId`, once for each login they put on it, that `harness` was refused with it. */
export const tellOfRefusedLogin = (
  tx: Pick<Transaction, 'select'>,
  at: { readonly runnerId: string; readonly harness: string }
) =>
  Effect.gen(function* () {
    const { runnerId } = at
    const harness = RunnerLoginHarnesses.find(known => known === at.harness)

    if (harness === undefined) return

    const [kept] = yield* tx
      .select({ runner: runners, acceptedAt: runnerLogins.acceptedAt })
      .from(runnerLogins)
      .innerJoin(runners, eq(runners.id, runnerLogins.runnerId))
      .where(and(eq(runnerLogins.runnerId, runnerId), eq(runnerLogins.harness, harness)))
      .limit(1)

    if (kept === undefined) return

    yield* notifyRunnerPeople(tx, kept.runner, {
      cause: `login_refused:${harness}:${kept.acceptedAt.toISOString()}`,
      message: `Its subscription login for ${harness} was refused, so your Runs cannot use ${harness} on it.`,
      fix: `On the Runner's machine, run \`kitman runner login add ${harness} ${runnerId}\` with a new login.`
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
