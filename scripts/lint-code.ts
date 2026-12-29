// Runs oxlint's shards side by side and prints each one's diagnostics whole, one `file:line:col: error rule: message`
// line apiece. `bun run --parallel` prefixed every line with the shard's padded command, which pushed the diagnostics
// out of sight in job logs and out of a Step's output tail. Arguments, when given, are linted as one shard.
import { availableParallelism } from 'node:os'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runScript } from './script'
import { lintPlan } from './lint-shards'
import { threadBudget } from './thread-budget'

const root = `${import.meta.dir}/..`

const lint = ({ shard, args, env }: ReturnType<typeof lintPlan>['runs'][number]) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const linter = yield* spawner.spawn(
      ChildProcess.make(`${root}/node_modules/.bin/effect-tsgo`, args, {
        cwd: root,
        env,
        extendEnv: true,
        detached: false
      })
    )

    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(linter.stdout)),
        Stream.mkString(Stream.decodeText(linter.stderr)),
        linter.exitCode
      ],
      { concurrency: 3 }
    )

    const output = `${stdout}${stderr}`.trimEnd()

    if (output !== '') yield* Console.log(output)

    return { shard: shard[0], exitCode }
  }).pipe(Effect.scoped)

const requested = process.argv.slice(2)

runScript(
  Effect.gen(function* () {
    // Without a budget the shards share the machine's cores, rather than each taking all of them.
    const budget =
      threadBudget(yield* Config.String('GOMAXPROCS').pipe(Config.withDefault(''))) ?? availableParallelism()

    const { concurrency, runs } = lintPlan(requested, budget)

    const results = yield* Effect.forEach(runs, lint, { concurrency })

    const failed = results.filter(result => result.exitCode !== 0)

    for (const { shard, exitCode } of failed)
      yield* Console.log(`lint:code: oxlint on ${shard} exited with ${exitCode}`)

    if (failed.length > 0) yield* Effect.sync(() => (process.exitCode = 1))
  })
)
