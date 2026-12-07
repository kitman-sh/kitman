import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  deliversInto,
  forgeReportsConflict,
  isBranchName,
  layeredTarget,
  madeFrom,
  TargetBranchUpdate
} from './target-branch'

describe('target branch', () => {
  it('takes branch names git accepts', () => {
    for (const name of ['release/next', 'main', 'feature/KIT-493', 'v1.2.x'])
      expect({ name, valid: isBranchName(name) }).toEqual({ name, valid: true })
  })

  it('refuses names git does not', () => {
    for (const name of ['', 'has space', '-x', 'a..b', 'end/', 'a.lock', '.hidden', 'a/.b', 'x~1', 'a:b', 'a@{1}', '@'])
      expect({ name, valid: isBranchName(name) }).toEqual({ name, valid: false })
  })

  it('clears with null and refuses a bad name in an update', () => {
    const decode = Schema.decodeUnknownSync(TargetBranchUpdate)

    expect(decode({ targetBranch: null })).toEqual({ targetBranch: null })
    expect(decode({ targetBranch: 'release/next' })).toEqual({ targetBranch: 'release/next' })
    expect(() => decode({ targetBranch: 'two words' })).toThrow(/branch name/)
  })
})

describe('target branch layers', () => {
  const layers = { task: null, milestone: 'release/0.14-m1', mission: 'release/0.14' }

  it("takes a Task's own branch over its Milestone's and Project's, and a Milestone's over its Project's", () => {
    expect(layeredTarget({ ...layers, task: 'release/1.x' })).toEqual({ branch: 'release/1.x', layer: 'task' })
    expect(layeredTarget(layers)).toEqual({ branch: 'release/0.14-m1', layer: 'milestone' })
    expect(layeredTarget({ mission: 'release/0.14' })).toEqual({ branch: 'release/0.14', layer: 'mission' })
    expect(layeredTarget({})).toBeUndefined()
  })

  it("makes each layer's branch from the next layer's, the deepest first", () => {
    expect(madeFrom(layers, 'master', 'milestone')).toEqual({
      from: 'release/0.14',
      first: [{ branch: 'release/0.14', from: 'master' }]
    })
    expect(madeFrom(layers, 'master', 'mission')).toEqual({ from: 'master', first: [] })
    expect(madeFrom(layers, 'master')).toEqual({
      from: 'release/0.14-m1',
      first: [
        { branch: 'release/0.14', from: 'master' },
        { branch: 'release/0.14-m1', from: 'release/0.14' }
      ]
    })
    // A layer naming the branch beneath it, or the default branch, has nothing to make.
    expect(madeFrom({ milestone: 'master', mission: 'master' }, 'master')).toEqual({ from: 'master', first: [] })
  })

  it("delivers a Milestone's branch into its Project's, a Project's into the default, and a Task's nowhere", () => {
    expect(deliversInto(layers, 'master', 'milestone')).toBe('release/0.14')
    expect(deliversInto({ milestone: 'release/0.14-m1' }, 'master', 'milestone')).toBe('master')
    expect(deliversInto(layers, 'master', 'mission')).toBe('master')
    expect(deliversInto({ ...layers, task: 'release/1.x' }, 'master', 'task')).toBeUndefined()
  })

  it('takes a conflict only from what says so, never a branch that is only behind', () => {
    for (const mergeability of [
      { mergeState: 'dirty' },
      { mergeState: 'conflict' },
      { mergeState: 'need_rebase', conflicts: true },
      { mergeState: 'cannot_be_merged', conflicts: true }
    ])
      expect({ mergeability, conflicts: forgeReportsConflict(mergeability) }).toEqual({ mergeability, conflicts: true })

    for (const mergeability of [
      { mergeState: 'behind' },
      { mergeState: 'need_rebase' },
      { mergeState: 'cannot_be_merged' },
      { mergeState: 'cannot_be_merged', conflicts: false },
      { mergeState: 'checking' },
      { mergeState: 'unknown' },
      {}
    ])
      expect({ mergeability, conflicts: forgeReportsConflict(mergeability) }).toEqual({
        mergeability,
        conflicts: false
      })
  })
})
