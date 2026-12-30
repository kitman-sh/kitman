import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { cgroupCpuTime } from '@kitman/agent-runtime/check-stall'
import * as Console from 'effect/Console'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { engineService, systemctl } from './engine-service.test-support'
import { mediatedMachines } from './mediated-machines.test-support'
import { images, realEngineTests, unusedBinding } from './environments.test-support'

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
    /** Lets the VM run nothing for a while, as other work on a busy machine can. */
    holdUp: Effect.fnUntraced(function* (machine: string, duration: Duration.Input) {
      const freeze = (yield* weightFile(machine)).replace(/cpu\.weight$/u, 'cgroup.freeze')

      yield* Effect.acquireUseRelease(
        fs.writeFileString(freeze, '1'),
        () => Effect.sleep(duration),
        () => Effect.orDie(fs.writeFileString(freeze, '0'))
      )
    }),
    restart: systemctl('restart', unit),
    pauseAndResume: (machine: string) =>
      Effect.andThen(machines.pause(machine), machines.resume(machine, unusedBinding))
  }
})

realEngineTests(it => {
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

        expect(kept).toBe(defaultWeight)

        yield* weigh
        expect(yield* heavyShare('after a restart, weights set again')).toBeGreaterThan(clearlyMoreThanHalf)

        yield* pauseAndResume(heavy)
        expect(yield* weight(heavy)).toBe(defaultWeight)

        yield* weigh
        expect(yield* heavyShare('after a resume, weight set again')).toBeGreaterThan(clearlyMoreThanHalf)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 180_000 }
  )

  it.effect(
    'sees the weights 300 and 100 at work when a busy machine holds up the heavier VM for a moment',
    () =>
      Effect.gen(function* () {
        const { heavy, light, heavyShare, holdUp, setWeight } = yield* busyMachines

        yield* setWeight(heavy, 300)
        yield* setWeight(light, 100)

        yield* Effect.forkScoped(Effect.delay(holdUp(heavy, '1500 millis'), '1 second'))
        expect(yield* heavyShare('while the heavier VM is held up')).toBeGreaterThan(0.55)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 180_000 }
  )
})
