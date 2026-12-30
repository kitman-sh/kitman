import { identifiedPid, processIdentity, processState } from '@kitman/agent-runtime/process-identity'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { readJsonFile, runnersNotedIn, startedRunnersDir, writePrivateJsonFile } from './config'

const RunnerRecord = Schema.Struct({
  apiUrl: Schema.String,
  dataDir: Schema.String,
  /** The file it was given its credential in, which is the user's. */
  credentialFile: Schema.optionalKey(Schema.String),
  /** Names each process that `kitman runner start` runs it in. */
  processes: Schema.Array(Schema.String)
})

/**
 * What a Runner notes of itself as it starts, so that removing one Runner of this machine knows of every other, also
 * one that has neither a service nor a stored credential here.
 */
export type RunnerRecord = (typeof RunnerRecord)['Type']

export const runnerRecordPath = (runnerId: string) =>
  Effect.map(startedRunnersDir, directory => `${directory}/${runnerId}.json`)

export const runnerRecord = (runnerId: string) =>
  Effect.gen(function* () {
    const read = yield* readJsonFile(yield* runnerRecordPath(runnerId)).pipe(
      Effect.catchTag('SchemaError', () => Effect.undefined)
    )

    return Option.getOrUndefined(Schema.decodeUnknownOption(RunnerRecord)(read))
  })

export const recordedRunners = Effect.flatMap(startedRunnersDir, runnersNotedIn)

const stillRunning = (processes: readonly string[]) =>
  Effect.filter(processes, identity => Effect.map(processState(identity), state => state === 'running'))

/** The processes of a Runner that run now, but for this one. */
export const runnerProcesses = (record: RunnerRecord | undefined) =>
  Effect.map(stillRunning(record?.processes ?? []), running =>
    running.filter(identity => identifiedPid(identity) !== process.pid)
  )

/** Notes that Runner `runnerId` starts in process `pid`, beside those that already run it. */
export const recordRunner = (runnerId: string, pid: number, started: Omit<RunnerRecord, 'processes'>) =>
  Effect.gen(function* () {
    const own = yield* processIdentity(pid)
    const running = yield* stillRunning((yield* runnerRecord(runnerId))?.processes ?? [])

    yield* writePrivateJsonFile(yield* runnerRecordPath(runnerId), {
      ...started,
      processes: [...new Set([...running, ...(own === undefined ? [] : [own])])]
    })
  })

const signal = (processes: readonly string[], name: 'SIGTERM' | 'SIGKILL') =>
  Effect.forEach(processes, identity => Effect.ignore(Effect.try(() => process.kill(identifiedPid(identity), name))), {
    discard: true
  })

/** Those of `processes` that still run once they have had `seconds` to end. */
const outlasting = (processes: readonly string[], seconds: number) =>
  Effect.gen(function* () {
    let running = yield* stillRunning(processes)

    for (let looked = 0; looked < seconds * 10 && running.length > 0; looked += 1) {
      yield* Effect.sleep('100 millis')
      running = yield* stillRunning(running)
    }

    return running
  })

/** Ends `processes` of a Runner, which hands its work back as it stops; the pids of those that did not end. */
export const endRunnerProcesses = (processes: readonly string[]) =>
  Effect.gen(function* () {
    yield* signal(processes, 'SIGTERM')
    const slow = yield* outlasting(processes, 30)
    yield* signal(slow, 'SIGKILL')

    return (yield* outlasting(slow, 5)).map(identifiedPid)
  })
