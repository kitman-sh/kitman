import { describe, expect, layer, type Vitest } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import type * as Layer from 'effect/Layer'
import * as Stream from 'effect/Stream'
import {
  type Command,
  CommandEvent,
  type CommandExit,
  Engine,
  type EnvironmentImage,
  type EnvironmentLabels,
  EnvironmentFileMissing,
  EnvironmentFileTooLarge,
  EnvironmentLost,
  type EnvironmentSpec,
  type EnvironmentWork,
  GiB
} from './engine'

/** What the suite does to an Engine from outside its interface. */
export class EngineUnderTest extends Context.Service<
  EngineUnderTest,
  {
    readonly image: EnvironmentImage
    /** Restarts the Engine's service, returning once it is asked to, whether or not it answers yet. */
    readonly restart: Effect.Effect<void>
    /** Ends an Environment's VM without the Engine being asked to. */
    readonly kill: (environment: string) => Effect.Effect<void>
    /** The directory for what `save` writes. */
    readonly snapshots: string
  }
>()('EngineUnderTest') {}

const sh = (script: string): readonly [string, ...string[]] => ['sh', '-c', script]

/** The commands the suite runs. An Engine that runs no real commands answers each as a shell would. */
export const suiteCommands = {
  fails: sh('echo out; echo err >&2; exit 3'),
  slow: sh('for i in 1 2 3 4 5 6; do echo line $i; sleep 1; done; exit 7'),
  killed: sh('echo before; kill -9 $$'),
  terminated: sh('kill -TERM $$'),
  where: sh('pwd; echo "$GREETING"'),
  long: sh('sleep 600'),
  missing: ['kitman-no-such-program'] as const,
  large: sh('head -c 3000000 /dev/zero')
}

const text = (events: readonly CommandEvent[]) => {
  const decoder = new TextDecoder()

  return events.map(event => (CommandEvent.$is('Output')(event) ? decoder.decode(event.bytes) : '')).join('')
}

const exitOf = (events: readonly CommandEvent[]): CommandExit | undefined => {
  const last = events.at(-1)

  return CommandEvent.$is('Exited')(last) ? last.exit : undefined
}

/** Everything `follow` gives of a command. */
export const readCommandOutput = (command: Command, from?: number) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const events = yield* Stream.runCollect(engine.follow(command, from === undefined ? {} : { from }))

    return { events, output: text(events), exit: exitOf(events) }
  })

const work = (runId: string, workUnitId: string, kind: 'agent' | 'check' = 'check'): EnvironmentWork => ({
  kind,
  runId,
  workUnitId,
  repoBindingId: 'binding-1'
})

/** A created Environment, removed with the scope. */
const created = (spec: Partial<EnvironmentSpec> = {}) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const { image } = yield* EngineUnderTest

    return yield* Effect.acquireRelease(
      engine.create({
        runnerId: 'runner-1',
        work: work('run-1', 'unit-1'),
        image,
        cpus: 1,
        memory: GiB.make(1),
        ...spec
      }),
      ({ id }) => Effect.orDie(engine.remove(id))
    )
  })

const started = Effect.gen(function* () {
  const engine = yield* Engine
  const { id } = yield* created()
  yield* engine.start(id)

  return id
})

