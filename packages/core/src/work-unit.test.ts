import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import {
  isTestFilesCommand,
  platformRefusal,
  releaseCommandArgs,
  releaseCommandEnv,
  releaseCommandName,
  releasePreviousTagVariable,
  releaseRevisionVariable,
  releaseTagVariable,
  releaseVersionVariable,
  testFilesCheck,
  wholeCheck,
  WorkUnit,
  WorkUnitClaimResult,
  WorkUnitCompletion,
  WorkUnitHeartbeatInput
} from './work-unit'

const workUnit = {
  kind: 'verification',
  workspaceId: 'workspace-1',
  id: 'verification-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'verify',
  resourceClass: 'compute',
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2026-08-30T00:01:00.000Z',
    lastHeartbeatAt: '2026-08-30T00:00:00.000Z'
  },
  repoBinding: {
    id: 'repo-1',
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'kitman',
    name: 'platform',
    defaultTargetBranch: 'master'
  },
  revision: 'a'.repeat(40),
  checks: [{ name: 'test', command: 'bun run test' }]
}

describe('testFilesCheck', () => {
  const check = {
    name: 'test',
    command: 'test:affected',
    fullCommand: 'test',
    workingDirectory: 'web',
    readsTarget: true
  }

  test('keeps what the check is under a command of its own, which only that check has', () => {
    const { command, ...rest } = testFilesCheck(check, 'digest')

    expect(rest).toEqual({ name: 'test', workingDirectory: 'web', readsTarget: true })
    expect([check.command, check.fullCommand]).not.toContain(command)
    expect(command).toBe('test:affected # on the files of skipped tests, or failed ones, digest')
    expect(isTestFilesCommand(check, command)).toBe(true)
    // As Runners before KIT-1614 named it.
    expect(isTestFilesCommand(check, 'test:affected # on the files of skipped tests, digest')).toBe(true)
    expect(isTestFilesCommand({ ...check, command: 'test:changed' }, command)).toBe(false)
    expect(isTestFilesCommand(check, check.command)).toBe(false)
  })

  test('never answers for a whole check, and stays within what evidence holds', () => {
    const long = { ...check, command: 'x'.repeat(2_000) }
    const { command } = testFilesCheck(long, 'f'.repeat(16))

    expect(command.length).toBeLessThanOrEqual(2_000)
    expect(isTestFilesCommand(long, command)).toBe(true)
    expect(isTestFilesCommand(wholeCheck({ ...check, fullCommand: check.command }), command)).toBe(false)
  })
})

describe('platformRefusal', () => {
  test('takes a platform and a tag together for `build`, and digests for `deploy` alone', () => {
    const digests = { 'linux/amd64': { api: `sha256:${'a'.repeat(64)}` } }

    expect(platformRefusal({ run: 'smoke' })).toBeUndefined()
    expect(platformRefusal({ run: 'build', platform: 'linux/arm64', tag: 'v1' })).toBeUndefined()
    expect(platformRefusal({ run: 'deploy', digests })).toBeUndefined()
    expect(platformRefusal({ run: 'smoke', digests })).toBe(
      'Only the `deploy` command takes `digests`, and this Step runs `smoke`'
    )
    expect(platformRefusal({ run: 'build', platform: 'linux/arm64', tag: 'v1', digests })).toBe(
      'Only the `deploy` command takes `digests`, and this Step runs `build`'
    )
    expect(platformRefusal({ run: 'smoke', platform: 'linux/arm64', tag: 'v1' })).toBe(
      'Only the `build` command takes a `platform`, and this Step runs `smoke`'
    )
    expect(platformRefusal({ run: 'build', platform: 'linux/arm64' })).toBe(
      'A `platform` needs the `tag` whose images it builds beside it'
    )
    expect(platformRefusal({ run: 'build', tag: 'v1' })).toBe(
      'A `tag` needs the `platform` it builds images for beside it'
    )
  })
})

