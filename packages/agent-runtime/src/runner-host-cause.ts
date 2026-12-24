import type { HarnessHold } from '@kitman/core'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import { AgentStepFailure } from './agent-step-attempt'
import { CheckDockerUnavailable } from './check-docker'
import { CheckPostgresUnavailable } from './check-postgres'
import { HerdrCoreConnectionLost, HerdrCoreIncompatible, HerdrCoreMissing } from './herdr-core-connection'
import type { DiskSpace } from './step-containers'

/** Free space below which a filesystem the Runner's work writes to is full: its Steps and checks cannot write. */
export const fullDiskBytes = 1024 ** 3

const sandboxFailures = new Set([
  'sandbox_unavailable',
  'herdr_unavailable',
  'sandbox_container_unavailable',
  'secret_proxy_unavailable'
])

/** The host cause one of the Runner's own typed failures names, if it names one. */
export const hostCauseOfError = (error: Error): RunnerHostCause | undefined => {
  if (error instanceof CheckDockerUnavailable || error instanceof CheckPostgresUnavailable) return 'docker'

  if (
    error instanceof HerdrCoreMissing ||
    error instanceof HerdrCoreIncompatible ||
    error instanceof HerdrCoreConnectionLost ||
    (error instanceof AgentStepFailure && sandboxFailures.has(error.reason))
  )
    return 'sandbox'

  return undefined
}

/**
 * A failed outcome with its cause on the Runner's host: a filesystem its work writes to that is full, whatever the work
 * said, else a Harness login the Runner's provider refused, else the cause the failure already names.
 */
export const withHostCause = <
  Outcome extends {
    readonly status: string
    readonly harnessHold?: HarnessHold
    readonly hostCause?: RunnerHostCause
  }
>(
  outcome: Outcome,
  disks: readonly DiskSpace[]
): Outcome => {
  if (outcome.status !== 'failed') return outcome

  const hold = outcome.harnessHold

  const hostCause: RunnerHostCause | undefined = disks.some(disk => disk.available < fullDiskBytes)
    ? 'disk_full'
    : hold?.reason === 'login_refused' && hold.scope !== 'step'
      ? 'credentials'
      : outcome.hostCause

  return hostCause === undefined ? outcome : { ...outcome, hostCause }
}