/** Holds an implementation of `Engine` to what callers rely on. */
export const engineSuite = <E, More = never>(
  name: string,
  underTest: Layer.Layer<Engine | EngineUnderTest | More, E>,
  options: {
    readonly skip?: boolean
    /** Tests of one implementation alone, on the same Engine, with the services `More` its layer adds. */
    readonly more?: (it: Vitest.MethodsNonLive<Engine | EngineUnderTest | More>) => void
  } = {}
) =>
  describe.skipIf(options.skip === true)(`${name}`, () => {
    layer(underTest, { excludeTestServices: true, timeout: '10 minutes' })(it => {
      it.effect('runs a command and gives its whole output and exit code', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const command = yield* engine.run(yield* started, { command: suiteCommands.fails, name: 'unit-tests' })
          const { output, exit } = yield* readCommandOutput(command)

          expect(command.name).toBe('unit-tests')
          expect(output).toBe('out\nerr\n')
          expect(exit).toEqual({ exitCode: 3 })
        })
      )

      it.effect('follows a command that has ended, from any offset', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { environment, id } = yield* engine.run(yield* started, { command: suiteCommands.fails })
          yield* readCommandOutput({ environment, id })

          const { events, output, exit } = yield* readCommandOutput({ environment, id }, 4)

          expect(output).toBe('err\n')
          expect(events[0]).toMatchObject({ next: 8 })
          expect(exit).toEqual({ exitCode: 3 })
          expect((yield* readCommandOutput({ environment, id }, 8)).events).toEqual([
            CommandEvent.Exited({ exit: { exitCode: 3 } })
          ])
        })
      )

      it.effect('gives output larger than one answer of the Engine whole', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const command = yield* engine.run(yield* started, { command: suiteCommands.large })
          const { output, exit } = yield* readCommandOutput(command)

          expect(output.length).toBe(3_000_000)
          expect(exit).toEqual({ exitCode: 0 })
        })
      )

      it.effect("gives a command its working directory and variables, and a missing program's exit code", () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const environment = yield* started

          const where = yield* engine.run(environment, {
            command: suiteCommands.where,
            cwd: '/usr/bin',
            env: { GREETING: "it's $HOME" }
          })

          expect((yield* readCommandOutput(where)).output).toBe("/usr/bin\nit's $HOME\n")
          expect(
            (yield* readCommandOutput(yield* engine.run(environment, { command: suiteCommands.missing }))).exit
          ).toEqual({
            exitCode: 127
          })
        })
      )

      it.effect('gives every command the variables of its Environment, under its own, and lists its mounts', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const mounts = [{ source: import.meta.dirname, target: '/opt/shared' }] as const
          const { id } = yield* created({ env: { GREETING: 'hello' }, mounts })
          yield* engine.start(id)

          const greeting = (env?: Readonly<Record<string, string>>) =>
            Effect.gen(function* () {
              const spec = { command: suiteCommands.where, cwd: '/usr/bin' } as const

              return (yield* readCommandOutput(yield* engine.run(id, env === undefined ? spec : { ...spec, env })))
                .output
            })

          expect(yield* greeting()).toBe('/usr/bin\nhello\n')
          expect(yield* greeting({ GREETING: 'goodbye' })).toBe('/usr/bin\ngoodbye\n')
          expect(yield* engine.list({})).toMatchObject([{ id, mounts }])
        })
      )

      it.effect('gives the signal that killed a command inside', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const environment = yield* started
          const killed = yield* readCommandOutput(yield* engine.run(environment, { command: suiteCommands.killed }))

          const terminated = yield* readCommandOutput(
            yield* engine.run(environment, { command: suiteCommands.terminated })
          )

          expect(killed.output).toBe('before\n')
          expect(killed.exit).toEqual({ exitCode: 137, signal: 'SIGKILL' })
          expect(terminated.exit).toEqual({ exitCode: 143, signal: 'SIGTERM' })
        })
      )

      it.effect('keeps a command running through a restart of the Engine, and loses none of its output', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { restart } = yield* EngineUnderTest
          const command = yield* engine.run(yield* started, { command: suiteCommands.slow })
          const follower = yield* Effect.forkScoped(readCommandOutput(command))
          yield* Effect.sleep('1500 millis')
          yield* restart

          const whole = { output: 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\n', exit: { exitCode: 7 } }

          expect(yield* readCommandOutput(command)).toMatchObject(whole)
          expect(yield* Fiber.join(follower)).toMatchObject(whole)
        })
      )

      it.effect('lists the commands with a note, in order, with how each ended, through a restart of the Engine', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { restart } = yield* EngineUnderTest
          const environment = yield* started

          expect(yield* engine.noted(environment)).toEqual([])

          const first = yield* engine.run(environment, { command: suiteCommands.fails, note: 'the "first": 100%\n' })
          yield* readCommandOutput(first)
          yield* readCommandOutput(yield* engine.run(environment, { command: suiteCommands.fails }))
          const second = yield* engine.run(environment, { command: suiteCommands.long, note: 'second' })
          yield* Effect.sleep('1500 millis')
          yield* restart

          const noted = yield* engine.noted(environment)

          expect(noted).toEqual([
            {
              command: { environment, id: first.id },
              note: 'the "first": 100%\n',
              ranMillis: expect.any(Number),
              exit: { exitCode: 3 }
            },
            { command: { environment, id: second.id }, note: 'second', ranMillis: expect.any(Number) }
          ])
          expect(noted[1]?.ranMillis).toBeGreaterThan(1000)
        })
      )

      it.effect('lists only the Environments with the labels it is given, and none once they are removed', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const a = yield* created()
          const b = yield* created({ work: work('run-1', 'unit-2') })
          const c = yield* created({ runnerId: 'runner-2', work: { kind: 'other' } })

          const ids = (labels: EnvironmentLabels) =>
            Effect.map(engine.list(labels), found => found.map(({ id }) => id).toSorted())

          expect(yield* ids({})).toEqual([a.id, b.id, c.id].toSorted())
          expect(yield* ids({ runId: 'run-1' })).toEqual([a.id, b.id].toSorted())
          expect(yield* ids({ runId: 'run-1', workUnitId: 'unit-2' })).toEqual([b.id])
          expect(yield* ids({ repoBindingId: 'binding-1', kind: 'check' })).toEqual([a.id, b.id].toSorted())
          expect(yield* ids({ kind: 'agent' })).toEqual([])
          expect(yield* engine.list({ runnerId: 'runner-2' })).toEqual([
            { id: c.id, runnerId: 'runner-2', work: { kind: 'other' }, state: 'created' }
          ])

          yield* Effect.forEach([a, b, c, a], ({ id }) => engine.remove(id))

          expect(yield* engine.list({})).toEqual([])
        })
      )

      it.effect('gives an Environment to another Work Unit, with all of its labels', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { id } = yield* created()
          yield* engine.assign(id, work('run-2', 'unit-9', 'agent'))

          expect(yield* engine.list({ workUnitId: 'unit-1' })).toEqual([])
          expect(yield* engine.list({ workUnitId: 'unit-9' })).toMatchObject([
            { id, runnerId: 'runner-1', work: work('run-2', 'unit-9', 'agent') }
          ])

          yield* engine.assign(id, { kind: 'other' })

          expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id, work: { kind: 'other' } }])
          expect(yield* engine.list({ repoBindingId: 'binding-1' })).toEqual([])
        })
      )

      it.effect('reads back the bytes it writes, and names a file that is missing or over the limit', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const environment = yield* started
          const bytes = Uint8Array.from({ length: 300_000 }, (_, index) => index % 256)
          const path = '/var/tmp/a dir/f#1?.bin'
          yield* engine.writeFile(environment, path, bytes)

          expect(Buffer.from(yield* engine.readFile(environment, path, 300_000)).equals(bytes)).toBe(true)
          expect(yield* Effect.flip(engine.readFile(environment, path, 299_999))).toEqual(
            new EnvironmentFileTooLarge({ path, limit: 299_999 })
          )
          expect(yield* Effect.flip(engine.readFile(environment, '/var/tmp/none', 1))).toEqual(
            new EnvironmentFileMissing({ environment, path: '/var/tmp/none' })
          )
          expect((yield* Effect.flip(engine.readFile(environment, '/var/tmp', 1000)))._tag).toBe('EngineRefused')
        })
      )

      it.effect('pauses and resumes an Environment, whose processor time never falls', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const environment = yield* started
          const command = yield* engine.run(environment, { command: suiteCommands.slow })
          const before = yield* engine.sample(environment)
          yield* engine.pause(environment)
          yield* engine.pause(environment)
          const paused = yield* engine.sample(environment)

          expect(before.memoryMib).toBeGreaterThan(0)
          expect(before.cpuMillis).toBeGreaterThan(0)
          expect(before.pausedCpuMillis).toBe(0)
          expect(paused.memoryMib).toBe(0)
          expect(paused.pausedCpuMillis).toBe(paused.cpuMillis)
          expect(paused.cpuMillis).toBeGreaterThanOrEqual(before.cpuMillis)
          expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ state: 'paused' }])
          expect((yield* Effect.flip(engine.run(environment, { command: suiteCommands.fails })))._tag).toBe(
            'EngineRefused'
          )

          yield* engine.resume(environment)
          yield* engine.resume(environment)

          expect((yield* readCommandOutput(command)).exit).toEqual({ exitCode: 7 })
          expect((yield* engine.sample(environment)).cpuMillis).toBeGreaterThanOrEqual(paused.cpuMillis)
        })
      )

      it.effect('fails with EnvironmentLost once the VM is gone', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { kill } = yield* EngineUnderTest
          const environment = yield* started
          const command = yield* engine.run(environment, { command: suiteCommands.long })
          const follower = yield* Effect.forkScoped(Effect.flip(readCommandOutput(command)))
          yield* kill(environment)
          const lost = new EnvironmentLost({ environment })

          expect(yield* Fiber.join(follower)).toEqual(lost)

          const operations = [
            engine.run(environment, { command: suiteCommands.fails }),
            engine.readFile(environment, '/etc/passwd', 100_000),
            engine.writeFile(environment, '/var/tmp/file', new Uint8Array()),
            engine.sample(environment),
            engine.pause(environment),
            engine.resume(environment)
          ]

          for (const operation of operations) expect(yield* Effect.flip(operation)).toEqual(lost)
          expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ state: 'stopped' }])

          yield* engine.remove(environment)

          for (const operation of [
            ...operations,
            engine.start(environment),
            engine.assign(environment, { kind: 'other' })
          ])
            expect(yield* Effect.flip(operation)).toEqual(lost)
        })
      )

      it.effect('says that a command the VM took down with it was killed, once the Environment starts again', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { kill } = yield* EngineUnderTest
          const environment = yield* started
          const command = yield* engine.run(environment, { command: suiteCommands.long })
          yield* kill(environment)
          yield* engine.start(environment)

          expect((yield* readCommandOutput(command)).exit).toEqual({ exitCode: 137, signal: 'SIGKILL' })
        })
      )

      it.effect("says why an Environment's VM ended", () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { kill } = yield* EngineUnderTest
          const environment = yield* started

          expect(yield* engine.lossOf(environment)).toBeUndefined()

          yield* kill(environment)
          yield* Effect.sleep('50 millis').pipe(
            Effect.andThen(engine.lossOf(environment)),
            Effect.repeat({ until: loss => loss !== undefined }),
            Effect.tap(loss => Effect.sync(() => expect(loss).toBe('vm_exited')))
          )

          yield* engine.start(environment)
          expect(yield* engine.lossOf(environment)).toBeUndefined()

          yield* engine.remove(environment)
          expect(yield* engine.lossOf(environment)).toBe('unknown')
        })
      )

      it.effect('starts Environments of their own from one it saved, which runs on', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { snapshots } = yield* EngineUnderTest
          const saved = yield* started
          const file = '/var/tmp/state'

          const content = (environment: string) =>
            Effect.map(engine.readFile(environment, file, 100), bytes => new TextDecoder().decode(bytes))

          const write = (environment: string, text: string) =>
            engine.writeFile(environment, file, new TextEncoder().encode(text))

          yield* write(saved, 'saved')
          yield* readCommandOutput(yield* engine.run(saved, { command: suiteCommands.fails, note: 'of the saved one' }))
          const snapshot = `${snapshots}/suite-${saved}`
          yield* engine.save(saved, snapshot)
          yield* write(saved, 'later')

          for (const unit of ['unit-2', 'unit-3']) {
            const restored = yield* Effect.acquireRelease(
              engine.restore(snapshot, { runnerId: 'runner-1', work: work('run-2', unit) }),
              ({ id }) => Effect.orDie(engine.remove(id))
            )

            expect(restored).toMatchObject({ state: 'created', work: work('run-2', unit) })
            expect(yield* engine.list({ workUnitId: unit })).toEqual([restored])
            yield* engine.start(restored.id)

            expect(yield* content(restored.id)).toBe('saved')
            expect(yield* engine.noted(restored.id)).toEqual([])
            yield* write(restored.id, unit)

            const ran = yield* engine.run(restored.id, { command: suiteCommands.fails })
            expect((yield* readCommandOutput(ran)).exit).toEqual({ exitCode: 3 })
          }

          expect(yield* content(saved)).toBe('later')
        })
      )

      it.effect('refuses to start from a file it did not save', () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { snapshots } = yield* EngineUnderTest

          const refused = yield* Effect.flip(
            engine.restore(`${snapshots}/none`, { runnerId: 'runner-1', work: work('run-2', 'unit-4') })
          )

          expect(refused._tag).toBe('EngineRefused')
          expect(yield* engine.list({ workUnitId: 'unit-4' })).toEqual([])
        })
      )

      options.more?.(it)
    })
  })
