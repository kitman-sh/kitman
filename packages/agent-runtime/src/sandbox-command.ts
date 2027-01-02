import type { AgentSandboxPolicy } from '@kitman/core'
import type { ResourcePool } from '@kitman/core/resource-class'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcessSpawner } from 'effect/process'
import { runProcess, type OutputSink } from './command'
import { processTreeCpuTime, stallWatch, type StallBound } from './check-stall'
import { preparing } from './checks-under-way'
import { startDockerSandbox, type DockerSandbox, type DockerService } from './docker-sandbox'
import { dockerSecretProxySocket, startDockerSecretProxy } from './docker-secret-proxy'
import {
  holdSrtPlaceholders,
  pinnedSrtCommand,
  pinnedSrtStepCommand,
  srtArgv,
  srtStepArgv,
  writeSrtSettings,
  type SrtCommand
} from './srt-sandbox'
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
  /** Ends the command once it makes no progress for this long. */
  readonly stall?: StallBound
}

/**
 * The registry of the Secret references a command holds, in `directory`, which the command may not read: its proxy
 * swaps each reference for its value only toward its Secret's hosts.
 */
export type SandboxSecretRegistry = { readonly file: string; readonly directory: string }

export type SandboxCommandInput = {
  readonly policy: AgentSandboxPolicy
  readonly command: SandboxCommand
  readonly secretRegistry?: SandboxSecretRegistry
  /** Wraps the command's own process, once its sandbox is ready. */
  readonly process?: <A, E, R>(process: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
} & (
  | {
      readonly backend: 'srt'
      readonly srtCommand?: SrtCommand
      /** Runs a command that holds Secret references; Kitman's srt-step by default. */
      readonly srtStepCommand?: SrtCommand
      /** Directories whose Unix sockets the command may connect to; srt honours this on macOS only. */
      readonly unixSockets?: readonly string[]
    }
  | {
      readonly backend: 'docker'
      readonly docker: DockerSandbox
      readonly runnerId: string
      /** Names and labels the container, as a StepAttempt's id does. */
      readonly id: string
      /** The resource pool whose share of a contended CPU the container gets. */
      readonly pool?: ResourcePool
      readonly readOnlyPaths?: readonly string[]
      readonly services?: readonly DockerService[]
    }
)

/** Runs one command under `policy` in a SandboxBackend, as an agent Step's Harness runs, and reports how it exited. */
export const runSandboxCommand = (input: SandboxCommandInput) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { command, secretRegistry } = input
      const env = { ...input.policy.environment, ...command.env }
      const asProcess = input.process ?? (process => process)
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      if (input.backend === 'srt') {
        yield* holdSrtPlaceholders(command.cwd, input.policy.writablePaths)

        const { settingsFile } = yield* writeSrtSettings(
          secretRegistry === undefined
            ? input.policy
            : { ...input.policy, readDeniedPaths: [...input.policy.readDeniedPaths, secretRegistry.directory] },
          input.unixSockets
        )

        const argv =
          secretRegistry === undefined
            ? srtArgv(input.srtCommand ?? pinnedSrtCommand(), settingsFile, command.argv)
            : srtStepArgv(
                input.srtStepCommand ?? pinnedSrtStepCommand(),
                settingsFile,
                secretRegistry.file,
                command.argv
              )

        return yield* asProcess(
          runProcess(argv, {
            cwd: command.cwd,
            env,
            timeout: command.timeout,
            ...(command.extendEnv === undefined ? undefined : { extendEnv: command.extendEnv }),
            ...(command.stdin === undefined ? undefined : { stdin: command.stdin }),
            ...(command.onOutput === undefined ? undefined : { onOutput: command.onOutput }),
            ...(command.stall === undefined
              ? undefined
              : {
                  stall: stallWatch(command.stall, pid =>
                    processTreeCpuTime(pid).pipe(
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
                    )
                  )
                })
          })
        )
      }

      const configDir = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-sandbox-' })

      const secretProxy =
        secretRegistry === undefined
          ? undefined
          : yield* startDockerSecretProxy({
              registryFile: secretRegistry.file,
              socket: dockerSecretProxySocket(secretRegistry.directory),
              network: input.policy.network,
              blockedHosts: input.policy.blockedHosts
            })

      const { container } = yield* preparing(
        startDockerSandbox({
          docker: input.docker,
          runnerId: input.runnerId,
          attemptId: input.id,
          policy: { ...input.policy, writablePaths: [...input.policy.writablePaths, configDir] },
          workspace: command.cwd,
          configDir,
          ...(input.pool === undefined ? undefined : { pool: input.pool }),
          ...(input.readOnlyPaths === undefined ? undefined : { readOnlyPaths: input.readOnlyPaths }),
          ...(input.services === undefined ? undefined : { services: input.services }),
          ...(secretProxy === undefined ? undefined : { secretProxy })
        })
      )

      return yield* asProcess(
        input.docker.containers.exec({
          container,
          workdir: command.cwd,
          env,
          command: command.argv,
          timeout: command.timeout,
          ...(command.stdin === undefined ? undefined : { stdin: command.stdin }),
          ...(command.onOutput === undefined ? undefined : { onOutput: command.onOutput }),
          ...(command.stall === undefined
            ? undefined
            : { stall: stallWatch(command.stall, () => input.docker.containers.cpuTime(container)) })
        })
      )
    })
  )
