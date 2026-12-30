import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, it } from '@effect/vitest'
import { runProcess } from '@kitman/agent-runtime/command'
import { type CommandExit, EnvironmentImage } from '@kitman/agent-runtime/environment/engine'
import {
  EngineUnderTest,
  engineSuite,
  suiteCommands
} from '@kitman/agent-runtime/environment/engine-suite.test-support'
import {
  type InMemoryCommand,
  makeInMemoryEngine
} from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

/** Set in the Vitest this file starts on itself, where it holds the suite under test instead. */
const innerRun = 'KITMAN_TEST_ENGINE_SUITE_TEARDOWN'

const stopped = 'the Engine under test has stopped'

/** Longer than the 10 seconds Vitest gives a hook that names no timeout, as a real Engine takes on a busy machine. */
const stopTakes = '11 seconds'

const answersAsAShell = ({ command, cwd, env, print }: InMemoryCommand): Effect.Effect<CommandExit> => {
  const prints = (text: string, exit: CommandExit) => Effect.as(print(text), exit)

  switch (command) {
    case suiteCommands.fails:
      return prints('out\nerr\n', { exitCode: 3 })
    case suiteCommands.killed:
      return prints('before\n', { exitCode: 137, signal: 'SIGKILL' })
    case suiteCommands.terminated:
      return prints('', { exitCode: 143, signal: 'SIGTERM' })
    case suiteCommands.where:
      return prints(`${cwd}\n${env?.['GREETING']}\n`, { exitCode: 0 })
    case suiteCommands.missing:
      return prints('not found\n', { exitCode: 127 })
    case suiteCommands.large:
      return prints('\0'.repeat(3_000_000), { exitCode: 0 })
    case suiteCommands.slow:
      return Effect.forEach([1, 2, 3, 4, 5, 6], line => Effect.andThen(print(`line ${line}\n`), Effect.sleep(5))).pipe(
        Effect.as({ exitCode: 7 })
      )
    default:
      return Effect.never
  }
}

const slowToStop = Layer.unwrap(
  Effect.gen(function* () {
    const fake = makeInMemoryEngine({ run: answersAsAShell })

    yield* Effect.addFinalizer(() => Effect.andThen(Effect.sleep(stopTakes), Console.log(stopped)))

    return Layer.merge(
      fake.layer,
      Layer.succeed(EngineUnderTest, {
        image: EnvironmentImage.make(`registry.test/image@sha256:${'0'.repeat(64)}`),
        kill: fake.kill,
        snapshots: '/snapshots',
        restart: Effect.gen(function* () {
          yield* fake.stopService
          yield* Effect.forkDetach(Effect.delay(fake.startService, 20))
        })
      })
    )
  })
)

if (Effect.runSync(Config.String(innerRun).pipe(Config.withDefault(''))) !== '')
  engineSuite('an Engine that is slow to stop', slowToStop)
else
  it.live(
    'lets the last test of an engine suite pass while its Engine takes over 10 seconds to stop',
    () =>
      Effect.gen(function* () {
        // Filtered to one test, the suite would stop its Engine in another hook, so this runs all of it.
        const { exitCode, output } = yield* runProcess(
          ['bun', 'run', 'test:vitest', 'apps/cli/src/engine-suite-teardown.test.ts', '--reporter=default'],
          {
            cwd: `${import.meta.dirname}/../../..`,
            // Asked for real VMs as well, it would wait for the turn of the run it is part of.
            env: { [innerRun]: 'yes', KITMAN_RUN_FILES_DIR: '', KITMAN_TEST_ENVIRONMENTS: '' },
            timeout: '100 seconds'
          }
        )

        expect(output).not.toContain('Hook timed out')
        expect(output).toContain(stopped)
        expect(exitCode).toBe(0)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 120_000 }
  )
