import {
  changeRequests,
  changeRequestTasks,
  runIntegrationBranches,
  type runs,
  taskRelations,
  tasks,
  teams
} from '@kitman/db'
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { linked } from '../change-request-tasks'
import type { Transaction } from '../program-journal'
import { blockersOverridden } from '../task-blocked-builds'
import { type ChangeRequestRepository, fullRevision, integrationTargetIn, runRepository } from './forge-effects'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

/** A blocker whose change another plan's integration branch took. */
export type BlockerDelivery = {
  /** Absent for a Task the Run cannot see. */
  readonly key?: string
  readonly integration: string
  /** The commits that carry its change, that delivery's and each later one's: a squash keeps none of the ones before it. */
  readonly revisions: readonly string[]
}

export type BlockerDeliveries = {
  readonly repository: ChangeRequestRepository
  readonly base: { readonly branch: string; /** The commit the Run is pinned to. */ readonly revision?: string }
  /** The branch the base, an integration branch, is made from. */
  readonly madeFrom?: string
  readonly blockers: readonly BlockerDelivery[]
}

/** A ticket of the Run's plan, on its repository, the Run's own when left out. */
export type PlannedTicket = { readonly taskId: string; readonly repoBindingId?: string }

type BranchHead = { readonly branch: string; readonly revision: string }

/** What the base has of the blockers' changes, by the forge's history. */
export type BlockersInBase =
  | { readonly status: 'none' }
  | {
      readonly status: 'read'
      readonly repoBindingId: string
      readonly base: BranchHead
      readonly madeFrom?: BranchHead
      readonly blockers: readonly (Pick<BlockerDelivery, 'key' | 'integration'> & {
        readonly state: 'landed' | 'merged_in' | 'behind' | 'missing'
      })[]
      readonly readAt: string
    }

export interface BlockerDeliveriesStore {
  /**
   * Checks the lease, and finds each blocker of the Run's Task, or of `ticket`'s against the Run's integration branch,
   * whose merged change another Run's integration branch took, past those the Run was started over; none when there is
   * no such blocker, or the Run cannot see the Task.
   */
  readonly blockerDeliveries: (
    lease: ProgramLease,
    ticket?: PlannedTicket
  ) => Effect.Effect<BlockerDeliveries | undefined, Error>
}

type RunRow = typeof runs.$inferSelect

const visibleTo = (run: RunRow) =>
  run.teamId === null
    ? eq(teams.visibility, 'workspace')
    : or(eq(tasks.teamId, run.teamId), eq(teams.visibility, 'workspace'))

const seesTask = (tx: Transaction, run: RunRow, taskId: string) =>
  Effect.map(
    tx
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, run.workspaceId), visibleTo(run)))
      .limit(1),
    rows => rows.length > 0
  )

/** The standing merges into a repository that deliver each blocker of the Task, oldest first. */
const blockerMerges = (tx: Transaction, run: RunRow, taskId: string, repoBindingId: string) =>
  tx
    .select({
      blockerId: tasks.id,
      key: tasks.taskKey,
      visible: sql<boolean>`${visibleTo(run)}`,
      target: changeRequests.targetBranch,
      revision: changeRequests.mergeRevision
    })
    .from(taskRelations)
    .innerJoin(tasks, eq(tasks.id, taskRelations.taskId))
    .innerJoin(teams, eq(teams.id, tasks.teamId))
    .innerJoin(changeRequestTasks, and(eq(changeRequestTasks.taskId, tasks.id), linked))
    .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
    .where(
      and(
        eq(taskRelations.kind, 'blocks'),
        eq(taskRelations.relatedTaskId, taskId),
        eq(changeRequests.repoBindingId, repoBindingId),
        eq(changeRequests.status, 'merged'),
        isNull(changeRequests.revertedAt)
      )
    )
    .orderBy(asc(tasks.taskKey), sql`${changeRequests.mergedAt} asc nulls first`, asc(changeRequests.id))

/** Which of these branches a Run other than the base's made as its integration branch. */
const otherPlansBranches = (tx: Transaction, repoBindingId: string, branches: readonly string[], base: string) =>
  branches.length === 0
    ? Effect.succeed(new Set<string>())
    : Effect.map(
        tx
          .select({ branch: runIntegrationBranches.branch })
          .from(runIntegrationBranches)
          .where(
            and(
              eq(runIntegrationBranches.repoBindingId, repoBindingId),
              inArray(runIntegrationBranches.branch, [...branches]),
              ne(runIntegrationBranches.branch, base)
            )
          ),
        rows => new Set(rows.map(row => row.branch))
      )

/** The base a Run's own Task is built on: a commit of a plan's integration branch when a plan pinned one. */
const ownBase = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    const { row, target } = yield* runRepository(tx, run)
    const branch = run.baseBranch ?? row.defaultTargetBranch

    const [integration] = yield* tx
      .select({ madeFrom: runIntegrationBranches.baseBranch })
      .from(runIntegrationBranches)
      .where(and(eq(runIntegrationBranches.repoBindingId, row.id), eq(runIntegrationBranches.branch, branch)))
      .limit(1)

    const pinned = run.headRevision !== null && fullRevision.test(run.headRevision) ? run.headRevision : undefined

    return {
      repository: target,
      base: { branch, ...(pinned === undefined ? undefined : { revision: pinned }) },
      ...(integration === undefined ? undefined : { madeFrom: integration.madeFrom })
    }
  })

const integrationBase = (tx: Transaction, run: RunRow, repoBindingId: string) =>
  Effect.map(integrationTargetIn(tx, run, repoBindingId), target => ({
    repository: target.repository,
    base: { branch: target.sourceBranch },
    madeFrom: target.targetBranch
  }))

export const blockerDeliveriesStore = ({ db }: StoreContext): BlockerDeliveriesStore => ({
  blockerDeliveries: (lease, ticket) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const taskId = ticket?.taskId ?? run.taskId
        const repoBindingId = ticket?.repoBindingId ?? run.repoBindingId

        if (taskId === null || repoBindingId === null || !(yield* seesTask(tx, run, taskId))) return undefined

        const overridden = blockersOverridden(run)

        const merges = (yield* blockerMerges(tx, run, taskId, repoBindingId)).filter(
          merge => !overridden.has(merge.blockerId) && !overridden.has(merge.key)
        )

        if (merges.length === 0) return undefined

        const on = yield* ticket === undefined ? ownBase(tx, run) : integrationBase(tx, run, repoBindingId)

        const others = yield* otherPlansBranches(
          tx,
          repoBindingId,
          [...new Set(merges.map(merge => merge.target))],
          on.base.branch
        )

        const blockers = [...new Set(merges.map(merge => merge.blockerId))].flatMap((blockerId): BlockerDelivery[] => {
          const own = merges.filter(merge => merge.blockerId === blockerId)
          const elsewhere = own.findLastIndex(merge => others.has(merge.target))
          const delivery = own[elsewhere]

          return delivery === undefined
            ? []
            : [
                {
                  ...(delivery.visible ? { key: delivery.key } : undefined),
                  integration: delivery.target,
                  revisions: own.slice(elsewhere).flatMap(merge => merge.revision ?? [])
                }
              ]
        })

        return blockers.length === 0 ? undefined : { ...on, blockers }
      })
    )
})
