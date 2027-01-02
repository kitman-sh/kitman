import type { AgentStepWorkUnit, VerificationWorkUnit } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { RepositoryProfile } from '@kitman-sh/sdk/repository'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as SecureRandom from 'effect/crypto/SecureRandom'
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

  /** Writes files in the branch checked out in the origin. */
  const write = (holding: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      for (const [name, content] of Object.entries(holding)) {
        yield* fs.makeDirectory(`${seed}/${name}`.replace(/\/[^/]*$/u, ''), { recursive: true })
        yield* fs.writeFileString(`${seed}/${name}`, content)
      }
    })

  const commit = (branch: string, holding: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      yield* write(holding)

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

  /** The files a commit or branch of the origin changed since its first parent, as `git diff --name-status` lists them. */
  const changed = (revision: string) =>
    Effect.map(git('diff', '--name-status', '--no-renames', `${revision}^`, revision), said => said.split('\n'))

  const branches = Effect.map(git('for-each-ref', '--format=%(refname:short)', 'refs/heads'), said => said.split('\n'))

  return { url: seed, main, other, feature, git, write, changed, branches }
})

/** A `kitman.config.ts` that declares `commands`, and `network`. */
export const declaringCommands = (
  commands: Readonly<Record<string, string>>,
  network: RepositoryProfile['network'] = []
) => ({
  'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository(${encodeUnknownJsonStringSync({ commands, network })})
`
})

/**
 * No other test file's, as a Runner stops every process on this machine that is marked with the id of work it ends:
 * those of tests that run beside it too.
 */
export const checkedWorkId = `verification-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

/** A Verification of the origin's `feature`. */
export const checkedWork = (
  repository: { readonly url: string; readonly feature: string },
  checks: VerificationWorkUnit['checks']
): VerificationWorkUnit => ({
  kind: 'verification',
  resourceClass: 'compute',
  workspaceId: 'workspace-1',
  id: checkedWorkId,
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

/** An agent Step that merges the origin's `other` into its `feature`, and pushes that to `synced`. */
export const syncWork = (repository: { readonly url: string; readonly feature: string }): AgentStepWorkUnit => {
  const { kind: _kind, revision, checks: _checks, surfaces: _surfaces, ...unit } = checkedWork(repository, [])

  return {
    ...unit,
    kind: 'agent_step',
    id: 'attempt-1',
    stepKey: 'sync',
    attempt: 1,
    brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Sync', outputSchema: { type: 'object' } },
    stepCredential: 'credential',
    checkout: 'write',
    baseRevision: revision,
    mergeTarget: 'other',
    branch: 'synced'
  }
}
