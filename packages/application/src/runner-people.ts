import { runnerOwnershipFromStorage } from '@kitman/core'
import { members, type runners } from '@kitman/db'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { Notifications } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import type { Transaction } from './program-journal'

export type RunnerProblemNotice = { readonly cause: string; readonly message: string; readonly fix: string }

/** Tells a personal Runner's owner, or a shared Runner's Workspace owners and admins, once per `cause`. */
export const notifyRunnerPeople = (
  database: Pick<Transaction, 'select'>,
  runner: typeof runners.$inferSelect,
  problem: RunnerProblemNotice
) =>
  Effect.gen(function* () {
    const ownership = runnerOwnershipFromStorage(runner)

    const recipients =
      ownership.kind === 'personal'
        ? [ownership.ownerUserId]
        : (yield* database
            .select({ userId: members.userId })
            .from(members)
            .where(and(eq(members.organizationId, runner.workspaceId), inArray(members.role, ['owner', 'admin'])))).map(
            member => member.userId
          )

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
