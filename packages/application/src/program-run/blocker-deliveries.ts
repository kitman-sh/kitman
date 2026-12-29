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
import {
  baseTargetIn,
  type ChangeRequestRepository,
  fullRevision,
  integrationTargetIn,
  runRepository
} from './forge-effects'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

/** What another plan's integration branch took of a blocker. */
export type BlockerDelivery = {
  /** Absent for a Task the Run cannot see. */
  readonly key?: string
  readonly integration: string
  /**
   * Each change that branch took, as the commits that carry it: that merge's, and those of each later merge that took it
   * on, since a squash keeps none of the ones before it. A base with any one of them has that change.
   */
  readonly changes: readonly (readonly string[])[]
}

type BaseBranch = {
  readonly branch: string
  /** What Kitman makes the branch from while the forge lacks it, the next to try after each. */
  readonly else?: readonly string[]
}

/**
 * Where the Run's work starts when not at the head of its base branch: `own_work` is an earlier Run's branch or a commit,
 * which may lack what the branch it merges into has; `awaited` is a commit the plan that called the Run chose after it
 * waited for the blockers itself.
 */
type RunStart = 'own_work' | 'awaited'

export type BlockerDeliveries = {
  readonly repository: ChangeRequestRepository
  readonly base: BaseBranch & { /** The commit the Run is pinned to. */ readonly revision?: string }
  /** The branch the base, an integration branch or the Run's own work, is made from. */
  readonly madeFrom?: BaseBranch
  readonly start?: RunStart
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
      readonly start?: RunStart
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
      source: changeRequests.sourceBranch,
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

type BlockerMerge = Effect.Success<ReturnType<typeof blockerMerges>>[number]

/**
 * Each change of one blocker that a branch in `others` took, with the merges that carry it. A later merge carries it only
 * from a branch that has it, so another ChangeRequest of the same Task, as for its docs, does not stand in for it.
 */
const changesElsewhere = (merges: readonly BlockerMerge[], others: ReadonlySet<string>) => {
  const carriers = new Set<BlockerMerge>()

  return merges.flatMap((delivery, index) => {
    if (!others.has(delivery.target) || carriers.has(delivery)) return []

    const having = new Set([delivery.target])
    const carrying = [delivery]

    for (const later of merges.slice(index + 1))
      if (having.has(later.source)) {
        having.add(later.target)
        carriers.add(later)
        carrying.push(later)
      }

    return [{ delivery, revisions: carrying.flatMap(({ revision }) => revision ?? []) }]
  })
}

const workBranch = /^origin\/(.+)$/

/** The Run's base branch, which only the first Build of an epic makes, after it has waited. */
const baseBranchIn = (tx: Transaction, run: RunRow, branch: string) =>
  run.baseBranchLayer !== 'epic'
    ? Effect.succeed<BaseBranch>({ branch })
    : Effect.map(baseTargetIn(tx, run), ({ targetBranch, madeFirst = [] }): BaseBranch => ({
        branch,
        else: [targetBranch, ...madeFirst.toReversed().map(({ from }) => from)]
      }))

/** The base a Run's own Task is built on: where its work starts, and the branch that merges into. */
const ownBase = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    const { row, target } = yield* runRepository(tx, run)
    const branch = run.baseBranch ?? row.defaultTargetBranch
    const base = yield* baseBranchIn(tx, run, branch)

    const [integration] = yield* tx
      .select({ madeFrom: runIntegrationBranches.baseBranch, runId: runIntegrationBranches.runId })
      .from(runIntegrationBranches)
      .where(and(eq(runIntegrationBranches.repoBindingId, row.id), eq(runIntegrationBranches.branch, branch)))
      .limit(1)

    const pinned = run.headRevision !== null && fullRevision.test(run.headRevision) ? run.headRevision : undefined

    const madeFrom = integration === undefined ? undefined : { madeFrom: { branch: integration.madeFrom } }

    if (pinned !== undefined)
      return run.parentRunId !== null && integration?.runId === run.parentRunId
        ? {
            repository: target,
            into: branch,
            base: { branch, revision: pinned },
            ...madeFrom,
            start: 'awaited' as const
          }
        : {
            repository: target,
            into: branch,
            base: { branch, revision: pinned },
            madeFrom: base,
            start: 'own_work' as const
          }

    const work = run.headRevision === null ? undefined : workBranch.exec(run.headRevision)?.[1]

    if (work !== undefined && work !== branch)
      return { repository: target, into: branch, base: { branch: work }, madeFrom: base, start: 'own_work' as const }

    return { repository: target, into: branch, base, ...madeFrom }
  })

const integrationBase = (tx: Transaction, run: RunRow, repoBindingId: string) =>
  Effect.map(integrationTargetIn(tx, run, repoBindingId), target => ({
    repository: target.repository,
    into: target.sourceBranch,
    base: { branch: target.sourceBranch },
    madeFrom: { branch: target.targetBranch }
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

        const { into, ...on } = yield* ticket === undefined ? ownBase(tx, run) : integrationBase(tx, run, repoBindingId)

        const others = yield* otherPlansBranches(
          tx,
          repoBindingId,
          [...new Set(merges.map(merge => merge.target))],
          into
        )

        const blockers = [...new Set(merges.map(merge => merge.blockerId))].flatMap((blockerId): BlockerDelivery[] => {
          const changes = changesElsewhere(
            merges.filter(merge => merge.blockerId === blockerId),
            others
          )

          return [...new Set(changes.map(({ delivery }) => delivery.target))].map(integration => {
            const taken = changes.filter(({ delivery }) => delivery.target === integration)

            return {
              ...(taken[0]?.delivery.visible === true ? { key: taken[0].delivery.key } : undefined),
              integration,
              changes: taken.map(({ revisions }) => revisions)
            }
          })
        })

        return blockers.length === 0 ? undefined : { ...on, blockers }
      })
    )
})
