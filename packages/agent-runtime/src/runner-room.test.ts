import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as TestClock from 'effect/testing/TestClock'

import { readHostPressureSample } from './host-pressure'
import { makeOthersMeter, type OthersUse, type RunnerMachineSize, runnerRoom } from './runner-room'
import { runnerSliceName, runnerSystemSliceCgroup } from './runner-slice'

const gib = 1024 ** 3

const auto = { memoryGib: 'auto', cpuCores: 'auto' } as const

const machine = (memoryGib: number, cores: number): RunnerMachineSize => ({
  cores,
  memoryBytes: memoryGib * gib,
  machineCores: cores,
  machineMemoryBytes: memoryGib * gib
})

const others = (memoryGib: number, cores: number): OthersUse => ({ memoryBytes: memoryGib * gib, cores })

const slice = `user.slice/user-1000.slice/user@1000.service/${runnerSliceName('runner-1')}`

const containersSlice = runnerSystemSliceCgroup('runner-1')

/** A 64 GiB machine with 24 cores, 1 GiB of it the system's, whose cgroups use what a test gives them. */
const fakeMachine = () => {
  const cores = 24
  const memory = new Map([[slice, 0]])
  const usec = new Map([[slice, 0]])
  let othersMemoryGib = 1
  let ticks = 0
  let busyTicks = 0

  const read = (file: string) => {
    const usedGib = othersMemoryGib + [...memory.values()].reduce((sum, used) => sum + used, 0)

    if (file === '/proc/self/cgroup') return `0::/${slice}/kitman-runner-runner-1.service\n`

    if (file === '/proc/meminfo')
      return `MemTotal: ${64 * 1024 ** 2} kB\nMemAvailable: ${(64 - usedGib) * 1024 ** 2} kB\n`

    if (file === '/proc/stat') return `cpu  ${busyTicks} 0 0 ${ticks - busyTicks} 0 0 0 0 0 0\n`

    for (const [cgroup, used] of memory) {
      // Page cache the kernel can take back, which MemAvailable counts as available.
      if (file === `/sys/fs/cgroup/${cgroup}/memory.current`) return `${(used + 3) * gib}\n`

      if (file === `/sys/fs/cgroup/${cgroup}/memory.stat`)
        return `anon ${used * gib}\nactive_file ${gib}\ninactive_file ${2 * gib}\nslab_reclaimable 0\n`

      if (file === `/sys/fs/cgroup/${cgroup}/cpu.stat`) return `usage_usec ${usec.get(cgroup) ?? 0}\n`
    }

    return undefined
  }

  return {
    size: () => machine(64, cores),
    readSample: () => readHostPressureSample({ platform: 'linux', read, runnerId: 'runner-1' }),
    othersTake: (memoryGib: number) => (othersMemoryGib += memoryGib),
    cgroupTakes: (cgroup: string, memoryGib: number) => memory.set(cgroup, (memory.get(cgroup) ?? 0) + memoryGib),
    recreateSlice: () => usec.set(slice, 0),
    /** Ten seconds, the time between heartbeats, in which others and the Runner's slice keep so many cores busy. */
    tenSeconds: (busy: { readonly others?: number; readonly runner?: number }) => {
      ticks += cores * 1000
      busyTicks += ((busy.others ?? 0) + (busy.runner ?? 0)) * 1000
      usec.set(slice, (usec.get(slice) ?? 0) + (busy.runner ?? 0) * 10_000_000)

      return TestClock.adjust('10 seconds')
    }
  }
}

const heartbeats = (host: ReturnType<typeof fakeMachine>) =>
  Effect.map(
    makeOthersMeter({ readSample: host.readSample, machineCores: () => host.size().machineCores }),
    ({ measure }) => Effect.map(measure, used => runnerRoom(auto, host.size(), used))
  )

