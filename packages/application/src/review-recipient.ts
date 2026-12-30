import { changeRequests, runs, stepAttempts } from '@kitman/db'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject } from '@kitman/core/runtime-type'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { isBranchSync } from './branch-sync-records'
import type { KitmanDbValue } from './db'
import { liveStepAttempt } from './steering'
import { unsettledStatuses } from './program-run/shared'

type RunRow = typeof runs.$inferSelect

/**
 * Where a request for changes on a ChangeRequest goes. `working`: a Run on its branch, with `stepAttemptId` the live
 * Session of a Step that writes the branch, else the topmost such Run, whose next write Step on the branch, its own or
 * a Run's below it, reads the note. `settled`: nothing works on the branch, so the writer's Loop starts again on it.
 */
export type ReviewRecipient =
  | { readonly kind: 'working'; readonly runId: string; readonly stepAttemptId?: string }
  | {
      readonly kind: 'settled'
      readonly writer: {
        readonly id: string
        readonly workspaceId: string
        readonly teamId?: string
        readonly loopId: string
        readonly taskId?: string
        readonly repoBindingId?: string
        /** The writer's own Input, which a writer without a Task starts again with. */
        readonly input?: JsonObject
        /** Its Input was not all given by a person: an agent, a program or an Input Default chose some of it. */
        readonly inputNotTheirs?: true
      }
    }
  | { readonly kind: 'none'; readonly reason: string }

const unsettled = (run: RunRow) => unsettledStatuses.includes(run.status)

/** The writer's Input without where it started, which Kitman sets again from the ChangeRequest. */
const carriedInput = (input: RunRow['inputJson']): JsonObject | undefined => {
  if (!RuntimeType.isJsonObject(input)) return undefined
  const { continuing: _, revision: __, changeRequestId: ___, ...carried } = input

  return carried
}

const givenByPerson = ({ triggerJson, inputSourcesJson }: RunRow) =>
  RuntimeType.isString(triggerJson.metadata?.['inputGivenBy']) &&
  (inputSourcesJson ?? []).every(source => source.layer === 'run')

export const reviewRecipient = (db: KitmanDbValue, changeRequestId: string, now: Date) =>
  db.transaction(tx =>
    Effect.gen(function* () {
      const [changeRequest] = yield* tx
        .select()
        .from(changeRequests)
        .where(eq(changeRequests.id, changeRequestId))
        .limit(1)

      if (changeRequest === undefined)
        return { kind: 'none', reason: 'The ChangeRequest is gone' } satisfies ReviewRecipient

      const writes =
        changeRequest.repoBindingId === null
          ? undefined
          : { repoBindingId: changeRequest.repoBindingId, branch: changeRequest.sourceBranch }

      const onBranch =
        writes === undefined
          ? []
          : yield* tx
              .select()
              .from(runs)
              .where(
                and(
                  eq(runs.repoBindingId, writes.repoBindingId),
                  eq(runs.branch, writes.branch),
                  sql`NOT ${isBranchSync}`,
                  inArray(runs.status, [...unsettledStatuses])
                )
              )
              .orderBy(asc(runs.createdAt), asc(runs.id))

      if (writes !== undefined && onBranch.length > 0) {
        for (const run of [...onBranch].reverse()) {
          const live = yield* liveStepAttempt(tx, run.id, now, undefined, writes)

          if (live !== undefined)
            return { kind: 'working', runId: run.id, stepAttemptId: live.id } satisfies ReviewRecipient
        }

        const ids = new Set(onBranch.map(run => run.id))
        const top = onBranch.find(run => run.parentRunId === null || !ids.has(run.parentRunId)) ?? onBranch[0]

        if (top !== undefined) return { kind: 'working', runId: top.id } satisfies ReviewRecipient
      }

      const writerId = changeRequest.createdByActorId.startsWith('run:')
        ? changeRequest.createdByActorId.slice('run:'.length)
        : changeRequest.stepAttemptId === null
          ? undefined
          : (yield* tx
              .select({ runId: stepAttempts.runId })
              .from(stepAttempts)
              .where(eq(stepAttempts.id, changeRequest.stepAttemptId))
              .limit(1))[0]?.runId

      const [writer] = writerId === undefined ? [] : yield* tx.select().from(runs).where(eq(runs.id, writerId)).limit(1)

      if (writer === undefined)
        return { kind: 'none', reason: 'No Run of Kitman’s wrote this ChangeRequest' } satisfies ReviewRecipient

      if (writes === undefined)
        return {
          kind: 'none',
          reason: 'The ChangeRequest is in no repository Kitman works in, so no Run can work on its branch'
        } satisfies ReviewRecipient

      if (unsettled(writer))
        return {
          kind: 'none',
          reason: `Run ${writer.id}, which wrote the ChangeRequest, is still working but not on its branch`
        } satisfies ReviewRecipient

      const input = carriedInput(writer.inputJson)

      return {
        kind: 'settled',
        writer: {
          id: writer.id,
          workspaceId: writer.workspaceId,
          ...(writer.teamId === null ? undefined : { teamId: writer.teamId }),
          loopId: writer.loopId,
          ...(writer.taskId === null ? undefined : { taskId: writer.taskId }),
          repoBindingId: writes.repoBindingId,
          ...(input === undefined ? undefined : { input }),
          ...(givenByPerson(writer) ? undefined : { inputNotTheirs: true })
        }
      } satisfies ReviewRecipient
    })
  )