describe('WorkUnit', () => {
  test('requires frozen repository metadata and a complete lease', () => {
    const validator = guard(WorkUnitClaimResult)
    expect(validator({ workUnit })).toBe(true)
    expect(guard(WorkUnit)({ ...workUnit, lease: { ...workUnit.lease, leaseId: undefined } })).toBe(false)
    expect(guard(WorkUnit)({ ...workUnit, repoBinding: undefined })).toBe(false)
    expect(validator({ attempt: workUnit })).toBe(false)
  })

  test('uses the canonical lease tuple for heartbeats and completion', () => {
    const { leaseExpiresAt: _expiresAt, lastHeartbeatAt: _lastHeartbeatAt, ...lease } = workUnit.lease
    expect(guard(WorkUnitHeartbeatInput)({ workUnitId: workUnit.id, lease })).toBe(true)
    expect(
      guard(WorkUnitCompletion)({
        workUnitId: workUnit.id,
        lease,
        idempotencyKey: 'complete-1',
        outcome: {
          status: 'completed',
          result: {
            stepKey: 'implement',
            outputSchemaRef: { kind: 'typebox_ref', name: 'WorkUnitOutput' },
            summary: 'Completed',
            data: { result: 'ok' },
            refs: []
          }
        }
      })
    ).toBe(true)
  })

  test('takes a Harness that stopped in its error state as a restart for its Step, never as a Runner hold', () => {
    const { leaseExpiresAt: _expiresAt, lastHeartbeatAt: _lastHeartbeatAt, ...lease } = workUnit.lease

    const failed = (outcome: { readonly restart?: object; readonly harnessHold?: object }) =>
      guard(WorkUnitCompletion)({
        workUnitId: workUnit.id,
        lease,
        idempotencyKey: 'complete-1',
        outcome: { status: 'failed', failureSummary: 'The Harness stopped in its error state.', ...outcome }
      })

    expect(failed({ restart: { reason: 'harness_error' } })).toBe(true)
    expect(failed({ harnessHold: { reason: 'harness_error' } })).toBe(false)
    expect(failed({ harnessHold: { reason: 'harness_error', scope: 'step' } })).toBe(false)
  })

  test('carries release command metadata and derives positional args and KITMAN_RELEASE_* env', () => {
    const revision = 'b'.repeat(40)

    expect(releaseCommandName).toBe('release')
    expect(releaseCommandArgs({ tag: 'v1.2.3', revision })).toEqual(['v1.2.3', revision])
    expect(releaseCommandEnv({ tag: 'v1.2.3', revision, previousTag: 'v1.2.2' })).toEqual({
      [releaseTagVariable]: 'v1.2.3',
      [releaseVersionVariable]: '1.2.3',
      [releaseRevisionVariable]: revision,
      [releasePreviousTagVariable]: 'v1.2.2'
    })
    expect(releaseCommandEnv({ tag: '1.2.3', revision })).toEqual({
      [releaseTagVariable]: '1.2.3',
      [releaseVersionVariable]: '1.2.3',
      [releaseRevisionVariable]: revision
    })
    expect(releaseCommandEnv({ tag: 'pkg@1.2.3', revision })).toEqual({
      [releaseTagVariable]: 'pkg@1.2.3',
      [releaseVersionVariable]: '1.2.3',
      [releaseRevisionVariable]: revision
    })
    expect(releaseCommandEnv({ tag: 'app-v1.2.3', revision })).toEqual({
      [releaseTagVariable]: 'app-v1.2.3',
      [releaseVersionVariable]: '1.2.3',
      [releaseRevisionVariable]: revision
    })
    expect(releasePreviousTagVariable in releaseCommandEnv({ tag: '1.2.3', revision })).toBe(false)

    expect(
      guard(WorkUnit)({
        ...workUnit,
        checks: [],
        command: { run: releaseCommandName, release: { tag: 'v1.2.3', revision, previousTag: 'v1.2.2' } }
      })
    ).toBe(true)
    expect(
      guard(WorkUnit)({
        ...workUnit,
        checks: [],
        command: { run: releaseCommandName, release: { tag: 'v1.2.3' } }
      })
    ).toBe(false)
    expect(
      guard(WorkUnit)({
        ...workUnit,
        checks: [],
        command: { run: releaseCommandName, release: { tag: 'v1.2.3', revision: 'abc1234' } }
      })
    ).toBe(false)
  })
})
