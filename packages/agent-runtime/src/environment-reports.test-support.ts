import type { ReportedUnclaimedEnvironment } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { EngineValue } from './environment/engine'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each test's own, as its Runner's would be
import { makeEnvironmentReports } from './environment-reports'

/** Runner runner-1's reports of its Environments on `engine`, of which each process it starts tells `told`. */
export const reportsHere = (engine: Pick<EngineValue, 'list'>) =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-reports-' })
    const told: ReportedUnclaimedEnvironment[] = []

    return {
      told,
      /** Waits until Kitman was told of `count` states. */
      toldOf: (count: number) =>
        Effect.sleep('20 millis').pipe(
          Effect.repeat({ until: () => told.length >= count }),
          Effect.timeout('20 seconds')
        ),
      start: makeEnvironmentReports({
        directory,
        isAlone: () => true,
        wasNotRemoved: () => false,
        running: Effect.map(engine.list({ runnerId: 'runner-1' }), listed => listed.map(({ id }) => id)),
        report: reported => Effect.sync(() => void told.push(reported))
      })
    }
  })
