import { describe, expect, it } from 'vitest'
import type { ChangeRequestRecord } from './client'
import { mergeBlockers as blockersOf } from './refresh'

const mergeBlockers = (forge: string, payload: Readonly<Record<string, string | boolean | null>> | string) =>
  blockersOf(forge, {
    number: '7',
    title: 'Fix it',
    body: '',
    state: 'opened',
    draft: false,
    sourceBranch: 'fix',
    targetBranch: 'main',
    reviewers: [],
    payload
  } satisfies ChangeRequestRecord)

describe('mergeBlockers', () => {
  it('reads a GitLab merge request with conflicts', () => {
    expect(mergeBlockers('gitlab', { has_conflicts: true, detailed_merge_status: 'conflict' })).toEqual({
      conflicts: true,
      needsRebase: false
    })
  })

  it('reads a GitLab merge request behind its target in a semi-linear project', () => {
    expect(mergeBlockers('gitlab', { has_conflicts: false, detailed_merge_status: 'need_rebase' })).toEqual({
      conflicts: false,
      needsRebase: true
    })
  })

  it('says nothing while GitLab is still checking, as has_conflicts may be of the last head', () => {
    expect(mergeBlockers('gitlab', { has_conflicts: true, detailed_merge_status: 'checking' })).toEqual({})
    expect(mergeBlockers('gitlab', { has_conflicts: true, merge_status: 'unchecked' })).toEqual({})
  })

  it('reads a mergeable GitLab merge request', () => {
    expect(mergeBlockers('gitlab', { has_conflicts: false, detailed_merge_status: 'mergeable' })).toEqual({
      conflicts: false,
      needsRebase: false
    })
  })

  it('reads a GitHub pull request that is dirty or behind', () => {
    expect(mergeBlockers('github', { mergeable: false, mergeable_state: 'dirty' })).toEqual({
      conflicts: true,
      needsRebase: false
    })
    expect(mergeBlockers('github', { mergeable: true, mergeable_state: 'behind' })).toEqual({
      conflicts: false,
      needsRebase: true
    })
  })

  it('says nothing while GitHub has not worked out mergeability', () => {
    expect(mergeBlockers('github', { mergeable: null, mergeable_state: 'unknown' })).toEqual({})
    expect(mergeBlockers('github', 'not a payload')).toEqual({})
  })
})
