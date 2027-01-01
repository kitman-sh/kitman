import { describe, expect, it } from 'bun:test'
import type { RunResult } from '@kitman-sh/sdk/loop'
import { type FailedRelease, judgePrompt, retryPlanOf } from './pm-release-failure'

const releaseFailed: FailedRelease = { _tag: 'ReleaseFailed', runId: 'r-1' }

const deployFailed: FailedRelease = {
  _tag: 'DeployFailed',
  runId: 'r-1',
  tag: '1.2.3',
  deployIds: ['dep-1'],
  deploys: [{ runId: 'd-1', status: 'failed' }]
}

const result = (fields: Partial<RunResult>): RunResult => ({
  runId: 'r-1',
  loop: 'release',
  status: 'completed',
  repoBindingId: 'repo-1',
  ...fields
})

const published = { runId: 'r-1', tag: '1.2.3', revision: 'rev-1', previousTag: '1.2.2' }

describe('retryPlanOf', () => {
  it('lands and releases a ready ChangeRequest again, without the head and approval its Event found', () => {
    const lands = { branch: 'feature/KIT-1', land: 'master', taskId: 'task-1', repoBindingId: 'repo-1' }

    expect(
      retryPlanOf(
        releaseFailed,
        result({ input: { ...lands, readyHead: 'abc', review: 'review-1' }, output: { status: 'gate_failed' } })
      )
    ).toEqual({ _tag: 'Cut', loop: 'release', input: lands })
  })

  it('cuts the version a Release started by hand was cutting', () => {
    const input = {
      repoBindingId: 'repo-1',
      revision: 'rev-1',
      prerelease: 'rc',
      prefix: 'web-v',
      bump: 'minor',
      scheme: 'semver-tags',
      bumpPolicy: 'fixed',
      land: true
    }

    expect(retryPlanOf(releaseFailed, result({ input }))).toEqual({ _tag: 'Cut', loop: 'release', input })
  })

  it('leaves out what Kitman or a calling Loop set for the failed Run alone', () => {
    const input = {
      targetBranch: 'mission/x',
      deliversInto: 'master',
      deliversTo: { target: 'default_branch', layer: 'team' },
      approvedByCaller: true
    }

    expect(retryPlanOf(releaseFailed, result({ input }))).toEqual({
      _tag: 'Cut',
      loop: 'release',
      input: { repoBindingId: 'repo-1' }
    })
  })

  it('retries with the Loop and in the repository of the failed Run, when its Input names neither', () => {
    expect(retryPlanOf(releaseFailed, result({ loop: 'our-release', input: {} }))).toEqual({
      _tag: 'Cut',
      loop: 'our-release',
      input: { repoBindingId: 'repo-1' }
    })
  })

  it('continues the tag a Release that failed had published, though it left no Output', () => {
    expect(retryPlanOf(releaseFailed, result({ status: 'canceled', input: { bump: 'minor' }, published }))).toEqual({
      _tag: 'Deploy',
      loop: 'release',
      tag: '1.2.3',
      input: { repoBindingId: 'repo-1', continues: published }
    })
  })

  it('deploys a landed tag from the branch it landed on, landing nothing again', () => {
    const input = { branch: 'feature/KIT-1', land: 'master', taskId: 'task-1', deployTarget: 'staging' }

    expect(retryPlanOf(deployFailed, result({ input, published }))).toEqual({
      _tag: 'Deploy',
      loop: 'release',
      tag: '1.2.3',
      input: {
        repoBindingId: 'repo-1',
        taskId: 'task-1',
        deployTarget: 'staging',
        branch: 'master',
        continues: published
      }
    })
  })

  it('retries nothing when the Run published in a Team the PM may not see, rather than cut again', () => {
    expect(retryPlanOf(releaseFailed, result({ input: {}, publishedHidden: true }))._tag).toBe('None')
  })

  it('starts a Release Set again only when it tagged nothing', () => {
    const input = { repositories: [{ repoBindingId: 'repo-1' }, { repoBindingId: 'repo-2' }] }
    const set = (fields: Partial<RunResult>) => result({ loop: 'release-set', input, ...fields })

    expect(retryPlanOf(releaseFailed, set({ output: { status: 'gate_failed' } }))).toEqual({
      _tag: 'Cut',
      loop: 'release-set',
      input
    })
    expect(retryPlanOf(releaseFailed, set({ status: 'failed' }))._tag).toBe('None')
    expect(retryPlanOf(deployFailed, set({ output: { status: 'partly_released' } }))._tag).toBe('None')
  })
})

describe('judgePrompt', () => {
  it('names a later Release and its tag and tells the judge to recommend leave_to_lead when already deployed', () => {
    const prompt = judgePrompt(
      'mission-1',
      releaseFailed,
      { _tag: 'Cut', loop: 'release', input: {} },
      ['release Run r-1: failed'],
      {
        runId: 'r-2',
        tag: 'v1.3.0',
        target: 'production'
      }
    )

    expect(prompt).toContain('A later Release Run r-2 (v1.3.0) already deployed this merge to production.')
    expect(prompt).toContain('recommend leave_to_lead')
  })
})
