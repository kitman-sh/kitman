import { readOutlines } from '@kitman-sh/sdk/build'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Path from 'effect/Path'
import { runScript, ScriptError } from './script'

const cpuBudgetMs = 2000

// Far above what contention adds; holds a read that waits, whose CPU time stays low.
const wallBudgetMs = 20_000

const readShippedLoops = Effect.gen(function* () {
  const path = yield* Path.Path

  return yield* readOutlines(path.resolve(import.meta.dir, '../kits/software-engineering'))
})

runScript(
  Effect.gen(function* () {
    // The first read warms the JIT and file caches.
    yield* readShippedLoops

    const started = process.cpuUsage()
    const startedAt = performance.now()

    yield* readShippedLoops

    const { user, system } = process.cpuUsage(started)
    const cpuMs = (user + system) / 1000
    const wallMs = performance.now() - startedAt

    yield* Console.log(`outline_cpu_ms=${Math.round(cpuMs)} outline_wall_ms=${Math.round(wallMs)}`)

    if (cpuMs >= cpuBudgetMs)
      return yield* new ScriptError({
        message: `Reading the shipped Loops took ${Math.round(cpuMs)} ms of CPU time, over the budget of ${cpuBudgetMs} ms.`
      })

    if (wallMs >= wallBudgetMs)
      return yield* new ScriptError({
        message: `Reading the shipped Loops took ${Math.round(wallMs)} ms, over the budget of ${wallBudgetMs} ms.`
      })
  })
)
