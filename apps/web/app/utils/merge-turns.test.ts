import type { RepoBinding, ResourceClaim } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { heldMergeTurns } from './merge-turns'

// SAFETY: test double; only the fields heldMergeTurns reads are provided.
const binding = { id: 'Repo_1', owner: 'acme', name: 'platform' } as RepoBinding

const heldBy = {
  actorType: 'human',
  actorId: 'user-1',
  name: 'Ada',
  reason: '0.14.0-rc.1 is cut',
  heldAt: '2026-11-22T09:00:00.000Z',
  letThrough: []
}

describe('heldMergeTurns', () => {
  test('names the repository and branch of each merge turn a person holds, and leaves out the rest', () => {
    const claims: ResourceClaim[] = [
      { resource: 'merge:repo_1:release-0.14.0', heldBy, waiting: ['run-1', 'run-2'] },
      { resource: 'merge:repo_1:main', runId: 'run-3', loopId: 'conductor', runStatus: 'running', waiting: [] },
      { resource: 'stage', heldBy, waiting: [] },
      { resource: 'merge:other:main', heldBy, waiting: [] }
    ]

    expect(heldMergeTurns(claims, [binding])).toEqual([
      {
        resource: 'merge:repo_1:release-0.14.0',
        repository: 'acme/platform',
        branch: 'release-0.14.0',
        heldBy,
        waiting: 2
      }
    ])
  })
})
