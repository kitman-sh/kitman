import {
  HERDR_CORE_GENERATION,
  HERDR_CORE_INSTALL_COMMAND,
  type HerdrCoreIncompatible,
  type HerdrCoreMissing,
  type HerdrCoreUpdateFailed,
  type HerdrCoreValue,
  type updateHerdrCore
} from '@kitman/agent-runtime/herdr-core-connection'
import { sha256, type RunnerExecutionBackend, type RunnerProblemReport } from '@kitman/core'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import type { ChildProcessSpawner } from 'effect/process'
import { RpcClientError } from 'effect/rpc'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { CliError } from './errors'

/** A Runner Problem only a person can fix: the Runner stops on it, and exits 0 so its service does not restart it. */
export class RunnerStopped extends Data.TaggedError('RunnerStopped')<{ readonly problem: RunnerProblemReport }> {}

/** Kitman refused the Runner's call for the client protocol it speaks: it needs the release Kitman serves. */
export class ClientProtocolOutdated extends Data.TaggedError('ClientProtocolOutdated') {
  override get message() {
    return "Kitman refuses this Runner's client protocol"
  }
}

/** Whether Kitman refused a call, over HTTP or the Runner RPC, for the client protocol it sent. */
export const refusedForClientProtocol = (error: Error) =>
  (error instanceof KitmanClientError || Schema.is(RunnerRpcError)(error)) && error.status === 426

/** A Runner that cannot update itself, such as one in a container, and that Kitman refuses for its client protocol. */
export const updateRequired: RunnerProblemReport = {
  code: 'update_required',
  message:
    "Kitman refuses this Runner's calls: it speaks another client protocol than Kitman, and cannot update itself here.",
  fix: 'Run it from an image with the kitman release your Kitman serves, then start it again.'
}

const pairFix =
  'Run `kitman pair` on this machine. Not signed in there? Mint a Pairing Code on the Runners page and run the command it shows.'

export const credentialMissing = (runnerId: string): RunnerProblemReport => ({
  code: 'credential_missing',
  message: `This machine holds no credential for Runner ${runnerId}.`,
  fix: pairFix
})

const credentialRefused: RunnerProblemReport = {
  code: 'credential_refused',
  message: "Kitman refused this Runner's credential.",
  fix: `Check that this machine's clock is right, with time sync on, and restart the Runner. If Kitman still refuses it: ${pairFix}`
}

const runnerRemoved: RunnerProblemReport = {
  code: 'runner_removed',
  message: 'This Runner no longer exists in Kitman.',
  fix: 'Run `kitman pair` to set it up again, or `kitman runner remove` to clean up this machine.'
}

const sandboxInstall = {
  srt:
    process.platform === 'darwin'
      ? 'Install what it needs with `brew install ripgrep`'
      : 'Install what it needs with `sudo apt install bubblewrap socat ripgrep` (or your distribution’s packages)',
  docker:
    'Install and start Docker (https://docs.docker.com/engine/install/), and give the Runner a Docker image pinned by digest in its settings',
  vm: 'Follow the fix of its `no_kvm` Problem if it has one, install an Engine with `kitman runner engine install`, and set ANTHROPIC_API_KEY in the Runner’s environment for agents to run in it'
}

export const sandboxMissing = (
  sandbox: Exclude<RunnerExecutionBackend, 'host'>,
  missing: readonly string[]
): RunnerProblemReport => ({
  code: 'sandbox_missing',
  message: `\`${sandbox}\` is not available on this host: ${missing.join('; ')}.`.slice(0, 500),
  fix: `${sandboxInstall[sandbox]}, then restart the Runner; or choose another sandbox in its settings, with \`kitman runner settings\` or on its page in Kitman.`
})

/**
 * Where a personal Runner's checks run: where its agents do, since checks run code the agent wrote. `undefined` is the
 * host.
 */
export const personalCheckBackend = (agentSandbox: RunnerExecutionBackend, dockerAvailable: boolean) =>
  agentSandbox === 'srt' || (agentSandbox === 'docker' && dockerAvailable) ? agentSandbox : undefined

/** A personal Runner's agents run in its owner's default herdr-core session; a shared Runner's in one of its own. */
export const herdrCoreSession = (runnerId: string, personal: boolean) =>
  personal ? undefined : `kitman-${sha256(runnerId).slice(0, 16)}`

/** Reaches herdr-core in `session`, or the default one; tests substitute a core. */
export const OpenHerdrCore = Context.Reference<
  (options: {
    readonly session?: string
  }) => Effect.Effect<HerdrCoreValue, never, ChildProcessSpawner.ChildProcessSpawner>
>('kitman/cli/OpenHerdrCore', {
  defaultValue: () => options =>
    Effect.flatMap(
      Effect.promise(() => import('@kitman/agent-runtime/herdr-core-connection')),
      ({ HerdrCore, herdrCoreLayer }) => Effect.provide(Effect.service(HerdrCore), herdrCoreLayer(options))
    )
})

