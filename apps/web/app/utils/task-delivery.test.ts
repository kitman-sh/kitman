import { describe, expect, test } from 'vitest'
import {
  changeDeliveryLead,
  changeDeliveryWords,
  deliveryChips,
  deliveryStatusLabel,
  failedReleaseEnding,
  latestFailedReleaseOf,
  revertable,
  revertLaunch,
  type ChangeDelivery
} from './task-delivery'

const change = (overrides: Partial<ChangeDelivery> = {}): ChangeDelivery => ({
  changeRequestId: 'cr-1',
  number: '12',
  title: 'Totals',
  url: 'https://gitlab.com/acme/platform/-/merge_requests/12',
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  branch: 'feature/KIT-493',
  status: 'merged',
  prereleases: [],
  deployTargets: [],
  ...overrides
})

const rc = { id: 'release-rc', tag: 'v1.0.0-rc.1', version: '1.0.0-rc.1' }

describe('Where a Task’s change is, in words', () => {
  test('a change on a branch no Release has reached is merged there and not released', () => {
    expect(changeDeliveryWords(change())).toBe('merged to feature/KIT-493, not released')
  })

  test('says not released yet for a repository with Releases and names a failed latest Release', () => {
    const failed = { runId: 'run-1', status: 'completed', outcome: 'deploy_failed', tag: 'v1.0.0' }

    expect(changeDeliveryWords(change({ hasReleases: true }))).toBe('merged to feature/KIT-493, not released yet')
    expect(changeDeliveryLead(change({ hasReleases: true }))).toBe('merged to feature/KIT-493, not released yet')
    expect(changeDeliveryWords(change({ hasReleases: true, latestFailedRelease: failed }))).toBe(
      'merged to feature/KIT-493, not released yet, latest release failed (deploy failed)'
    )
    expect(
      deliveryChips({
        status: 'unreleased',
        changeRequests: [change({ hasReleases: true, latestFailedRelease: failed })]
      })
    ).toEqual([
      {
        id: 'cr-1',
        status: 'merged',
        words: 'merged to feature/KIT-493, not released yet, latest release failed (deploy failed)'
      }
    ])
    expect(failedReleaseEnding({ runId: 'r1', status: 'failed' })).toBe('failed')
    expect(failedReleaseEnding({ runId: 'r1', status: 'completed' })).toBe('failed')
    expect(failedReleaseEnding({ runId: 'r1', status: 'canceled' })).toBe('canceled')
    expect(deliveryStatusLabel({ status: 'unreleased', changeRequests: [change({ hasReleases: true })] })).toBe(
      'Merged, not released yet'
    )
  })

  test('hides unreleased wording and failed Release for a repository without Releases or once released', () => {
    const failed = { runId: 'run-1', status: 'failed' }

    expect(changeDeliveryWords(change({ hasReleases: false, latestFailedRelease: failed }))).toBe(
      'merged to feature/KIT-493'
    )
    expect(changeDeliveryLead(change({ hasReleases: false, latestFailedRelease: failed }))).toBe(
      'merged to feature/KIT-493'
    )
    expect(latestFailedReleaseOf(change({ hasReleases: false, latestFailedRelease: failed }))).toBeUndefined()
    expect(deliveryStatusLabel({ status: 'unreleased', changeRequests: [change({ hasReleases: false })] })).toBe(
      'Merged'
    )
    expect(
      changeDeliveryWords(
        change({
          status: 'released',
          hasReleases: true,
          release: { id: 'release', tag: 'v1.0.0', version: '1.0.0' },
          latestFailedRelease: failed
        })
      )
    ).toBe('merged to feature/KIT-493, released in 1.0.0')
    expect(
      latestFailedReleaseOf(
        change({
          status: 'released',
          hasReleases: true,
          release: { id: 'release', tag: 'v1.0.0', version: '1.0.0' },
          latestFailedRelease: failed
        })
      )
    ).toBeUndefined()
  })

  test('a change Kitman cannot place in a version says so, not that it is not released', () => {
    expect(changeDeliveryWords(change({ status: 'unknown', prereleases: [rc] }))).toBe(
      'merged to feature/KIT-493, in prerelease 1.0.0-rc.1, release not known'
    )
  })

  test('names its branch, each prerelease as one, and the full version that contains it', () => {
    expect(changeDeliveryWords(change({ status: 'prerelease', prereleases: [rc] }))).toBe(
      'merged to feature/KIT-493, in prerelease 1.0.0-rc.1, not released'
    )
    expect(
      changeDeliveryWords(
        change({
          status: 'released',
          prereleases: [rc, { id: 'release-rc2', tag: 'v1.0.0-rc.2', version: '1.0.0-rc.2' }],
          release: { id: 'release', tag: 'v1.0.0', version: '1.0.0' }
        })
      )
    ).toBe('merged to feature/KIT-493, in prereleases 1.0.0-rc.1, 1.0.0-rc.2, released in 1.0.0')
  })

  test('a reverted change is taken out, in no version', () => {
    expect(
      changeDeliveryWords(
        change({
          status: 'reverted',
          prereleases: [rc],
          release: { id: 'release', tag: 'v1.0.0', version: '1.0.0' }
        })
      )
    ).toBe('merged to feature/KIT-493, taken out by a revert')
  })

  test('names the Deploy Targets that run it, and those that still run a reverted one', () => {
    const on = (target: string) => ({ target, tag: 'v1.0.0', since: '2026-11-01T00:00:00.000Z' })

    expect(
      changeDeliveryWords(
        change({
          status: 'released',
          release: { id: 'release', tag: 'v1.0.0', version: '1.0.0' },
          deployTargets: [on('staging'), on('production')]
        })
      )
    ).toBe('merged to feature/KIT-493, released in 1.0.0, runs on staging, production')
    expect(changeDeliveryWords(change({ status: 'reverted', deployTargets: [on('production')] }))).toBe(
      'merged to feature/KIT-493, taken out by a revert, still runs on production'
    )
  })

  test('a row says where each change is, and which one it is when there are several', () => {
    const words = (changeRequests: readonly ChangeDelivery[]) =>
      deliveryChips({ status: 'unreleased', changeRequests }).map(chip => chip.words)

    expect(words([change()])).toEqual(['merged to feature/KIT-493, not released'])
    expect(
      words([
        change(),
        change({ changeRequestId: 'cr-2', number: '13' }),
        change({
          changeRequestId: 'cr-3',
          number: '4',
          repository: 'acme/web',
          branch: 'main',
          status: 'released',
          release: { id: 'release', tag: 'v1.0.0', version: '1.0.0' }
        })
      ])
    ).toEqual([
      'acme/platform#12 merged to feature/KIT-493, not released',
      'acme/platform#13 merged to feature/KIT-493, not released',
      'acme/web#4 merged to main, released in 1.0.0'
    ])
  })
})

