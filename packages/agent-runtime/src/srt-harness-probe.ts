import type { AgentSandboxPolicy } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { optionalEnv } from './env'
import { harnessAdapter } from './harness-adapters'
import { withLinuxSrtLogins, type HarnessDetection } from './harness-detection'
import { runnerStateSandboxPolicy, type RunnerStatePaths } from './herdr-executor'
import { runSandboxCommand } from './sandbox-command'
import {
  harnessesUnsupportedInSrt,
  inheritedEnvironment,
  srtCacheEnvironment,
  srtInheritedEnv,
  type SrtCommand
} from './srt-sandbox'
import { tempDirectoryScoped } from './temp-directory'

export type SrtHarnesses = {
  readonly detection: HarnessDetection
  /** For each Harness that starts in srt, the binary that did. */
  readonly binaries: Readonly<Record<string, string>>
}

/** Each executable named `binary` on `PATH`, in order, once per real file. */
const binariesOnPath = (binary: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dirs = ((yield* optionalEnv('PATH')) ?? '').split(':').filter(dir => dir !== '')
    const seen = new Set<string>()
    const found: string[] = []

    for (const dir of dirs) {
      const candidate = path.join(dir, binary)
      const real = yield* fs.realPath(candidate).pipe(Effect.orElseSucceed(() => undefined))
      const info = real === undefined ? undefined : yield* fs.stat(real).pipe(Effect.orElseSucceed(() => undefined))

      if (real === undefined || info === undefined || info.type !== 'File' || (info.mode & 0o111) === 0) continue

      if (seen.has(real)) continue
      seen.add(real)
      found.push(candidate)
    }

    return found
  })

/**
 * Which detected Harnesses start in srt, and the first binary on `PATH` that does for each. A launcher that installs or
 * writes to the home directory first, as a mise wrapper does, fails there, so a later install on `PATH` is used. On
 * Linux one with no login a Step in srt gets is unavailable too; macOS keeps Claude Code's in the Keychain.
 */
export const harnessesInSrt = (input: {
  readonly detection: HarnessDetection
  readonly runner: RunnerStatePaths
  readonly srtCommand?: SrtCommand
  readonly timeout?: `${number} seconds`
  /** This machine's by default. */
  readonly platform?: NodeJS.Platform
}) =>
  Effect.gen(function* () {
    const detection =
      (input.platform ?? process.platform) === 'linux' ? yield* withLinuxSrtLogins(input.detection) : input.detection

    const fs = yield* FileSystem.FileSystem
    const inherited = yield* inheritedEnvironment(srtInheritedEnv)

    const starts = (harness: string, binary: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const configDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-harness-probe-' })

          const policy: AgentSandboxPolicy = {
            ...runnerStateSandboxPolicy(input.runner, [...(harnessAdapter(harness)?.loginFiles ?? []), configDir]),
            writablePaths: [configDir],
            network: { hosts: [] },
            environment: srtCacheEnvironment(`${configDir}/cache`)
          }

          const ran = yield* runSandboxCommand({
            backend: 'srt',
            policy,
            command: {
              argv: [binary, '--version'],
              cwd: configDir,
              env: inherited,
              extendEnv: false,
              timeout: input.timeout ?? '10 seconds'
            },
            ...(input.srtCommand === undefined ? undefined : { srtCommand: input.srtCommand })
          })

          return ran.exitCode === 0
        })
      ).pipe(Effect.orElseSucceed(() => false))

    const probed = yield* Effect.forEach(
      detection.harnesses.filter(harness => !harnessesUnsupportedInSrt.includes(harness)),
      harness =>
        Effect.gen(function* () {
          const candidates = yield* binariesOnPath(harnessAdapter(harness)?.binary ?? harness)
          const started = yield* Effect.findFirst(candidates, binary => starts(harness, binary))

          return { harness, candidates, binary: Option.getOrUndefined(started) }
        }),
      { concurrency: 'unbounded' }
    )

    const failed = probed.filter(entry => entry.binary === undefined)

    return {
      detection: {
        harnesses: detection.harnesses.filter(harness => !failed.some(entry => entry.harness === harness)),
        unavailable: [
          ...detection.unavailable,
          ...failed.map(entry => ({
            harness: entry.harness,
            missing: [
              `\`${entry.harness} --version\` does not start in srt from any \`${entry.harness}\` on the Runner's PATH`,
              ...entry.candidates.slice(0, 10).map(binary => `tried ${binary}`.slice(0, 240)),
              "put an install that needs no write to your home directory on the Runner's PATH, or set the Runner's sandbox to host in its settings"
            ]
          }))
        ]
      },
      binaries: Object.fromEntries(
        probed.flatMap(entry => (entry.binary === undefined ? [] : [[entry.harness, entry.binary]]))
      )
    } satisfies SrtHarnesses
  })