/** Runs `herdr-core update`; tests substitute a stub. */
export const UpdateHerdrCore = Context.Reference<typeof updateHerdrCore>('kitman/cli/UpdateHerdrCore', {
  defaultValue: () => options =>
    Effect.flatMap(
      Effect.promise(() => import('@kitman/agent-runtime/herdr-core-connection')),
      module => module.updateHerdrCore(options)
    )
})

export const herdrCoreMissing = (error: HerdrCoreMissing | HerdrCoreIncompatible): RunnerProblemReport => {
  if (Predicate.isTagged(error, 'HerdrCoreMissing'))
    return {
      code: 'herdr_core_missing',
      message: '`herdr-core` is not installed on this host.',
      fix: `Install it with \`${HERDR_CORE_INSTALL_COMMAND}\`, then restart the Runner.`
    }

  if (error.generation !== HERDR_CORE_GENERATION)
    return {
      code: 'herdr_core_missing',
      message: `${error.message}.`,
      fix: `Update Kitman to a release that speaks herdr-core generation ${error.generation}.`
    }

  return {
    code: 'herdr_core_missing',
    message: `${error.message}.`,
    fix: 'Run `herdr-core update`, then restart the Runner.'
  }
}

const packageManaged = /package manager|homebrew|\bbrew\b|\bnix\b|\bmise\b/i

export const herdrCoreUpdateFailed = (error: HerdrCoreUpdateFailed, runnerId: string): RunnerProblemReport => ({
  code: 'update_failed',
  message: `Updating herdr-core failed, so it stays on ${error.version}: ${error.reason}`.slice(0, 500),
  fix: packageManaged.test(error.reason)
    ? `Update herdr-core through the package manager that installed it, then run \`kitman runner restart ${runnerId}\` here.`
    : `Check that this machine reaches https://releases.herdr.dev, then run \`kitman runner restart ${runnerId}\` here to try again.`
})

/** Kitman's refusal of a call the Runner makes about itself, as the Runner Problem it means. */
export const stopOnRefusal = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.mapError(call, error => {
    if (!(error instanceof KitmanClientError) && !Schema.is(RunnerRpcError)(error)) return error

    if (error.status === 426) return new ClientProtocolOutdated()

    if (error.status === 401 || error.status === 403) return new RunnerStopped({ problem: credentialRefused })

    return error.status === 404 ? new RunnerStopped({ problem: runnerRemoved }) : error
  })

/** A running replica's refused credential, as the Runner Problem it means. */
export const stopWhenRefused = <A, E extends { readonly kind: string }, R>(replica: Effect.Effect<A, E, R>) =>
  Effect.mapError(replica, error =>
    error.kind === 'unauthorized' ? new RunnerStopped({ problem: credentialRefused }) : error
  )

const unreachable = (error: unknown): error is KitmanClientError | RunnerRpcError | RpcClientError.RpcClientError =>
  (error instanceof KitmanClientError && (error.status === undefined || error.status >= 500)) ||
  (Schema.is(RunnerRpcError)(error) && error.status >= 500) ||
  Schema.is(RpcClientError.RpcClientError)(error)

const backoff = Schedule.min([Schedule.exponential('1 second'), Schedule.spaced('1 minute')])

/** How long a starting Runner tries a refused step again, since a clock still syncing at boot gets it refused. */
const refusalRetries = Schedule.max([backoff, Schedule.during('3 minutes')])

const refused = (error: unknown): error is RunnerStopped =>
  error instanceof RunnerStopped && error.problem.code === 'credential_refused'

class StepTimedOut extends Data.TaggedError('StepTimedOut') {}

/**
 * One step of starting a Runner: each attempt is bounded, a network failure or 5xx is tried again with backoff for as
 * long as it takes, a refused credential for a few minutes, and any other failure names the step.
 */
export const startupStep = <A, E, R>(step: string, bound: `${number} seconds`, attempt: Effect.Effect<A, E, R>) =>
  attempt.pipe(
    Effect.timeoutOrElse({ duration: bound, orElse: () => Effect.fail(new StepTimedOut()) }),
    Effect.tapError(error =>
      unreachable(error) ? Console.error(`Runner start: ${step} failed, trying again: ${error.message}`) : Effect.void
    ),
    Effect.retry({ schedule: backoff, while: unreachable }),
    Effect.tapError(error =>
      refused(error)
        ? Console.error(`Runner start: Kitman refused this Runner's credential at ${step}, trying again`)
        : Effect.void
    ),
    Effect.retry({ schedule: refusalRetries, while: refused }),
    Effect.mapError(error => {
      if (error instanceof RunnerStopped || error instanceof ClientProtocolOutdated) return error

      if (error instanceof StepTimedOut)
        return new CliError({ message: `Runner start: ${step} did not finish within ${bound}` })

      return new CliError({
        message: `Runner start: ${step} failed: ${error instanceof Error ? error.message : String(error)}`
      })
    })
  )
