import { missionCopy } from '~~/shared/types/mission-copy'
import { Atom } from '@effect/atom-vue'
import { isBranchName } from '@kitman/core/browser'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { missionsKey } from './missions'

/** What a typed target branch saves as: a branch name, null when cleared, or why it cannot be saved. */
export const targetBranchDraft = (
  typed: string
): { readonly targetBranch: string | null } | { readonly refused: string } => {
  const name = typed.trim()

  if (name === '') return { targetBranch: null }

  return isBranchName(name)
    ? { targetBranch: name }
    : { refused: 'Give a branch name git accepts, such as release/next, with no spaces, `..` or `~^:?*[\\`' }
}

/** The layer naming a target branch: a Project's, one of its Milestones', or a Task's own. */
export type TargetBranchScope =
  | { readonly kind: 'project'; readonly workspaceId: string; readonly projectId: string }
  | {
      readonly kind: 'milestone'
      readonly workspaceId: string
      readonly projectId: string
      readonly milestoneId: string
    }
  | { readonly kind: 'task'; readonly taskId: string }

export const targetBranchWords = (layer: TargetBranchScope['kind'], targetBranch: string | null) =>
  targetBranch === null
    ? {
        project: "Its work merges into each repository's default branch.",
        milestone: `Its work merges into its ${missionCopy.noun}'s target branch, else each repository's default branch.`,
        task: `Its work merges into its Milestone's or ${missionCopy.noun}'s target branch, else each repository's default branch.`
      }[layer]
    : {
        project: `Its work merges into ${targetBranch}, made from each repository's default branch when missing.`,
        milestone: `Its work merges into ${targetBranch}, made from and delivering into its ${missionCopy.noun}'s target branch, else the default branch.`,
        task: `Its work merges into ${targetBranch}, whatever its Milestone and ${missionCopy.noun} say.`
      }[layer]

export const targetBranchScopeKey = (scope: TargetBranchScope) =>
  scope.kind === 'task'
    ? `task/${scope.taskId}`
    : scope.kind === 'project'
      ? `project/${scope.workspaceId}/${scope.projectId}`
      : `milestone/${scope.workspaceId}/${scope.projectId}/${scope.milestoneId}`

export const targetBranchScopeOf = (key: string): TargetBranchScope => {
  const [kind, first = '', second = '', third = ''] = key.split('/')

  return kind === 'task'
    ? { kind, taskId: first }
    : kind === 'milestone'
      ? { kind, workspaceId: first, projectId: second, milestoneId: third }
      : { kind: 'project', workspaceId: first, projectId: second }
}

export const targetBranchAtom = Atom.family((key: string) => {
  const scope = targetBranchScopeOf(key)

  return kitmanRuntime.atom(
    withApi(api =>
      scope.kind === 'task'
        ? api.getTaskTargetBranch(scope.taskId)
        : scope.kind === 'milestone'
          ? api.getMilestoneTargetBranch(scope.workspaceId, scope.projectId, scope.milestoneId)
          : api.getProjectTargetBranch(scope.workspaceId, scope.projectId)
    )
  )
})

export const setTargetBranchAtom = kitmanRuntime.fn(
  ({ scope, targetBranch }: { readonly scope: TargetBranchScope; readonly targetBranch: string | null }) =>
    withApi(api =>
      scope.kind === 'task'
        ? api.setTaskTargetBranch(scope.taskId, { targetBranch })
        : scope.kind === 'milestone'
          ? api.setMilestoneTargetBranch(scope.workspaceId, scope.projectId, scope.milestoneId, { targetBranch })
          : api.setProjectTargetBranch(scope.workspaceId, scope.projectId, { targetBranch })
    ).pipe(Reactivity.mutation(scope.kind === 'task' ? [] : [missionsKey(scope.workspaceId)]))
)
