import type { VerificationWorkUnit } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from './command'

/** An origin whose `feature` adds a file and is checked, and whose `other` is another Run's. */
export const checkedOrigin = Effect.fnUntraced(function* (
  files: Readonly<Record<'main' | 'feature', Readonly<Record<string, string>>>>
) {
  const fs = yield* FileSystem.FileSystem
  const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checked-' })

  const git = (...args: readonly string[]) =>
    Effect.map(
      runCommand('git', ['-C', seed, '-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args]),
      said => said.trim()
    )

  const commit = (branch: string, holding: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      for (const [name, content] of Object.entries(holding)) {
        yield* fs.makeDirectory(`${seed}/${name}`.replace(/\/[^/]*$/u, ''), { recursive: true })
        yield* fs.writeFileString(`${seed}/${name}`, content)
      }

      yield* git('add', '--all')
      yield* git('commit', '--quiet', '--allow-empty', '-m', branch)

      return yield* git('rev-parse', 'HEAD')
    })

  yield* git('init', '--quiet', '--initial-branch', 'main')
  const main = yield* commit('main', { 'app/VERSION': '1\n', ...files.main })
  yield* git('checkout', '--quiet', '-b', 'other')
  const other = yield* commit('other', { 'secret.txt': 'of another Run' })
  yield* git('tag', 'other-tag')
  yield* git('checkout', '--quiet', '-b', 'feature', 'main')
  const feature = yield* commit('feature', { 'feature.txt': 'new\n', ...files.feature })

  return { url: seed, main, other, feature }
})

/** A Verification of the origin's `feature`. */
export const checkedWork = (
  repository: { readonly url: string; readonly feature: string },
  checks: VerificationWorkUnit['checks']
): VerificationWorkUnit => ({
  kind: 'verification',
  resourceClass: 'compute',
  workspaceId: 'workspace-1',
  id: 'verification-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'verify-head',
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  repoBinding: {
    id: 'repo-1',
    provider: 'github',
    host: 'github.com',
    owner: 'kitman',
    name: 'demo',
    repositoryUrl: repository.url,
    defaultTargetBranch: 'main'
  },
  revision: repository.feature,
  checks
})
