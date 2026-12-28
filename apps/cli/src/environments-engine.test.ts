import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { cgroupCpuTime } from '@kitman/agent-runtime/check-stall'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { engineProgram } from '@kitman/agent-runtime/environment/engine-files'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { type EnvironmentSize, SizeReports } from '@kitman/agent-runtime/environment/environment-sizes'
import { measuredEngine } from '@kitman/agent-runtime/environment/measured-engine'
import {
  EngineUnderTest,
  engineSuite,
  readCommandOutput
} from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { kvmDevice, makeVmHost } from '@kitman/agent-runtime/kvm-host'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import { deciderAnswer } from './egress-decider.test-support'
import { engineService, systemctl } from './engine-service.test-support'
import { CliError } from './errors'
import { mediatedMachines } from './mediated-machines.test-support'
import { herdrCoreProgram, ownHerdrCore } from './own-herdr-core.test-support'
import {
  EngineFilesUnderTest,
  Machines,
  connect,
  images,
  noParent,
  obstacle,
  realEngine,
  realEngineName,
  required,
  startedMachine,
  unusedBinding
} from './environments.test-support'

const systemdVersion = Effect.map(systemctl('--version'), said => Number(/^systemd (\d+)/u.exec(said)?.[1]))

const terminalObstacle =
  obstacle ??
  (await Effect.runPromise(
    herdrCoreProgram.pipe(
      Effect.as(undefined),
      Effect.catch(({ message }) => Effect.succeed(message))
    )
  ))

/** Fills a buffer of 1 GiB over and over, which keeps one core busy, for 10 seconds. */
const takesOneGibAndOneCore = ['timeout', '10', 'dd', 'if=/dev/zero', 'of=/dev/null', 'bs=1G', 'count=1000000'] as const

/** Starts a process that outlives the command, and prints its number and which boot of the VM it runs in. */
const detach = `sleep 600 </dev/null >/dev/null 2>&1 &
echo $! >/dev/shm/detached
echo kept >/root/kept
cat /dev/shm/detached /proc/sys/kernel/random/boot_id`

/** Prints the same as `detach` while its process runs in the same boot, and fails once it does not. */
const stillDetached = `kill -0 "$(cat /dev/shm/detached)" && grep -q kept /root/kept &&
cat /dev/shm/detached /proc/sys/kernel/random/boot_id`

/** Keeps every processor of a VM with 4 busy, for as long as it runs. */
const staysBusy = `for i in 1 2 3 4; do
  (while :; do :; done) </dev/null >/dev/null 2>&1 &
done`

/** The processor weight a cgroup starts with. */
const defaultWeight = 100

/** Two busy VMs, each with 4 processors, that share 4 of this machine's, and an Engine of their own. */
const busyMachines = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  // Work on every processor would hold up whatever else this machine runs, such as a Runner.
  const { files, unit } = yield* engineService({ cpus: '0-3' })
  const machines = mediatedMachines(files.socket)

  const busy = Effect.gen(function* () {
    const machine = yield* machines.create(images.alpine, { cpus: 4 })
    yield* machines.start(machine, unusedBinding)
    yield* machines.shell(machine, staysBusy)

    return machine
  })

  const pidOf = (machine: string) => Effect.flatMap(machines.inspect(machine), ({ pid }) => Effect.fromNullishOr(pid))

  /** Of the VM's own cgroup, which a resume replaces. */
  const weightFile = Effect.fnUntraced(function* (machine: string) {
    const cgroup = (yield* fs.readFileString(`/proc/${yield* pidOf(machine)}/cgroup`)).trim().replace('0::', '')

    return `/sys/fs/cgroup${cgroup}/cpu.weight`
  })

  const cpuTime = (machine: string) => Effect.flatMap(pidOf(machine), pid => Effect.fromNullishOr(cgroupCpuTime(pid)))

  const heavy = yield* busy
  const light = yield* busy
  const cpuTimes = Effect.all([cpuTime(heavy), cpuTime(light)])

  return {
    heavy,
    light,
    weight: (machine: string) =>
      Effect.flatMap(weightFile(machine), file => fs.readFileString(file)).pipe(Effect.map(Number)),
    setWeight: (machine: string, weight: number) =>
      Effect.flatMap(weightFile(machine), file => fs.writeFileString(file, String(weight))),
    /** The part of the processor time both VMs used in 5 seconds that went to `heavy`, printed as `when`. */
    heavyShare: Effect.fnUntraced(function* (when: string) {
      const [heavyBefore, lightBefore] = yield* cpuTimes
      yield* Effect.sleep('5 seconds')
      const [heavyAfter, lightAfter] = yield* cpuTimes
      const used = { heavy: heavyAfter - heavyBefore, light: lightAfter - lightBefore }
      const share = used.heavy / (used.heavy + used.light)
      const percent = (part: number) => `${(part * 100).toFixed(1)}%`
      yield* Console.log(`Processor shares ${when}: ${percent(share)} and ${percent(1 - share)}`)

      return share
    }),
    restart: systemctl('restart', unit),
    pauseAndResume: (machine: string) =>
      Effect.andThen(machines.pause(machine), machines.resume(machine, unusedBinding))
  }
})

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

