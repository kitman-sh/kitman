import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { optionalEnv } from '@kitman/agent-runtime/env'
import { stepHerdrCoreEnvironment } from '@kitman/agent-runtime/step-herdr-core'
import { StepProcesses, stepProcessesLayer } from '@kitman/agent-runtime/step-processes'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { systemctl } from './egress-service.test-support'

const canRun =
  unixSocketsAllowed &&
  (await Effect.runPromise(
    Effect.gen(function* () {
      if ((yield* optionalEnv('KITMAN_CHECK_SANDBOX')) !== undefined) return false

      return yield* Effect.all([runCommand('herdr-core', ['--version']), systemctl('show', '--property=Version')]).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )
    }).pipe(Effect.provide(BunServices.layer))
  ))

const Server = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))

const shortId = () => SecureRandom.uuidV4Unsafe().slice(0, 8)

const property = (unit: string, name: string) =>
  Effect.map(systemctl('show', unit, `--property=${name}`, '--value'), value => value.trim())

type Leftover = { readonly of: string; readonly unit: string }

const isLoaded = ({ unit }: Leftover) => Effect.map(property(unit, 'ActiveState'), state => state !== 'inactive')

/** Removes `leftover` with the scope if the code under test did not. */
const removedWithScope = (leftover: Leftover) =>
  Effect.as(
    Effect.addFinalizer(() => Effect.ignore(systemctl('stop', leftover.unit))),
    leftover
  )

/** The shutdown marker herdr-core made for the server of `env`'s session, starting that server if none runs. */
const shutdownMarker = Effect.fnUntraced(function* (of: string, env: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem

  yield* Effect.addFinalizer(() => Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env })))

  const { pid } = yield* Effect.flatMap(
    runCommand('herdr-core', ['server', 'start'], { env }),
    Schema.decodeEffect(Server)
  )

  const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`)
  const unit = yield* Effect.fromNullishOr(/hc-serve-\w+\.service/u.exec(cgroup)?.[0])
  const marker = yield* Effect.fromNullishOr(/hc-shutdown-\w+\.service/u.exec(yield* property(unit, 'After'))?.[0])

  return yield* removedWithScope({ of, unit: marker })
})

/** A Step with a herdr-core server of its own, the units it has, and what ends it. */
const step = Effect.gen(function* () {
  const processes = yield* StepProcesses
  const [runnerId, attemptId] = [`runner-${shortId()}`, `attempt-${shortId()}`]
  const marker = yield* shutdownMarker('an ended Step', stepHerdrCoreEnvironment(runnerId, attemptId))

  return { units: [marker], end: Effect.asVoid(processes.reapAttempt(runnerId, attemptId)) }
})

/** A test process with an Egress and a herdr-core of its own, the units it has, and `end`, which ends it. */
const testProcess = Effect.fnUntraced(function* (
  of: string,
  end: (handle: ChildProcessSpawner.ChildProcessHandle) => Effect.Effect<unknown, Error>
) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const stateHome = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-leftovers-' })

  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [`${import.meta.dirname}/systemd-leftovers.fixture.ts`], {
      env: { FIXTURE_RUNNER_ID: `test-${shortId()}`, XDG_STATE_HOME: stateHome },
      extendEnv: true,
      stderr: 'inherit'
    })
  )

  const egress = yield* Stream.decodeText(handle.stdout).pipe(
    Stream.splitLines,
    Stream.runHead,
    Effect.flatMap(Effect.fromOption)
  )

  const slice = yield* removedWithScope({ of, unit: yield* property(egress, 'Slice') })
  const session = yield* Effect.fromNullishOr((yield* fs.readDirectory(`${stateHome}/herdr-core`))[0])

  const marker = yield* shutdownMarker(of, { HC_SESSION: session, HC_SOCKET: '', XDG_STATE_HOME: stateHome })

  return { units: [slice, marker], end: Effect.asVoid(end(handle)) }
})

describe.skipIf(!canRun)('the systemd units of Steps and tests', () => {
  it.live(
    'leaves no herdr-core shutdown marker or test Runner slice once a Step or a test process has ended or been killed',
    () =>
      Effect.gen(function* () {
        const running = yield* Effect.all([
          step,
          testProcess('a finished test process', handle =>
            Effect.andThen(Stream.run(Stream.empty, handle.stdin), handle.exitCode)
          ),
          testProcess('a killed test process', handle => handle.kill({ killSignal: 'SIGKILL' }))
        ])

        const units = running.flatMap(each => each.units)

        expect(yield* Effect.filter(units, isLoaded)).toEqual(units)
        yield* Effect.forEach(running, ({ end }) => end)

        const left = yield* Effect.filter(units, isLoaded).pipe(
          Effect.repeat({ schedule: Schedule.spaced('1 second'), times: 60, until: found => found.length === 0 })
        )

        expect(left).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(stepProcessesLayer.pipe(Layer.provideMerge(BunServices.layer)))),
    300_000
  )

  it.live(
    'keeps the shutdown marker and slice of a test process and Step that still run',
    () =>
      Effect.gen(function* () {
        const ending = yield* Effect.all([
          step,
          testProcess('a killed test process', handle => handle.kill({ killSignal: 'SIGKILL' }))
        ])

        const surviving = yield* Effect.all([
          step,
          testProcess('a running test process', handle => handle.kill({ killSignal: 'SIGKILL' }))
        ])

        const endedUnits = ending.flatMap(each => each.units)
        const survivingUnits = surviving.flatMap(each => each.units)

        expect(yield* Effect.filter([...endedUnits, ...survivingUnits], isLoaded)).toEqual([
          ...endedUnits,
          ...survivingUnits
        ])

        yield* Effect.forEach(ending, ({ end }) => end)

        const left = yield* Effect.filter(endedUnits, isLoaded).pipe(
          Effect.repeat({ schedule: Schedule.spaced('1 second'), times: 60, until: found => found.length === 0 })
        )

        expect(left).toEqual([])
        expect(yield* Effect.filter(survivingUnits, isLoaded)).toEqual(survivingUnits)
      }).pipe(Effect.scoped, Effect.provide(stepProcessesLayer.pipe(Layer.provideMerge(BunServices.layer)))),
    300_000
  )
})
