import type { HarnessHold, ProgramCrash, StepRestart, WorkUnitOutcome } from '@kitman/core'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { AgentStepFailure } from './agent-step-attempt'
import { CheckDockerUnavailable } from './check-docker'
import { CheckPostgresUnavailable } from './check-postgres-container'
import { ContainerError, SecretProxyUnreachable } from './docker-sandbox'
import { SecretProxyUnavailable } from './docker-secret-proxy'
import { hostCauseOfReason } from './host-cause-reasons'
import { HerdrCoreConnectionLost, HerdrCoreIncompatible, HerdrCoreMissing } from './herdr-core-connection'
import type { DiskSpace } from './step-containers'

/** Free space below which a filesystem of 50 GiB or more is full: the Runner's Steps and checks cannot write. */
export const fullDiskBytes = 1024 ** 3

/** Whether a filesystem the Runner's work writes to is full; a small one, such as a tmpfs, once 2% is left. */
const isFull = (disk: DiskSpace) => disk.available < Math.min(fullDiskBytes, disk.size * 0.02)

/** The sandbox a shared Runner runs a program in could not be started, or its container ended under it. */
export class ProgramSandboxFailed extends Data.TaggedError('ProgramSandboxFailed')<{
  readonly message: string
  readonly hostCause: RunnerHostCause
}> {}

/** The host cause one of the Runner's own typed failures names, if it names one. */
export const hostCauseOfError = (error: Error): RunnerHostCause | undefined => {
  if (error instanceof ProgramSandboxFailed) return error.hostCause

  if (
    error instanceof CheckDockerUnavailable ||
    error instanceof CheckPostgresUnavailable ||
    error instanceof ContainerError
  )
    return 'docker'

  if (
    error instanceof HerdrCoreMissing ||
    error instanceof HerdrCoreIncompatible ||
    error instanceof HerdrCoreConnectionLost ||
    error instanceof SecretProxyUnavailable ||
    error instanceof SecretProxyUnreachable
  )
    return 'sandbox'

  return error instanceof AgentStepFailure ? hostCauseOfReason(error.reason).hostCause : undefined
}

type RunnerOutcome = {
  readonly status: string
  readonly harnessHold?: HarnessHold
  readonly restart?: StepRestart
  readonly hostCause?: RunnerHostCause
  /** Why a Work Unit given back unfinished could not run, which fails it once it keeps happening. */
  readonly crashed?: ProgramCrash
}

/** The provider refused the Runner's own Harness login; one that comes from the Step's Secrets is the Step's. */
const loginRefused = ({ harnessHold, restart }: RunnerOutcome) =>
  restart?.reason === 'login_revoked' || (harnessHold?.reason === 'login_refused' && harnessHold.scope !== 'step')

/**
 * A failed or crashed outcome with its cause on the Runner's host: a filesystem its work writes to that is full,
 * whatever the work said, else a Harness login the Runner's provider refused, else the cause it already names.
 */
export const withHostCause = <Outcome extends RunnerOutcome>(
  outcome: Outcome,
  disks: readonly DiskSpace[]
): Outcome => {
  const full = disks.some(isFull)

  if (outcome.crashed !== undefined)
    return full ? { ...outcome, crashed: { ...outcome.crashed, hostCause: 'disk_full' } } : outcome

  if (outcome.status !== 'failed') return outcome

  const hostCause = full ? 'disk_full' : loginRefused(outcome) ? 'credentials' : outcome.hostCause

  return hostCause === undefined ? outcome : { ...outcome, hostCause }
}

/** Runs a Work Unit and, once it fails or crashes, looks at the host's disks for `withHostCause`. */
export const onRunnerHost =
  <E, R>(disks: Effect.Effect<readonly DiskSpace[], E, R>) =>
  <Outcome extends RunnerOutcome, E1, R1>(execution: Effect.Effect<Outcome, E1, R1>) =>
    Effect.filterOrElse(
      execution,
      outcome => outcome.status !== 'failed' && outcome.crashed === undefined,
      outcome => Effect.map(disks, measured => withHostCause(outcome, measured))
    )

/**
 * A verification's outcome, read against the host's disks as its checks leave them. Checks that failed on a full disk
 * say nothing of the change, so the verification itself fails, with that cause.
 */
export const verifiedOnHost = (outcome: WorkUnitOutcome, disks: readonly DiskSpace[]): WorkUnitOutcome => {
  const failed = outcome.evidence?.head.checks.filter(check => check.status === 'failed') ?? []

  if (outcome.status !== 'completed' || failed.length === 0 || !disks.some(isFull)) return withHostCause(outcome, disks)

  const names = failed.map(check => check.name).join(', ')

  return {
    status: 'failed',
    failureSummary: `The Runner's disk is full, so these failed checks say nothing of the change: ${names}`.slice(
      0,
      4_000
    ),
    hostCause: 'disk_full'
  }
}