engineSuite(realEngineName, realEngine, {
  skip: obstacle !== undefined,
  more: it => {
    it.effect('passes the check of a machine for VMs', () =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const host = makeVmHost(yield* kvmDevice, () => Effect.undefined)

        expect(yield* host.check({ usesVm: true, runnerId: 'runner-check', engine, engineFix: '' })).toBeUndefined()
        expect(yield* engine.list({ runnerId: 'runner-check' })).toEqual([])
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect("says that the machine's kernel ended a VM for memory", () =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const machines = yield* Machines
        const fs = yield* FileSystem.FileSystem
        const { image } = yield* EngineUnderTest

        const { id } = yield* Effect.acquireRelease(
          engine.create({ runnerId: 'runner-1', work: { kind: 'other' }, image, cpus: 1, memory: GiB.make(1) }),
          ({ id }) => Effect.orDie(engine.remove(id))
        )

        yield* engine.start(id)
        const pid = yield* Effect.fromNullishOr((yield* machines.inspect(id)).pid)
        const cgroup = (yield* fs.readFileString(`/proc/${pid}/cgroup`)).trim().replace('0::', '')
        yield* fs.writeFileString(`/sys/fs/cgroup${cgroup}/memory.swap.max`, '0')
        yield* fs.writeFileString(`/sys/fs/cgroup${cgroup}/memory.max`, '1M')

        const loss = yield* Effect.sleep('100 millis').pipe(
          Effect.andThen(engine.lossOf(id)),
          Effect.repeat({ until: loss => loss !== undefined }),
          Effect.timeout('30 seconds')
        )

        expect(loss).toBe('out_of_memory')
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect('measures the memory and processor time a program in an Environment uses', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sizes-' })
        const runnerId = 'runner-measured'
        const reported: EnvironmentSize[] = []

        const engine = Context.get(
          yield* Layer.build(
            measuredEngine({ runnerId, file: `${directory}/sizes.json` }).pipe(
              Layer.provide(Layer.succeed(SizeReports, { report: size => Effect.sync(() => void reported.push(size)) }))
            )
          ),
          Engine
        )

        const { id } = yield* Effect.acquireRelease(
          engine.create({
            runnerId,
            work: { kind: 'program', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined },
            image: images.alpine,
            cpus: 2,
            memory: GiB.make(2)
          }),
          environment => Effect.orDie(engine.remove(environment.id))
        )

        yield* engine.start(id)
        const command = yield* engine.run(id, { command: takesOneGibAndOneCore, name: 'busy' })
        yield* readCommandOutput(command).pipe(Effect.provideService(Engine, engine))
        yield* engine.remove(id)

        yield* Effect.sync(() => reported.length).pipe(
          Effect.repeat({ until: count => count === 2, schedule: Schedule.spaced('100 millis') }),
          Effect.timeout('20 seconds')
        )

        const [program, whole] = reported

        for (const size of [program, whole]) {
          expect(size?.partial).toBe(false)
          expect(size?.peakMemoryMib).toBeGreaterThan(1024 * 0.8)
          expect(size?.peakMemoryMib).toBeLessThan(1024 * 1.2)
          expect(size?.cpuMillis).toBeGreaterThan(10_000 * 0.8)
          expect(size?.cpuMillis).toBeLessThan(10_000 * 1.2)
        }

        expect(program).toMatchObject({ name: 'busy', environment: id })
        expect(whole).toMatchObject({ environment: id, work: { kind: 'program', workUnitId: 'unit-1' } })
        expect(whole).not.toHaveProperty('name')
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect(
      "shares the processor between two busy Environments by the weights 300 and 100 of their VMs' cgroups, set again after a restart of the Engine and a resume",
      () =>
        Effect.gen(function* () {
          const { heavy, light, heavyShare, pauseAndResume, restart, setWeight, weight } = yield* busyMachines
          // On a busy machine two equal VMs can be a few percent apart, and three times the weight gives less than 75%.
          const clearlyMoreThanHalf = 0.55

          expect([yield* weight(heavy), yield* weight(light)]).toEqual([defaultWeight, defaultWeight])
          yield* heavyShare('at equal weights')

          const weigh = Effect.andThen(setWeight(heavy, 300), setWeight(light, 100))
          yield* weigh
          expect(yield* heavyShare('at weights 300 and 100')).toBeGreaterThan(clearlyMoreThanHalf)

          yield* restart
          const kept = yield* weight(heavy)
          yield* Console.log(`Weight 300 is ${kept} after a restart of the Engine`)

          // An older systemd leaves the cgroups of a service it starts again as they are.
          if ((yield* systemdVersion) >= 261) expect(kept).toBe(defaultWeight)

          yield* weigh
          expect(yield* heavyShare('after a restart, weights set again')).toBeGreaterThan(clearlyMoreThanHalf)

          yield* pauseAndResume(heavy)
          expect(yield* weight(heavy)).toBe(defaultWeight)

          yield* weigh
          expect(yield* heavyShare('after a resume, weight set again')).toBeGreaterThan(clearlyMoreThanHalf)
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 180_000 }
    )

    it.effect('keeps its VMs and their detached commands through a restart of its server', () =>
      Effect.gen(function* () {
        const { restart } = yield* EngineUnderTest
        const { machines, machine, pid } = yield* startedMachine
        const detached = yield* machines.shell(machine, detach)
        yield* restart

        expect(yield* machines.shell(machine, stillDetached)).toBe(detached)
        expect(yield* machines.inspect(machine)).toMatchObject({ state: 'running', pid })
      })
    )

    it.effect(
      'boots with each whole GiB of memory from 1 to 8',
      () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { image } = yield* EngineUnderTest

          for (const gib of [1, 2, 3, 4, 5, 6, 7, 8]) {
            const { id } = yield* engine.create({
              runnerId: 'runner-1',
              work: { kind: 'other' },
              image,
              cpus: 1,
              memory: GiB.make(gib)
            })

            const booted = Effect.gen(function* () {
              yield* engine.start(id)

              const command = yield* engine.run(id, {
                command: ['awk', '/^MemTotal:/ { print $2 / 1024 / 1024 }', '/proc/meminfo']
              })

              return Number((yield* readCommandOutput(command)).output)
            })

            const total = yield* Effect.ensuring(booted, Effect.orDie(engine.remove(id)))

            // The kernel keeps some for itself.
            expect(total).toBeGreaterThan(gib * 0.9)
            expect(total).toBeLessThanOrEqual(gib)
          }
        }),
      180_000
    )

    it.effect('resumes a paused VM with its egress binding, files and processes after a restart of its server', () =>
      Effect.gen(function* () {
        const { restart } = yield* EngineUnderTest
        const { machines, machine, binding, flows } = yield* startedMachine
        const detached = yield* machines.shell(machine, detach)
        yield* machines.pause(machine)
        yield* restart
        const resumed = yield* machines.resume(machine, binding('b'))

        expect(yield* machines.shell(machine, stillDetached)).toBe(detached)
        expect(yield* machines.shell(machine, connect)).toBe(`${deciderAnswer}\n`)
        expect(flows).toEqual([
          {
            protocol: 'SMOLMEG2',
            token: 'b'.repeat(64),
            machine: resumed.mediationMachineId,
            parent: noParent,
            destination: '192.0.2.1:443'
          }
        ])
      })
    )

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

    // A machine busy with every other test can take longer, so only `test:environments` measures it.
    if (required)
      it.effect('answers from a VM started from saved state in under 5 s', () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { machines, machine: source, binding } = yield* startedMachine
          const detached = yield* machines.shell(source, detach)
          const saved = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-saved-' })}/state.checkpoint`
          yield* fs.writeFile(saved, yield* machines.checkpoint(source))

          const [took, answer] = yield* Effect.timed(
            Effect.gen(function* () {
              const machine = yield* machines.restore(saved)
              yield* machines.start(machine, binding('b'))

              return yield* machines.shell(machine, stillDetached)
            })
          )

          expect(answer).toBe(detached)
          expect(Duration.toMillis(took)).toBeLessThan(5000)
        }).pipe(Effect.provide(BunServices.layer))
      )
  }
})
