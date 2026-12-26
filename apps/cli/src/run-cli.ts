import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Cause from 'effect/Cause'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { cliErrorJson, cliErrorLine } from './cli-error'
import { runEffect } from './commands'
import { printJson } from './output'
import { terminalConsole } from './terminal-text'

export const runCli = (args: readonly string[]) => {
  const program = runEffect(args).pipe(
    Effect.tapCause(cause => {
      const error = Cause.squash(cause)

      return args.includes('--json') ? printJson(cliErrorJson(error)) : Console.error(cliErrorLine(error))
    }),
    Effect.provide(BunServices.layer),
    Effect.updateService(Console.Console, terminalConsole)
  )

  // Failures are reported above; runMain only turns them into a non-zero exit.
  BunRuntime.runMain(program, { disableErrorReporting: true })
}
