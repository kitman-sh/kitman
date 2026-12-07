import { describe, expect, test } from 'vitest'
import { targetBranchDraft, targetBranchScopeKey, targetBranchScopeOf, targetBranchWords } from './target-branch'

describe('target branch', () => {
  test('saves a branch name, clears on an empty field and refuses a name git does not take', () => {
    expect(targetBranchDraft(' release/next ')).toEqual({ targetBranch: 'release/next' })
    expect(targetBranchDraft('  ')).toEqual({ targetBranch: null })
    expect(targetBranchDraft('two words')).toMatchObject({ refused: expect.stringContaining('release/next') })
  })

  test("says where a Mission's, a Milestone's and a Task's work merges", () => {
    expect(targetBranchWords('project', null)).toBe("Its work merges into each repository's default branch.")
    expect(targetBranchWords('project', 'release/next')).toContain('merges into release/next')
    expect(targetBranchWords('milestone', null)).toBe(
      "Its work merges into its Mission's target branch, else each repository's default branch."
    )
    expect(targetBranchWords('milestone', 'release/next-m1')).toBe(
      "Its work merges into release/next-m1, made from and delivering into its Mission's target branch, else the default branch."
    )
    expect(targetBranchWords('task', null)).toContain("its Milestone's or Mission's target branch")
    expect(targetBranchWords('task', 'release/1.x')).toBe(
      'Its work merges into release/1.x, whatever its Milestone and Mission say.'
    )
  })

  test('keys each scope so its setting is read once and found again', () => {
    for (const scope of [
      { kind: 'project', workspaceId: 'ws-1', projectId: 'project-1' },
      { kind: 'milestone', workspaceId: 'ws-1', projectId: 'project-1', milestoneId: 'm-1' },
      { kind: 'task', taskId: 'task-1' }
    ] as const)
      expect(targetBranchScopeOf(targetBranchScopeKey(scope))).toEqual(scope)
  })
})
