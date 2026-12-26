import type { WorkUnitOutcome } from '@kitman/core'
import { describe, expect, it } from 'vitest'
import { AgentStepFailure } from './agent-step-attempt'
import { CheckDockerUnavailable } from './check-docker'
import { CheckPostgresUnavailable } from './check-postgres-container'
import { ContainerError } from './docker-sandbox'
import { SecretProxyUnavailable } from './docker-secret-proxy'
import { HerdrCoreMissing } from './herdr-core-connection'
import { CommandFailed } from './command'
import { fullDiskBytes, hostCauseOfError, verifiedOnHost, withHostCause } from './runner-host-cause'

const gib = 1024 ** 3

const disk = (available: number) => ({ paths: ['/work'], available, size: 930 * gib })

describe('hostCauseOfError', () => {
  it.each([
    [new CheckDockerUnavailable({ reason: 'timed out' }), 'docker'],
    [new CheckPostgresUnavailable({ reason: 'docker published no port' }), 'docker'],
    [new ContainerError({ message: 'Cannot connect to the Docker daemon' }), 'docker'],
    [new SecretProxyUnavailable({ cause: 'in use' }), 'sandbox'],
    [new HerdrCoreMissing(), 'sandbox'],
    [new AgentStepFailure({ reason: 'sandbox_unavailable', summary: '`docker` is not available.' }), 'sandbox'],
    [new AgentStepFailure({ reason: 'secret_proxy_unavailable', summary: 'The egress container failed' }), 'sandbox']
  ])('reads %s as %s', (error, cause) => {
    expect(hostCauseOfError(error)).toBe(cause)
  })

  it('reads no host cause in a failure of the work, whatever its words say', () => {
    expect(hostCauseOfError(new CommandFailed({ command: 'git', reason: 'fatal: No space left on device' }))).toBe(
      undefined
    )
    expect(hostCauseOfError(new AgentStepFailure({ reason: 'clone_failed', summary: 'ENOSPC' }))).toBeUndefined()
    expect(hostCauseOfError(new Error('Cannot connect to the Docker daemon'))).toBeUndefined()
  })
})

describe('withHostCause', () => {
  const failed: WorkUnitOutcome = { status: 'failed', failureSummary: 'Check bun test failed' }

  it('names a full disk as the cause of any failure while one of its filesystems is full', () => {
    expect(withHostCause(failed, [disk(500 * gib), disk(14 * 1024 ** 2)])).toEqual({
      ...failed,
      hostCause: 'disk_full'
    })
    expect(withHostCause({ ...failed, hostCause: 'docker' }, [disk(fullDiskBytes - 1)]).hostCause).toBe('disk_full')
  })

  it('takes a small filesystem as full by its size', () => {
    const tmpfs = (available: number) => ({ paths: ['/tmp'], available, size: gib / 2 })

    expect(withHostCause(failed, [tmpfs(gib / 4)])).toEqual(failed)
    expect(withHostCause(failed, [tmpfs(1024 ** 2)]).hostCause).toBe('disk_full')
  })

  it('names no host cause for a failure that only mentions a full disk while the disk has room', () => {
    const mentioned: WorkUnitOutcome = { status: 'failed', failureSummary: 'expected ENOSPC: no space left on device' }

    expect(withHostCause(mentioned, [disk(200 * gib)])).toEqual(mentioned)
  })

  it("names a refused Harness login of the Runner's own, not one of the Step's own Secrets", () => {
    const refused: WorkUnitOutcome = { ...failed, harnessHold: { reason: 'login_refused' } }

    expect(withHostCause(refused, [disk(200 * gib)]).hostCause).toBe('credentials')
    expect(
      withHostCause({ ...failed, harnessHold: { reason: 'login_refused', scope: 'step' } }, [disk(200 * gib)]).hostCause
    ).toBeUndefined()
    expect(
      withHostCause({ ...failed, harnessHold: { reason: 'out_of_quota' } }, [disk(200 * gib)]).hostCause
    ).toBeUndefined()
  })

  it("names a login the Runner's own Harness lost while it ran", () => {
    const lost: WorkUnitOutcome = { ...failed, restart: { reason: 'login_revoked' } }

    expect(withHostCause(lost, [disk(200 * gib)]).hostCause).toBe('credentials')
  })

  it('names a full disk on work given back because it crashed', () => {
    const crashed = { status: 'deferred', crashed: { reason: 'it exited with code 1' } }

    expect(withHostCause(crashed, [disk(0)]).crashed).toEqual({ ...crashed.crashed, hostCause: 'disk_full' })
    expect(withHostCause(crashed, [disk(200 * gib)])).toEqual(crashed)
  })

  it('keeps the cause the failure named, and leaves an outcome that did not fail as it is', () => {
    expect(withHostCause({ ...failed, hostCause: 'sandbox' }, [disk(200 * gib)]).hostCause).toBe('sandbox')
    expect(withHostCause({ status: 'completed' }, [disk(0)])).toEqual({ status: 'completed' })
  })
})

describe('verifiedOnHost', () => {
  const checked = (status: 'passed' | 'failed'): WorkUnitOutcome => ({
    status: 'completed',
    evidence: {
      head: {
        revision: 'a'.repeat(40),
        tree: 'b'.repeat(40),
        checks: [{ name: 'test', command: 'bun test', status, durationMs: 1, outputTail: 'ENOSPC' }]
      }
    }
  })

  it('fails a verification whose checks failed on a full disk, naming the disk', () => {
    expect(verifiedOnHost(checked('failed'), [disk(0)])).toEqual({
      status: 'failed',
      failureSummary: "The Runner's disk is full, so these failed checks say nothing of the change: test",
      hostCause: 'disk_full'
    })
  })

  it('keeps the evidence of checks that failed with room on the disk, or that passed', () => {
    expect(verifiedOnHost(checked('failed'), [disk(200 * gib)])).toEqual(checked('failed'))
    expect(verifiedOnHost(checked('passed'), [disk(0)])).toEqual(checked('passed'))
  })
})
