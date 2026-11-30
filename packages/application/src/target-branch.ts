import { deliversInto, type TargetBranchLayers } from '@kitman/core'
import { milestones, projects, tasks, teamDeliverySettings } from '@kitman/db'
import { and, eq, inArray, notInArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

type Reader = Pick<Transaction, 'select'>

const layerColumns = {
  task: tasks.targetBranch,
  milestone: milestones.targetBranch,
  project: projects.targetBranch
}

/** The target branch a Task names, and its Milestone's and Project's. */
export const taskBranchLayers = (tx: Reader, workspaceId: string, taskId: string) =>
  Effect.map(
    tx
      .select(layerColumns)
      .from(tasks)
      .leftJoin(milestones, eq(milestones.id, tasks.milestoneId))
      .leftJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
      .limit(1),
    ([row]): TargetBranchLayers => row ?? {}
  )

/** The Tasks among `taskIds` whose own, Milestone's or Project's target branch is `branch`. */
export const tasksTargeting = (tx: Reader, workspaceId: string, taskIds: readonly string[], branch: string) =>
  taskIds.length === 0
    ? Effect.succeed(new Set<string>())
    : Effect.map(
        tx
          .select({ id: tasks.id })
          .from(tasks)
          .leftJoin(milestones, eq(milestones.id, tasks.milestoneId))
          .leftJoin(projects, eq(projects.id, tasks.projectId))
          .where(
            and(
              inArray(tasks.id, [...taskIds]),
              eq(tasks.workspaceId, workspaceId),
              or(eq(tasks.targetBranch, branch), eq(milestones.targetBranch, branch), eq(projects.targetBranch, branch))
            )
          ),
        rows => new Set(rows.map(row => row.id))
      )

/** The repository a Run works in, as `branchDeliversInto` reads it. */
type Repository = { readonly id: string; readonly teamId: string | null; readonly defaultTargetBranch: string }

/**
 * The branch `branch` delivers into: a Milestone's into its Project's, else the default branch; a Project's into the
 * default branch. The Run's own Task layers answer first; else open, Workspace-visible Projects with a Task in
 * `repository` that name it, when they agree. None for any other branch, or a Task's own target branch.
 */
export const branchDeliversInto = (
  tx: Reader,
  workspaceId: string,
  repository: Repository,
  branch: string,
  own: TargetBranchLayers = {}
) =>
  Effect.gen(function* () {
    const defaultBranch = repository.defaultTargetBranch
    const unlessItself = (answer: string | undefined) => (answer === branch ? undefined : answer)

    if (branch === defaultBranch) return undefined

    if (own.milestone === branch) return unlessItself(deliversInto(own, defaultBranch, 'milestone'))

    if (own.project === branch) return unlessItself(deliversInto(own, defaultBranch, 'project'))

    const taskRepository = sql`coalesce(${tasks.repoBindingId}, ${teamDeliverySettings.defaultRepoBindingId})`

    // A Task naming no repository works in its Team's usual one, which is the Team's own.
    const inRepository = or(
      sql`${taskRepository} = ${repository.id}`,
      repository.teamId === null ? undefined : and(sql`${taskRepository} is null`, eq(tasks.teamId, repository.teamId))
    )

    const candidates = yield* tx
      .select({ milestone: milestones.targetBranch, project: projects.targetBranch })
      .from(projects)
      .innerJoin(tasks, eq(tasks.projectId, projects.id))
      .leftJoin(teamDeliverySettings, eq(teamDeliverySettings.teamId, tasks.teamId))
      .leftJoin(milestones, and(eq(milestones.projectId, projects.id), eq(milestones.targetBranch, branch)))
      .where(
        and(
          eq(projects.workspaceId, workspaceId),
          eq(tasks.workspaceId, workspaceId),
          eq(projects.visibility, 'workspace'),
          notInArray(projects.status, ['completed', 'canceled']),
          or(eq(milestones.targetBranch, branch), eq(projects.targetBranch, branch)),
          inRepository
        )
      )

    const answers = new Set(
      candidates.map(layers =>
        deliversInto(layers, defaultBranch, layers.milestone === branch ? 'milestone' : 'project')
      )
    )

    const [only] = answers

    return answers.size === 1 ? unlessItself(only) : undefined
  })
