import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { engineProgram } from '@kitman/agent-runtime/environment/engine-files'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { EngineUnderTest, readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { herdrCoreProgram } from '@kitman/agent-runtime/environment/herdr-core-program'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { CliError } from './errors'
import { ownHerdrCore } from './own-herdr-core.test-support'
import { EngineFilesUnderTest, images, obstacle, realEngineTests } from './environments.test-support'

const terminalObstacle =
  obstacle ??
  (await Effect.runPromise(
    herdrCoreProgram.pipe(
      Effect.as(undefined),
      Effect.catch(({ message }) => Effect.succeed(message))
    )
  ))

/** Fills its terminal's screen with the terminal's size, and how many lines were typed with the last in capitals. */
const fullScreenProgram = `stty -echo
lines=0 last=
draw() { printf '\\033[?1049h\\033[H\\033[2J[%s] %s:%s.' "$(stty size)" "$lines" "$last"; }
trap draw WINCH
draw
while :; do
  if read -r -t 1 line; then
    lines=$((lines + 1))
    last=$(echo "$line" | tr a-z A-Z)
    draw
  fi
done`

const guestHerdrCore = '/root/.local/bin/herdr-core'

const smallWindow = { cols: 80, rows: 24 }

/** A full-screen program in a terminal of an Environment's own herdr-core, reached from this machine's. */
const terminalInEnvironment = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const engine = yield* Engine
  const files = yield* EngineFilesUnderTest

  const { id } = yield* Effect.acquireRelease(
    engine.create({
      runnerId: 'runner-1',
      work: { kind: 'other' },
      image: images.alpine,
      cpus: 1,
      memory: GiB.make(1)
    }),
    environment => Effect.orDie(engine.remove(environment.id))
  )

  yield* engine.start(id)
  yield* engine.writeFile(id, guestHerdrCore, yield* fs.readFile(yield* herdrCoreProgram))

  // Started by a connection from outside instead, the core and its terminals would end with that connection.
  const started = yield* engine.run(id, {
    command: ['sh', '-c', `chmod +x ${guestHerdrCore} && ${guestHerdrCore} ls --json`]
  })

  yield* readCommandOutput(started).pipe(
    Effect.filterOrFail(
      ({ exit }) => exit?.exitCode === 0,
      ({ output }) => new CliError({ message: `herdr-core did not start in the Environment: ${output}` })
    )
  )

  const core = yield* ownHerdrCore
  const smolvm = engineProgram(files, pinnedEngine.version)
  yield* core.addMachine(
    'environment',
    `'${smolvm}' machine exec --state-dir '${files.state}' --name ${id} -i -- sh -c`
  )

  return { engine, id, core, terminal: yield* core.start('environment', ['sh', '-c', fullScreenProgram]) }
})

const interruptions: readonly {
  readonly name: string
  readonly interrupt: (
    given: Effect.Success<typeof terminalInEnvironment>
  ) => Effect.Effect<unknown, Error, EngineUnderTest | BunServices.BunServices>
}[] = [
  { name: "a restart of the machine's herdr-core", interrupt: ({ core }) => core.restart },
  {
    name: 'a restart of the Engine',
    interrupt: ({ engine }) =>
      Effect.gen(function* () {
        yield* (yield* EngineUnderTest).restart
        yield* engine.list({})
      })
  },
  {
    name: 'a pause of its VM',
    interrupt: ({ engine, id }) => Effect.andThen(engine.pause(id), engine.resume(id))
  }
]

realEngineTests(it => {
  it.effect(
    'runs a full-screen terminal under herdr-core in an Environment, to attach to, type into, resize and detach from',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(terminalObstacle !== undefined, terminalObstacle)

        const { core, terminal } = yield* terminalInEnvironment
        const window = yield* core.attach(terminal, smallWindow, '[24 80] 0:.')

        yield* window.type('hello\r')
        yield* window.shows('[24 80] 1:HELLO.')
        yield* window.resize({ cols: 120, rows: 40 })
        yield* window.shows('[40 120] 1:HELLO.')
        expect(yield* window.detach).toBe(0)

        yield* core.attach(terminal, smallWindow, '[24 80] 1:HELLO.')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 180_000 }
  )

  for (const { name, interrupt } of interruptions)
    it.effect(
      `keeps a herdr-core terminal in an Environment through ${name}, to attach to and type into again`,
      ({ skip }) =>
        Effect.gen(function* () {
          skip(terminalObstacle !== undefined, terminalObstacle)

          const given = yield* terminalInEnvironment
          const { core, terminal } = given
          const before = yield* core.attach(terminal, smallWindow, '[24 80] 0:.')
          yield* before.type('before\r')
          yield* before.shows('[24 80] 1:BEFORE.')
          expect(yield* before.detach).toBe(0)

          yield* interrupt(given)

          const after = yield* core.attach(terminal, smallWindow, '[24 80] 1:BEFORE.')
          yield* after.type('after\r')
          yield* after.shows('[24 80] 2:AFTER.')
          expect(yield* after.detach).toBe(0)
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 180_000 }
    )
})
