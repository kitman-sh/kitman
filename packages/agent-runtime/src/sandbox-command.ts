import type { AgentSandboxPolicy } from '@kitman/core'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runProcess, type OutputSink } from './command'
import { startDockerSandbox, type DockerSandbox, type DockerService } from './docker-sandbox'
import { pinnedSrtCommand, srtArgv, writeSrtSettings, type SrtCommand } from './srt-sandbox'
import { tempDirectoryScoped } from './temp-directory'

/**
 * One command for a SandboxBackend; `env` adds to the policy's environment, and in `srt` to the Runner's too unless
 * `extendEnv` is false.
 */
export type SandboxCommand = {
  readonly argv: readonly [string, ...string[]]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly extendEnv?: boolean
  readonly stdin?: string
  readonly timeout: Duration.Input
  readonly onOutput?: OutputSink
}

export type SandboxCommandInput = { readonly policy: AgentSandboxPolicy; readonly command: SandboxCommand } & (
  | {
      readonly backend: 'srt'
      readonly srtCommand?: SrtCommand
      /** Directories whose Unix sockets the command may connect to; srt honours this on macOS only. */
      readonly unixSockets?: readonly string[]
    }
  | {
      readonly backend: 'docker'
      readonly docker: DockerSandbox
      readonly runnerId: string
      /** Names and labels the container, as a StepAttempt's id does. */
      readonly id: string
      readonly readOnlyPaths?: readonly string[]
      readonly services?: readonly DockerService[]
    }
)

/** Runs one command under `policy` in a SandboxBackend, as an agent Step's Harness runs, and reports how it exited. */
export const runSandboxCommand = (input: SandboxCommandInput) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { command } = input
      const env = { ...input.policy.environment, ...command.env }

      if (input.backend === 'srt') {
        const { settingsFile } = yield* writeSrtSettings(input.policy, input.unixSockets)

        return yield* runProcess(srtArgv(input.srtCommand ?? pinnedSrtCommand(), settingsFile, command.argv), {
          cwd: command.cwd,
          env,
          timeout: command.timeout,
          ...(command.extendEnv === undefined ? undefined : { extendEnv: command.extendEnv }),
          ...(command.stdin === undefined ? undefined : { stdin: command.stdin }),
          ...(command.onOutput === undefined ? undefined : { onOutput: command.onOutput })
        })
      }

      const configDir = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-sandbox-' })

      const { container } = yield* startDockerSandbox({
        docker: input.docker,
        runnerId: input.runnerId,
        attemptId: input.id,
        policy: { ...input.policy, writablePaths: [...input.policy.writablePaths, configDir] },
        workspace: command.cwd,
        configDir,
        ...(input.readOnlyPaths === undefined ? undefined : { readOnlyPaths: input.readOnlyPaths }),
        ...(input.services === undefined ? undefined : { services: input.services })
      })

      return yield* input.docker.containers.exec({
        container,
        workdir: command.cwd,
        env,
        command: command.argv,
        timeout: command.timeout,
        ...(command.stdin === undefined ? undefined : { stdin: command.stdin }),
        ...(command.onOutput === undefined ? undefined : { onOutput: command.onOutput })
      })
    })
  )
