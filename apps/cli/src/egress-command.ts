import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFiles, egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { resolveRunnerDataDir } from '@kitman/agent-runtime/runner-storage'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Path from 'effect/Path'
import { CliError } from './errors'
import { RunningKitmanVersion } from './running-kitman-version'

export type EgressCommand = {
  readonly action: string
  readonly runnerId: string | undefined
  readonly port: number | undefined
  /** Where it keeps its files, if not in the Runner's data directory. */
  readonly directory: string | undefined
}

/** `kitman egress serve`: decides every connection out of a Runner's Environments until it is stopped. */
export const egressCommand = ({ action, runnerId, port, directory }: EgressCommand) =>
  Effect.gen(function* () {
    if (action !== 'serve') return yield* new CliError({ message: `Unknown command: egress ${action}` })

    // It names a directory.
    if (runnerId === undefined || !/^[\w-]+$/u.test(runnerId))
      return yield* new CliError({ message: 'egress serve requires --runner <runner-id>' })

    if (port === undefined) return yield* new CliError({ message: 'egress serve requires --port <port>' })

    const files =
      directory === undefined
        ? egressFiles((yield* resolveRunnerDataDir).dataDir, runnerId)
        : egressFilesIn((yield* Path.Path).resolve(directory))

    yield* startEgress({ files, port, kitman: yield* RunningKitmanVersion })
    yield* Console.log(`Egress decides on 127.0.0.1:${port} and takes policies on ${files.socket}`)

    return yield* Effect.never
  }).pipe(Effect.scoped)