describe('Reverting a Task’s change', () => {
  test('starts Revert for the change, in the Task’s Team and the change’s repository, for no Task', () => {
    expect(revertLaunch('ws-1', { team: { id: 'team-1', key: 'KIT', name: 'Kitman' } }, change())).toEqual({
      workspaceId: 'ws-1',
      loop: 'revert',
      teamId: 'team-1',
      input: { changeRequestId: 'cr-1' },
      context: { repoBindingId: 'repo-1' }
    })
  })

  test('carries the reason it comes out, when one is given', () => {
    const team = { team: { id: 'team-1', key: 'KIT', name: 'Kitman' } }

    expect(revertLaunch('ws-1', team, change(), '  It locks people out ').input).toEqual({
      changeRequestId: 'cr-1',
      reason: 'It locks people out'
    })
    expect(revertLaunch('ws-1', team, change(), '  ').input).toEqual({ changeRequestId: 'cr-1' })
  })

  test('is offered for a change of the Task’s Team still in its branch, not one a revert took out', () => {
    expect(revertable(change({ status: 'released', teamId: 'team-1' }), 'team-1')).toBe(true)
    expect(revertable(change({ status: 'reverted', teamId: 'team-1' }), 'team-1')).toBe(false)
    expect(revertable(change({ status: 'released', teamId: 'team-2' }), 'team-1')).toBe(false)
    expect(revertable(change({ status: 'released' }), 'team-1')).toBe(false)
  })
})
