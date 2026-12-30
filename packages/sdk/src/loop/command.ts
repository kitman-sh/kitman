import type { PlatformDigests } from '@kitman/core/build-digests'
import type { BuildPlatform } from '@kitman/core/build-platform'
import type { ResourceClass } from '@kitman/core/resource-class'
import {
  CommandResult,
  commandTimeoutMillisLimit,
  platformRefusal,
  releaseCommandName,
  releaseCommandRefusal,
  type ReleaseCommandSpec
} from '@kitman/core/work-unit'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import { DurableDeferred } from 'effect/workflow'
import { CapabilityDenied, launch, LoopRun, resourceClassSent, StepFailed, takeStep, type CommandLaunch } from './steps'

export { CommandResult, releaseCommandName, type ReleaseCommandSpec }

export const commandDeferred = (step: string) =>
  DurableDeferred.make(`command/${step}`, {
    success: CommandResult,
    error: StepFailed
  })

/**
 * Runs the repository's command `run` at `revision` (the Run's head when left out) on a Runner, with no agent,
 * in the sandbox and network the Run's agent Steps get. `args` are appended, each one argument, never through a shell;
 * `env` and the named `secrets`, which the Loop must declare, are in its environment, the Secrets under an agent Step's
 * rules. In a Loop that writes its checkout, what a command at the Run's head changed is pushed to the Run's branch
 * when it exits 0. It runs once for the Step name: a replay reads its result, and one whose Runner stopped while it ran
 * ends `interrupted` rather than running again, as does one that ran out of its virtual machine's memory, with the
 * `reason` `out_of_memory`. A name the repository has no command of, or whose file is
 * not in the checkout, is `missing` and runs nothing. One that does not exit within `timeout` (30 minutes by default,
 * 3 hours at most) fails the Step. A `build` with `platforms` runs in an Environment, and its result lists the `images`
 * it pushed, also when it ran out of memory.
 *
 * `platform` runs the `build` for that one of its `platforms`, which the command reads in `KITMAN_BUILD_PLATFORM`, on a
 * Runner that builds on that CPU architecture, and waits for one. With `emulate` a Runner known to emulate the platform may
 * take it too, when the `build` also says `emulate: true`. The command and its `platforms` are those of the
 * `kitman.config.ts` at `revision`, not at the base branch; one that does not list `platform` fails the Step. It pushes no
 * change to the Run's branch.
 *
 * A `platform` needs the release `tag` it builds for beside it: Kitman refuses a tag it has no Release of, and one whose
 * Release's commit is not `revision`. The command pushes by digest and writes a JSON object from image name to digest to
 * the file `KITMAN_BUILD_DIGESTS` names; one that exits 0 without it fails the Step. Kitman keeps those digests on the
 * tag's Release, where `releaseBuild` reads them, and never overwrites those a platform has.
 *
 * `digests` is for `deploy` alone: Kitman checks them against the digests kept on the tag's Release and writes them as
 * JSON, by platform and image name, to the file `KITMAN_BUILD_DIGESTS` names.
 */
export const command = (
  name: string,
  request: {
    readonly run: string
    readonly args?: readonly string[]
    readonly revision?: string
    readonly env?: { readonly [name: string]: string }
    readonly secrets?: readonly string[]
    readonly timeout?: Duration.Input
    /** What the command mostly uses; `compute` when left out. */
    readonly resourceClass?: ResourceClass
    /** Which of the `platforms` of the `build` command to build for. */
    readonly platform?: BuildPlatform
    /** Lets a Runner that emulates `platform` take it. */
    readonly emulate?: boolean
    /** The release tag whose images it builds, whose Release is at `revision`. */
    readonly tag?: string
    /** The image digests kept on the Release being deployed, by platform, for `deploy` in `KITMAN_BUILD_DIGESTS`. */
    readonly digests?: PlatformDigests
    /** Metadata for the `release` command: the tag, proved revision, and previous tag when known. */
    readonly release?: ReleaseCommandSpec
  }
) =>
  takeStep(name, 'command', 'run_command', name =>
    Effect.gen(function* () {
      const run = yield* LoopRun
      const undeclared = request.secrets?.find(secret => !run.secrets.has(secret))

      if (undeclared !== undefined)
        return yield* new CapabilityDenied({
          step: name,
          capability: 'run_command',
          secret: undeclared
        })

      const timeoutMillis =
        request.timeout === undefined ? undefined : Duration.toMillis(Duration.fromInputUnsafe(request.timeout))

      if (timeoutMillis !== undefined && (timeoutMillis < 1000 || timeoutMillis > commandTimeoutMillisLimit))
        return yield* new StepFailed({
          step: name,
          reason: 'A command may run for between a second and 3 hours'
        })

      const misplaced = platformRefusal(request)

      if (misplaced !== undefined) return yield* new StepFailed({ step: name, reason: misplaced })

      if (request.platform === undefined && request.emulate !== undefined)
        return yield* new StepFailed({ step: name, reason: '`emulate` needs the `platform` to emulate beside it' })

      const releaseRefusal = releaseCommandRefusal(request)

      if (releaseRefusal !== undefined) return yield* new StepFailed({ step: name, reason: releaseRefusal })

      if (
        request.release !== undefined &&
        request.revision !== undefined &&
        request.revision.toLowerCase() !== request.release.revision.toLowerCase()
      )
        return yield* new StepFailed({
          step: name,
          reason: `\`release\` metadata revision ${request.release.revision} does not match requested revision ${request.revision}`
        })

      const deferred = commandDeferred(name)

      const command: CommandLaunch = {
        run: request.run,
        ...(request.args === undefined ? undefined : { args: request.args }),
        ...(request.revision === undefined ? undefined : { revision: request.revision }),
        ...(request.env === undefined ? undefined : { env: request.env }),
        ...(request.secrets === undefined ? undefined : { secrets: request.secrets }),
        ...(timeoutMillis === undefined ? undefined : { timeoutMillis }),
        ...(request.platform === undefined ? undefined : { platform: request.platform }),
        ...(request.emulate === undefined ? undefined : { emulate: request.emulate }),
        ...(request.tag === undefined ? undefined : { tag: request.tag }),
        ...(request.digests === undefined ? undefined : { digests: request.digests }),
        ...(request.release === undefined ? undefined : { release: request.release })
      }

      const inClass = yield* resourceClassSent(request.resourceClass)

      yield* launch(deferred, (host, token) => host.startVerification({ step: name, command, ...inClass, token }))

      return yield* DurableDeferred.await(deferred)
    })
  )
