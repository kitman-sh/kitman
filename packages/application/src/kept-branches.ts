import { madeFrom, SettingLayerProjectValue, type TargetBranchLayers } from '@kitman/core'
import { milestones, missions, repoBindings, runs, tasks, teamDeliverySettings } from '@kitman/db'
import type { StateCategory } from '@kitman/tasks/domain'
import { and, asc, desc, eq, isNotNull, isNull, min, ne, notInArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { taskWorksIn } from './delivery-events'
import type { Transaction } from './program-journal'
import { taskBranchLayers } from './target-branch'

/** A Mission's, Milestone's or epic's own branch, which takes in the branch it is made from. */
export type KeptBranch = {
  readonly branch: string
  readonly from: string
  readonly epicTaskId?: string
}

/** A branch work starts from, or one beneath it; not `kept` when it is only a Task's, such as a maintenance line. */
export type LayerBranch = KeptBranch & { readonly kept: boolean }

type Made = { readonly branch: string; readonly from: string }

type RepositoryRow = typeof repoBindings.$inferSelect

const missionLayer = SettingLayerProjectValue.literal

export const doneCategories = ['completed', 'canceled', 'duplicate'] satisfies StateCategory[]

const activeRepository = and(eq(repoBindings.status, 'active'), ne(repoBindings.provider, 'generic_git'))

/** Which of `made`, from a Task's `layers`, Kitman keeps up to date: a Mission's or Milestone's, also when a Task names it too. */
export const layerBranches = (layers: TargetBranchLayers, made: readonly Made[]) =>
  made.map((each): LayerBranch => ({
    ...each,
    kept: each.branch === layers.milestone || each.branch === layers[missionLayer]
  }))

/** One branch in one repository, of any Mission or epic still open; every branch of active ones when left out. */
type Only = { readonly repository: RepositoryRow; readonly branch: string }

/** The branches Missions and their Milestones name, in each repository their Tasks work in, the oldest active Mission's first. */
export const namedBranches = (tx: Transaction, only?: Only) =>
  Effect.gen(function* () {
    const rows = yield* tx
      .select({
        repository: repoBindings,
        teamId: min(tasks.teamId),
        missionId: missions.id,
        leadId: missions.leadId,
        missionBranch: missions.targetBranch,
        milestoneBranch: sql<
          string | null
        >`case when bool_or(${notInArray(tasks.stateCategory, doneCategories)}) then ${milestones.targetBranch} end`
      })
      .from(missions)
      .innerJoin(tasks, and(eq(tasks.missionId, missions.id), eq(tasks.workspaceId, missions.workspaceId)))
      .leftJoin(milestones, eq(milestones.id, tasks.milestoneId))
      .leftJoin(teamDeliverySettings, eq(teamDeliverySettings.teamId, tasks.teamId))
      .innerJoin(
        repoBindings,
        and(
          eq(repoBindings.workspaceId, missions.workspaceId),
          activeRepository,
          taskWorksIn(missions.workspaceId, repoBindings.id)
        )
      )
      .where(
        only === undefined
          ? and(eq(missions.status, 'active'), or(isNotNull(missions.targetBranch), isNotNull(milestones.targetBranch)))
          : and(
              eq(repoBindings.id, only.repository.id),
              notInArray(missions.status, ['completed', 'canceled']),
              or(eq(missions.targetBranch, only.branch), eq(milestones.targetBranch, only.branch))
            )
      )
      .groupBy(repoBindings.id, missions.id, milestones.id)
      .orderBy(sql`${missions.status} = 'active' desc`, asc(missions.createdAt), asc(missions.id))

    return rows.map(({ missionBranch, milestoneBranch, ...row }) => ({
      ...row,
      made: madeFrom({ milestone: milestoneBranch, [missionLayer]: missionBranch }, row.repository.defaultTargetBranch)
        .first
    }))
  })

/** The branches of open epics, as the Runs that started from them found them, outside a Mission that is not active. */
export const epicBranches = (tx: Transaction, only?: Only) =>
  Effect.gen(function* () {
    const epicId = sql<string>`${runs.inputJson} -> 'epic' ->> 'taskId'`

    const rows = yield* tx
      .selectDistinctOn([runs.repoBindingId, runs.baseBranch], {
        repository: repoBindings,
        branch: runs.baseBranch,
        epicTaskId: tasks.id,
        teamId: tasks.teamId
      })
      .from(runs)
      .innerJoin(repoBindings, and(eq(repoBindings.id, runs.repoBindingId), activeRepository))
      .innerJoin(tasks, and(eq(tasks.id, epicId), eq(tasks.workspaceId, runs.workspaceId)))
      .leftJoin(missions, eq(missions.id, tasks.missionId))
      .where(
        and(
          eq(runs.baseBranchLayer, 'epic'),
          isNotNull(runs.baseBranch),
          notInArray(tasks.stateCategory, doneCategories),
          only === undefined
            ? or(isNull(missions.id), eq(missions.status, 'active'))
            : and(eq(runs.repoBindingId, only.repository.id), eq(runs.baseBranch, only.branch))
        )
      )
      .orderBy(runs.repoBindingId, runs.baseBranch, desc(runs.createdAt))

    return yield* Effect.forEach(rows, ({ repository, branch, epicTaskId, teamId }) =>
      Effect.map(taskBranchLayers(tx, repository.workspaceId, epicTaskId), layers => {
        const { from, first } = madeFrom(layers, repository.defaultTargetBranch)

        return {
          repository,
          teamId,
          beneath: layerBranches(layers, first),
          epic: { branch: branch ?? '', from, epicTaskId, kept: true } satisfies LayerBranch
        }
      })
    )
  })

/**
 * `branch` and the branches beneath it, the deepest first, when it is an open Mission's, Milestone's or epic's in the
 * repository; none for any other branch.
 */
export const keptBranchChain = (tx: Transaction, repository: RepositoryRow, branch: string) =>
  Effect.gen(function* () {
    if (branch === repository.defaultTargetBranch) return []

    for (const { made } of yield* namedBranches(tx, { repository, branch })) {
      const itself = made.findIndex(each => each.branch === branch)

      if (itself !== -1) return made.slice(0, itself + 1).map((each): LayerBranch => ({ ...each, kept: true }))
    }

    const [found] = yield* epicBranches(tx, { repository, branch })

    return found === undefined ? [] : [...found.beneath, found.epic]
  })

/** The Mission a kept branch is synced for, whose lead is asked: the first that names it, else its epic's. */
export const missionOfBranch = (
  tx: Transaction,
  repository: RepositoryRow,
  { branch, epicTaskId }: { readonly branch: string; readonly epicTaskId: string | null }
) =>
  Effect.gen(function* () {
    const [named] = yield* namedBranches(tx, { repository, branch })

    if (named !== undefined) return { missionId: named.missionId, leadId: named.leadId }

    if (epicTaskId === null) return undefined

    const [ofEpic] = yield* tx
      .select({ missionId: missions.id, leadId: missions.leadId })
      .from(tasks)
      .innerJoin(missions, eq(missions.id, tasks.missionId))
      .where(eq(tasks.id, epicTaskId))
      .limit(1)

    return ofEpic
  })
