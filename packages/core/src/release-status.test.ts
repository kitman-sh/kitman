import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import type { DeployStatus } from './deploy'
import { ReleaseProjectedStatus, RepositoryProjectedStatus } from './projected-status'
import {
  projectReleaseStatus,
  projectRepositoryStatus,
  type ReleaseStatusInput,
  type RepositoryStatusInput
} from './release-status'

const at = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour)).toISOString()

const deploy = (target: string, status: DeployStatus, hour: number) => ({ target, status, deployedAt: at(hour) })

const release = (input: Partial<ReleaseStatusInput> = {}) => {
  const status = projectReleaseStatus({ createdAt: at(1), deploys: [], ...input })

  expect(Schema.is(ReleaseProjectedStatus)(status)).toBe(true)

  return status
}

describe("A Release's projected status", () => {
  test('is latest since its creation while no newer Release exists', () => {
    expect(release()).toEqual({
      entity: 'release',
      kind: 'latest',
      role: 'success',
      word: 'Latest',
      since: at(1),
      facts: { failedDeploys: 0 }
    })
  })

  test('is superseded since the newer Release was created', () => {
    expect(release({ supersededAt: at(5), deploys: [deploy('production', 'deployed', 2)] })).toEqual({
      entity: 'release',
      kind: 'superseded',
      role: 'stopped',
      word: 'Superseded',
      since: at(5),
      facts: { failedDeploys: 0 }
    })
  })

  test('is deploy-failed, over latest and superseded, since its latest Deploy to the target it names', () => {
    const deploys = [deploy('production', 'failed', 2), deploy('production', 'failed', 3)]

    const failed = {
      entity: 'release',
      kind: 'deploy-failed',
      role: 'error',
      word: 'Deploy failed',
      reason: 'The deploy to production failed',
      since: at(3),
      facts: { failedDeploys: 1 }
    }

    expect(release({ deploys })).toEqual(failed)
    expect(release({ deploys, supersededAt: at(5) })).toEqual(failed)
  })

  test('says when it was the rollback that failed', () => {
    expect(release({ deploys: [deploy('eu', 'rollback_failed', 2)] })).toMatchObject({
      kind: 'deploy-failed',
      reason: 'The rollback on eu failed'
    })
  })

  test('names every target a deploy last failed on, since the first of those Deploys', () => {
    expect(
      release({
        deploys: [
          deploy('staging', 'failed', 2),
          deploy('staging', 'deployed', 3),
          deploy('production', 'failed', 4),
          deploy('eu', 'failed', 5)
        ]
      })
    ).toMatchObject({
      kind: 'deploy-failed',
      reason: 'Deploys to production and eu failed',
      since: at(4),
      facts: { failedDeploys: 2 }
    })
  })

  test('returns to latest at the Deploy that cleared the failure, not at one after it', () => {
    const deploys = [
      deploy('production', 'failed', 2),
      deploy('production', 'deployed', 3),
      deploy('production', 'deployed', 4)
    ]

    expect(release({ deploys })).toEqual({ ...release(), since: at(3) })
  })

  test('returns when the last of several failed targets clears', () => {
    const deploys = [
      deploy('staging', 'failed', 2),
      deploy('production', 'failed', 2),
      deploy('production', 'deployed', 6),
      deploy('staging', 'deployed', 7)
    ]

    expect(release({ deploys })).toMatchObject({ kind: 'latest', since: at(7) })
  })

  test('counts a rollback to it as clearing its failure', () => {
    expect(
      release({ deploys: [deploy('production', 'failed', 2), deploy('production', 'rolled_back', 3)] })
    ).toMatchObject({ kind: 'latest', since: at(3) })
  })

  test('is superseded since the later of the newer Release and the Deploy that cleared a failure', () => {
    const deploys = [deploy('production', 'failed', 2), deploy('production', 'deployed', 4)]

    expect(release({ deploys, supersededAt: at(3) })).toMatchObject({ kind: 'superseded', since: at(4) })
    expect(release({ deploys, supersededAt: at(5) })).toMatchObject({ kind: 'superseded', since: at(5) })
  })
})

const repository = (input: Partial<RepositoryStatusInput> = {}) => {
  const status = projectRepositoryStatus({ repoBindingId: 'repo-1', changesWaiting: 0, releasable: [], ...input })

  expect(Schema.is(RepositoryProjectedStatus)(status)).toBe(true)

  return status
}

const latestRelease = { createdAt: at(3), publishedAt: at(2) }

const missions = [{ id: 'mission-1', name: 'Launch' }]

const releaseNow = { kind: 'release-now', repoBindingId: 'repo-1', missions }

describe("A repository's projected status", () => {
  test('is never-released with nothing to do while nothing merged', () => {
    expect(repository({ releasable: missions })).toEqual({
      entity: 'repository',
      kind: 'never-released',
      role: 'stopped',
      word: 'Never released',
      since: null,
      facts: { changesWaiting: 0 }
    })
  })

  test('is never-released with what waits, and offers a first Release', () => {
    expect(repository({ changesWaiting: 6, firstWaitingAt: at(4), releasable: missions })).toEqual({
      entity: 'repository',
      kind: 'never-released',
      role: 'stopped',
      word: 'Never released',
      reason: '6 changes waiting',
      since: null,
      action: releaseNow,
      facts: { changesWaiting: 6 }
    })
  })

  test('is up-to-date since the latest Release was created', () => {
    expect(repository({ latestRelease, releasable: missions })).toEqual({
      entity: 'repository',
      kind: 'up-to-date',
      role: 'success',
      word: 'Up to date',
      since: at(3),
      facts: { changesWaiting: 0 }
    })
  })

  test('is changes-waiting since the first merge after the latest Release', () => {
    expect(repository({ latestRelease, changesWaiting: 1, firstWaitingAt: at(5), releasable: missions })).toEqual({
      entity: 'repository',
      kind: 'changes-waiting',
      role: 'warning',
      word: '1 change waiting',
      since: at(5),
      action: releaseNow,
      facts: { changesWaiting: 1 }
    })
  })

  test('is changes-waiting no earlier than the Release that left a merge out', () => {
    expect(repository({ latestRelease, changesWaiting: 2, firstWaitingAt: at(1) })).toMatchObject({ since: at(2) })
  })

  test('offers no Release while no Mission can be released', () => {
    expect(repository({ latestRelease, changesWaiting: 2, firstWaitingAt: at(5) })).not.toHaveProperty('action')
    expect(repository({ changesWaiting: 2 })).not.toHaveProperty('action')
  })
})
