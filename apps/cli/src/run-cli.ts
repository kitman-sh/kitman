import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Cause from 'effect/Cause'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Runtime from 'effect/Runtime'
import { cliErrorJson, cliErrorLine } from './cli-error'
import { ownArguments } from './command-help'
import { runEffect } from './commands'
import { printJson } from './output'
import { RunnerDrained, RunnerDrainedExitCode } from './runner-update'
import { terminalConsole } from './terminal-text'

export const runCli = (args: readonly string[]) => {
  const program = runEffect(args).pipe(
    Effect.tapCause(cause => {
      const error = Cause.squash(cause)

      if (error instanceof RunnerDrained) return Console.error(error.message)

      if (!Runtime.getErrorReported(error) || Cause.hasInterruptsOnly(cause)) return Effect.void

      return ownArguments(args).includes('--json') ? printJson(cliErrorJson(error)) : Console.error(cliErrorLine(error))
    }),
    Effect.provide(BunServices.layer),
    Effect.updateService(Console.Console, terminalConsole)
  )

  // Failures are reported above; runMain only turns them into a non-zero exit.
  BunRuntime.runMain(program, {
    disableErrorReporting: true,
    teardown: (exit, onExit) => {
      if (Exit.isFailure(exit) && Cause.squash(exit.cause) instanceof RunnerDrained)
        return onExit(RunnerDrainedExitCode)

      Runtime.defaultTeardown(exit, onExit)
    }
  })
}
