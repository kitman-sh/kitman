import type { DeployStatus, ReleaseListItem } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  changeRequestReference,
  comparedPair,
  comparisonChoices,
  contentsSummary,
  releaseDeployState,
  releaseFacts,
  revertedWords,
  unreleasedSince
} from './releases'

const changeRequest = (id: string, tasks: readonly string[]) => ({
  id,
  provider: 'gitlab' as const,
  number: id,
  title: `Change ${id}`,
  url: `https://gitlab.com/acme/platform/-/merge_requests/${id}`,
  sourceBranch: id,
  targetBranch: 'main',
  mergeRevision: `${id}0000000000000`,
  tasks: tasks.map(key => ({ id: key, key, title: key }))
})

const release = (tag: string, prerelease: boolean, extra: Partial<ReleaseListItem> = {}): ReleaseListItem => ({
  id: `release-${tag}`,
  workspaceId: 'ws',
  repoBindingId: 'repo',
  repository: 'acme/platform',
  tag,
  version: tag.slice(1),
  prerelease,
  notes: '',
  source: 'run',
  state: 'read',
  publishedAt: '2026-11-20T10:00:00.000Z',
  createdAt: '2026-11-20T10:00:00.000Z',
  changeRequests: [],
  deployTargets: [],
  projectedStatus: {
    entity: 'release',
    kind: 'latest',
    role: 'success',
    word: 'Latest',
    since: '2026-11-20T10:00:00.000Z',
    facts: { failedDeploys: 0 }
  },
  ...extra
})

describe('Releases page', () => {
  test('names the Release a branch waits since, or that it is one the person may not see', () => {
    const branch = { branch: 'main', default: true, changeRequests: [], truncated: false, mayBeReleased: false }

    expect(unreleasedSince({ ...branch, since: 'v1.1.0', sinceHidden: false })).toBe(
      'Since v1.1.0, the last Release cut from it'
    )
    expect(unreleasedSince({ ...branch, sinceHidden: true })).toBe('Since a Release you may not see')
    expect(unreleasedSince({ ...branch, sinceHidden: false })).toBe('No Release cut from it yet')
  })

  test('writes a ChangeRequest number as its forge does', () => {
    expect(changeRequestReference({ provider: 'gitlab', number: '42' })).toBe('!42')
    expect(changeRequestReference({ provider: 'azure-devops', number: '42' })).toBe('!42')
    expect(changeRequestReference({ provider: 'gitee', number: '42' })).toBe('!42')
    expect(changeRequestReference({ provider: 'github', number: '42' })).toBe('#42')
  })

  test('counts the ChangeRequests and distinct Tasks a change holds', () => {
    expect(contentsSummary([changeRequest('1', ['KIT-1', 'KIT-2']), changeRequest('2', ['KIT-1'])])).toBe(
      '2 ChangeRequests · 2 Tasks'
    )
    expect(contentsSummary([changeRequest('1', ['KIT-1'])])).toBe('1 ChangeRequest · 1 Task')
    expect(contentsSummary([])).toBe('No ChangeRequests')
  })

  test("names a Release's branch, revision, previous version and contents state", () => {
    expect(
      releaseFacts(release('v1.1.0', false, { branch: 'main', revision: 'abcdef1234567890', previousTag: 'v1.0.0' }))
    ).toEqual([
      { label: 'Branch', value: 'main' },
      { label: 'Revision', value: 'abcdef123456' },
      { label: 'Since', value: 'v1.0.0' }
    ])
    expect(releaseFacts(release('v2.0.0', false, { state: 'pending' }))).toEqual([
      { label: 'Revision', value: 'unknown' },
      { label: 'Contents', value: 'not read yet' }
    ])
  })

  test('says what a Deploy Target has of a Release', () => {
    const state = (status: DeployStatus, since?: string) =>
      releaseDeployState(
        {
          target: 'production',
          ...(since === undefined ? undefined : { since }),
          latest: {
            id: 'deploy-1',
            workspaceId: 'ws',
            repoBindingId: 'repo',
            repository: 'acme/platform',
            target: 'production',
            tag: 'v1.1.0',
            status,
            source: 'run',
            deployedAt: '2026-11-20T10:00:00.000Z'
          }
        },
        time => time.slice(0, 10)
      )

    const since = '2026-11-18T10:00:00.000Z'

    expect(state('deployed', since)).toBe('runs it since 2026-11-18')
    expect(state('rolled_back', since)).toBe('runs it since 2026-11-18')
    expect(state('failed', since)).toBe('runs it since 2026-11-18, latest deploy failed')
    expect(state('deployed')).toBe('no longer runs it, latest deploy 2026-11-20')
    expect(state('failed')).toBe('failed, latest deploy 2026-11-20')
    expect(state('rollback_failed')).toBe('rollback failed, latest deploy 2026-11-20')
  })

  test('names a compared Release beyond those listed among the choices', () => {
    const [newest, older] = [release('v1.1.0', false), release('v0.9.0', false)]

    expect(comparisonChoices([newest], [older, newest])).toEqual([
      { label: 'v1.1.0', value: 'release-v1.1.0' },
      { label: 'v0.9.0', value: 'release-v0.9.0' }
    ])
  })

  test('compares the chosen pair, or the newest with the full version before it', () => {
    const items = [release('v1.1.0', false), release('v1.1.0-rc.1', true), release('v1.0.0', false)]

    expect(comparedPair(items, undefined, undefined)).toEqual({ from: 'release-v1.0.0', to: 'release-v1.1.0' })
    expect(comparedPair(items, 'release-v1.1.0-rc.1', 'release-v1.1.0')).toEqual({
      from: 'release-v1.1.0-rc.1',
      to: 'release-v1.1.0'
    })
    // Chosen from an older page than those loaded.
    expect(comparedPair(items, 'release-v0.9.0', 'release-v1.1.0')).toEqual({
      from: 'release-v0.9.0',
      to: 'release-v1.1.0'
    })
    expect(comparedPair([release('v1.0.0', false)], undefined, undefined)).toBeUndefined()
  })
})

describe('a reverted ChangeRequest a Release contains', () => {
  test('names the later Release the revert is in, or that none has it yet', () => {
    const contained = changeRequest('41', [])
    const at = '2026-11-21T10:00:00.000Z'

    expect(revertedWords(contained)).toBeUndefined()
    expect(revertedWords({ ...contained, reverted: { at } })).toBe('reverted, in no Release yet')
    expect(
      revertedWords({ ...contained, reverted: { at, release: { id: 'release-2', tag: 'v1.2.0', version: '1.2.0' } } })
    ).toBe('reverted in v1.2.0')
  })
})