describe('runnerRoom', () => {
  it('leaves 2 GiB or a tenth of the memory, whichever is more, and what others use', () => {
    expect(runnerRoom(auto, machine(64, 24), others(10, 6))).toEqual({
      memoryGib: 47.6,
      cpuCores: 18,
      othersUse: { memoryGib: 10, cpuCores: 6 }
    })
    expect(runnerRoom(auto, machine(16, 8), others(4, 0.5))).toMatchObject({ memoryGib: 10, cpuCores: 7.5 })
  })

  it('leaves the Runner nothing, never less, when others need it all', () => {
    expect(runnerRoom(auto, machine(16, 8), others(15, 8))).toMatchObject({ memoryGib: 0, cpuCores: 0 })
    expect(runnerRoom(auto, machine(1, 1), others(0, 0))).toMatchObject({ memoryGib: 0, cpuCores: 1 })
  })

  it('applies a number as it is, whatever others use, and each setting by itself', () => {
    expect(runnerRoom({ memoryGib: 12.345, cpuCores: 'auto' }, machine(64, 24), others(60, 20))).toMatchObject({
      memoryGib: 12.345,
      cpuCores: 4
    })
    expect(runnerRoom({ memoryGib: 'auto', cpuCores: 3 }, machine(64, 24), others(10, 23))).toMatchObject({
      memoryGib: 47.6,
      cpuCores: 3
    })
  })

  it('lowers a number above what the machine or its container has to what it has', () => {
    expect(runnerRoom({ memoryGib: 100, cpuCores: 32 }, machine(64, 24), others(0, 0))).toMatchObject({
      memoryGib: 64,
      cpuCores: 24
    })
    expect(
      runnerRoom(
        { memoryGib: 32, cpuCores: 8 },
        { ...machine(64, 24), memoryBytes: 16 * gib, cores: 2.5 },
        others(0, 0)
      )
    ).toMatchObject({ memoryGib: 16, cpuCores: 2.5 })
  })

  it('takes nothing off a limited Runner for others that the limit already leaves room for', () => {
    const limited = { ...machine(64, 24), memoryBytes: 16 * gib, cores: 4 }

    expect(runnerRoom(auto, limited, others(40, 20))).toMatchObject({ memoryGib: 14, cpuCores: 4 })
    expect(runnerRoom(auto, limited, others(50, 21))).toMatchObject({ memoryGib: 12, cpuCores: 3 })
  })

  it('says nothing of others it cannot tell from itself, and keeps only the memory left free', () => {
    expect(runnerRoom(auto, machine(64, 24), { memoryBytes: undefined, cores: undefined })).toEqual({
      memoryGib: 57.6,
      cpuCores: 24,
      othersUse: {}
    })
  })
})

describe('auto at each heartbeat', () => {
  it.effect('falls by the 10 GiB another process takes in the next heartbeat, and rises again after', () =>
    Effect.gen(function* () {
      const host = fakeMachine()
      const heartbeat = yield* heartbeats(host)

      expect(yield* heartbeat).toMatchObject({ memoryGib: 56.6, othersUse: { memoryGib: 1 } })
      host.othersTake(10)
      expect(yield* heartbeat).toMatchObject({ memoryGib: 46.6, othersUse: { memoryGib: 11 } })
      host.othersTake(-10)
      expect(yield* heartbeat).toMatchObject({ memoryGib: 56.6, othersUse: { memoryGib: 1 } })
    })
  )

  it.effect("counts the Runner's own Environments, and its containers under a root Docker, not as others", () =>
    Effect.gen(function* () {
      const host = fakeMachine()
      const heartbeat = yield* heartbeats(host)

      // The Engine's unit is in the Runner's slice, whose accounting covers every Environment below it.
      host.cgroupTakes(slice, 30)
      host.cgroupTakes(containersSlice, 5)
      yield* host.tenSeconds({ runner: 20 })

      expect(yield* heartbeat).toEqual({ memoryGib: 56.6, cpuCores: 24, othersUse: { memoryGib: 1, cpuCores: 0 } })
    })
  )

  it.effect('averages the processor others use over the last minute', () =>
    Effect.gen(function* () {
      const host = fakeMachine()
      const heartbeat = yield* heartbeats(host)

      for (let beat = 0; beat < 12; beat += 1) {
        yield* host.tenSeconds({ runner: 6 })
        yield* heartbeat
      }

      const seen: (number | undefined)[] = []

      for (let beat = 0; beat < 7; beat += 1) {
        yield* host.tenSeconds({ others: 12, runner: 6 })
        seen.push((yield* heartbeat).cpuCores)
      }

      expect(seen).toEqual([22, 20, 18, 16, 14, 12, 12])
    })
  )

  it.effect("keeps the last share while the Runner's slice is recreated, and measures again after", () =>
    Effect.gen(function* () {
      const host = fakeMachine()
      const heartbeat = yield* heartbeats(host)

      yield* host.tenSeconds({ others: 6, runner: 6 })
      expect(yield* heartbeat).toMatchObject({ cpuCores: 18 })

      host.recreateSlice()
      expect(yield* heartbeat).toMatchObject({ cpuCores: 18 })

      yield* host.tenSeconds({ others: 12 })
      expect(yield* heartbeat).toMatchObject({ cpuCores: 12 })
    })
  )

  it.effect('cannot tell what others use on a machine without the Runner slice', () =>
    Effect.gen(function* () {
      const { measure } = yield* makeOthersMeter({
        readSample: () => ({
          memory: { totalBytes: 64 * gib, availableBytes: 10 * gib, swapTotalBytes: 0, swapFreeBytes: 0 }
        }),
        machineCores: () => 24
      })

      expect(yield* measure).toEqual({ memoryBytes: undefined, cores: undefined })
    })
  )
})
