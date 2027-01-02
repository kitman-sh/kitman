import { describe, expect, it } from '@effect/vitest'
import { HostPressureMeasurement } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import {
  cgroupMemoryInUse,
  evaluateHostPressure,
  holdsClaim,
  externalCpuShare,
  parseCgroupCpuUsage,
  parseCpuPsi,
  parseProcStat,
  hostPressureProblems,
  hostThrottle,
  makeHostPressureMonitor,
  throttleEased,
  parseMeminfo,
  parseMemoryPsi,
  readHostPressureSample,
  type HostPressureSample
} from './host-pressure'
import { runnerSliceName } from './runner-slice'

const gib = 1024 ** 3

const sample = (overrides: Partial<HostPressureSample> = {}): HostPressureSample => ({
  memory: {
    totalBytes: 32 * gib,
    availableBytes: 16 * gib,
    swapTotalBytes: 8 * gib,
    swapFreeBytes: 8 * gib
  },
  ...overrides
})

describe('host-pressure', () => {
  it('memory pressure holds every claim but one for deploys, which an update or a low disk still holds', () => {
    const free = { claiming: true, diskLow: false, memorySaturated: false }
    const deploys = { deployOnly: true }
    const underPressure = { ...free, memorySaturated: true }

    expect([holdsClaim(free), holdsClaim(free, deploys)]).toEqual([false, false])
    expect([holdsClaim(underPressure), holdsClaim(underPressure, deploys)]).toEqual([true, false])
    expect(holdsClaim({ ...underPressure, diskLow: true }, deploys)).toBe(true)
    expect(holdsClaim({ ...underPressure, claiming: false }, deploys)).toBe(true)
  })

  it('parses Linux /proc/pressure/memory and /proc/meminfo', () => {
    const psi = parseMemoryPsi(
      'some avg10=12.50 avg60=6.25 avg300=1.00 total=123456\nfull avg10=4.00 avg60=1.50 avg300=0.25 total=7890\n'
    )

    expect(psi).toEqual({
      some: { avg10: 12.5, avg60: 6.25, avg300: 1 },
      full: { avg10: 4, avg60: 1.5, avg300: 0.25 }
    })
    expect(parseMemoryPsi(undefined)).toBeUndefined()

    const mem = parseMeminfo(
      [
        'MemTotal:       33554432 kB',
        'MemFree:         2097152 kB',
        'MemAvailable:   16777216 kB',
        'SwapTotal:       8388608 kB',
        'SwapFree:        4194304 kB'
      ].join('\n')
    )

    expect(mem).toEqual({
      totalBytes: 32 * gib,
      availableBytes: 16 * gib,
      swapTotalBytes: 8 * gib,
      swapFreeBytes: 4 * gib
    })
  })

  it('triggers memory_pressure on high PSI or low RAM/swap and uses hysteresis before resuming', () => {
    // Healthy baseline
    const normal = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 2, avg60: 1, avg300: 0.5 }, full: { avg10: 0, avg60: 0, avg300: 0 } }
      })
    )

    expect(normal.paused).toBe(false)
    expect(normal.reasons).toEqual([])
    expect(hostPressureProblems(normal)).toEqual([])

    // Enter soft memory throttle via moderate PSI (full avg10 >= 10, < 15)
    const entered = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 30, avg60: 12, avg300: 5 }, full: { avg10: 12, avg60: 4, avg300: 1 } }
      }),
      normal
    )

    expect(entered.paused).toBe(true)
    expect(entered.memorySaturated).toBe(false)
    expect(entered.memoryThrottled).toBe(true)
    expect(hostThrottle(entered, 4)).toEqual({ holdsWork: false, computeConcurrency: 1 })
    expect(entered.reasons).toEqual(['memory_pressure'])
    expect(entered.summary).toContain('memory_pressure')
    expect(hostPressureProblems(entered, 4).map(p => p.code)).toEqual(['memory_pressure'])

    // In hysteresis band (PSI dropped below enter threshold, still above exit threshold): stays throttled!
    const band = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 15, avg60: 8, avg300: 3 }, full: { avg10: 5, avg60: 2, avg300: 1 } }
      }),
      entered
    )

    expect(band.paused).toBe(true)
    expect(band.memorySaturated).toBe(false)
    expect(band.memoryThrottled).toBe(true)

    // Fully subsided below exit thresholds: resumes automatically.
    const recovered = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 4, avg60: 2, avg300: 1 }, full: { avg10: 1, avg60: 0.5, avg300: 0.2 } }
      }),
      band
    )

    expect(recovered.paused).toBe(false)
    expect(recovered.memorySaturated).toBe(false)
    expect(recovered.memoryThrottled).toBe(false)
    expect(hostPressureProblems(recovered)).toEqual([])
  })

  it('distinguishes soft throttle from hard saturation and fast-exits when RAM recovers and PSI avg10 clears', () => {
    const normal = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 0, avg60: 0, avg300: 0 }, full: { avg10: 0, avg60: 0, avg300: 0 } }
      })
    )

    // Soft throttle: PSI full avg10 in [10, 15) with plenty of RAM free.
    const soft = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 28, avg60: 14, avg300: 6 }, full: { avg10: 11, avg60: 6, avg300: 2 } }
      }),
      normal
    )

    expect(soft.memorySaturated).toBe(false)
    expect(soft.memoryThrottled).toBe(true)
    expect(hostThrottle(soft, 3)).toEqual({ holdsWork: false, computeConcurrency: 1 })
    expect(hostThrottle(soft, 0)).toEqual({ holdsWork: false, computeConcurrency: 0 })

    // Escalates to hard saturation when PSI full avg10 >= 15.
    const hard = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 40, avg60: 20, avg300: 8 }, full: { avg10: 15, avg60: 9, avg300: 4 } }
      }),
      soft
    )

    expect(hard.memorySaturated).toBe(true)
    expect(hard.memoryThrottled).toBe(false)
    expect(hostThrottle(hard, 3)).toEqual({ holdsWork: true, computeConcurrency: 0 })

    // Fast-exit: availRatio >= 0.25 && psi.full.avg10 <= 1 clears even while avg60/some.avg10 are still elevated.
    const fastExited = evaluateHostPressure(
      sample({
        memory: {
          totalBytes: 32 * gib,
          availableBytes: 8 * gib,
          swapTotalBytes: 8 * gib,
          swapFreeBytes: 2 * gib
        },
        memoryPsi: { some: { avg10: 15, avg60: 12, avg300: 8 }, full: { avg10: 1, avg60: 7, avg300: 4 } }
      }),
      hard
    )

    expect(fastExited.memorySaturated).toBe(false)
    expect(fastExited.memoryThrottled).toBe(false)
    expect(fastExited.paused).toBe(false)
    expect(hostThrottle(fastExited, 3)).toEqual({ holdsWork: false, computeConcurrency: 3 })

    // Does NOT fast-exit when availRatio < 0.25 even if psi.full.avg10 <= 1.
    const lowRam = evaluateHostPressure(
      sample({
        memory: {
          totalBytes: 32 * gib,
          availableBytes: 6 * gib,
          swapTotalBytes: 8 * gib,
          swapFreeBytes: 8 * gib
        },
        memoryPsi: { some: { avg10: 15, avg60: 12, avg300: 8 }, full: { avg10: 1, avg60: 7, avg300: 4 } }
      }),
      hard
    )

    expect(lowRam.memorySaturated).toBe(true)
  })

  it('triggers memory_pressure from RAM + swap fallback when PSI is unavailable', () => {
    // 12% RAM free + 60% swap used -> enters
    const swapPressure = evaluateHostPressure(
      sample({
        memory: {
          totalBytes: 100 * gib,
          availableBytes: 12 * gib,
          swapTotalBytes: 10 * gib,
          swapFreeBytes: 4 * gib
        }
      })
    )

    expect(swapPressure.memorySaturated).toBe(true)

    // 14% RAM free -> still in hysteresis band (< 18%)
    const stillHigh = evaluateHostPressure(
      sample({
        memory: {
          totalBytes: 100 * gib,
          availableBytes: 14 * gib,
          swapTotalBytes: 10 * gib,
          swapFreeBytes: 8 * gib
        }
      }),
      swapPressure
    )

    expect(stillHigh.memorySaturated).toBe(true)

    // 22% RAM free + 20% swap used -> recovers
    const ok = evaluateHostPressure(
      sample({
        memory: {
          totalBytes: 100 * gib,
          availableBytes: 22 * gib,
          swapTotalBytes: 10 * gib,
          swapFreeBytes: 8 * gib
        }
      }),
      stillHigh
    )

    expect(ok.memorySaturated).toBe(false)
  })

  it('reads CPU time from /proc/stat, the Runner slice from cpu.stat, and CPU PSI', () => {
    expect(parseProcStat('cpu  100 5 50 800 40 3 2 0 7 0\ncpu0 1 2 3 4 5 6 7 8 9 10\n')).toEqual({
      busyTicks: 160,
      totalTicks: 1000
    })
    expect(parseProcStat(undefined)).toBeUndefined()
    expect(parseCgroupCpuUsage('usage_usec 123456\nuser_usec 100000\nsystem_usec 23456\n')).toBe(123456)
    expect(parseCgroupCpuUsage(undefined)).toBeUndefined()
    expect(
      parseCpuPsi('some avg10=31.00 avg60=12.50 avg300=4.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')
    ).toEqual({ avg10: 31, avg60: 12.5, avg300: 4 })
  })

  it('counts as external only the CPU time outside the Runner slice, over the interval between samples', () => {
    const before = { busyTicks: 1000, totalTicks: 4000, runnerUsec: 5_000_000 }

    // 2400 of 2400 ticks busy, 1200 of them the slice's (12 s of CPU time).
    expect(externalCpuShare(before, { busyTicks: 3400, totalTicks: 6400, runnerUsec: 17_000_000 })).toBe(0.5)
    expect(externalCpuShare(before, { busyTicks: 3400, totalTicks: 6400, runnerUsec: 29_000_000 })).toBe(0)
    expect(externalCpuShare(undefined, before)).toBeUndefined()
    // A recreated slice starts its counter again: no reading rather than a negative one.
    expect(externalCpuShare(before, { busyTicks: 3400, totalTicks: 6400, runnerUsec: 0 })).toBeUndefined()
  })

  it("counts the CPU time of the Runner's containers under a root Docker daemon as its own", () => {
    const before = { busyTicks: 1000, totalTicks: 4000, runnerUsec: 5_000_000, containersUsec: 1_000_000 }
    const after = { busyTicks: 3400, totalTicks: 6400, runnerUsec: 5_000_000 }

    // 2400 of 2400 ticks busy, 1800 of them the containers' (18 s of CPU time).
    expect(externalCpuShare(before, { ...after, containersUsec: 19_000_000 })).toBe(0.25)
    // Its first container started since the last sample.
    expect(externalCpuShare({ ...before, containersUsec: undefined }, { ...after, containersUsec: 18_000_000 })).toBe(
      0.25
    )
    // Their slice went, or started its counter again: no reading rather than one that blames other processes.
    expect(externalCpuShare(before, after)).toBeUndefined()
    expect(externalCpuShare(before, { ...after, containersUsec: 0 })).toBeUndefined()
  })

  it('throttles compute work to one while other processes contend for the CPU, lifts when they ease, and never holds io work', () => {
    const cpu = (busyTicks: number, totalTicks: number, runnerUsec: number) => ({ busyTicks, totalTicks, runnerUsec })
    const contended = { avg10: 35, avg60: 20, avg300: 5 }
    const quiet = { avg10: 2, avg60: 4, avg300: 5 }
    const idle = evaluateHostPressure(sample({ cpu: cpu(0, 0, 0), cpuPsi: quiet }))

    // Other processes use 60% of the host CPU and tasks wait for it.
    const entered = evaluateHostPressure(sample({ cpu: cpu(900, 1000, 3_000_000), cpuPsi: contended }), idle)

    expect(entered.cpuSaturated).toBe(true)
    expect(entered.reasons).toEqual(['host_overloaded'])
    expect(hostThrottle(entered, 2)).toEqual({
      holdsWork: false,
      computeConcurrency: 1
    })
    expect(hostPressureProblems(entered, 2)).toEqual([
      {
        code: 'host_overloaded',
        message:
          'Processes outside the Runner contend for the host CPU (other processes use 60% of the host CPU, CPU PSI some=35.0%); the Runner runs compute work 1 at a time instead of 2 until they ease, and still starts io work, such as agent Steps.',
        fix: 'Stop or lower the competing workloads on the host, or wait for them to finish.',
        reading: 'other processes use 60% of the host CPU, CPU PSI some=35.0%',
        measurement: { cpu: { otherProcessesPercent: 60 }, memory: { availablePercent: 50 } }
      }
    ])

    // 40% outside the slice: between exit and enter, so it stays.
    const band = evaluateHostPressure(sample({ cpu: cpu(1800, 2000, 8_000_000), cpuPsi: contended }), entered)

    expect(band.cpuSaturated).toBe(true)

    const eased = evaluateHostPressure(sample({ cpu: cpu(2500, 3000, 15_000_000), cpuPsi: contended }), band)

    expect(eased.cpuSaturated).toBe(false)
    expect(hostThrottle(eased, 2)).toEqual({
      holdsWork: false,
      computeConcurrency: 2
    })

    // Busy other processes that make nothing wait hold nothing back.
    expect(evaluateHostPressure(sample({ cpu: cpu(3500, 4000, 16_000_000), cpuPsi: quiet }), eased).cpuSaturated).toBe(
      false
    )
  })

  it('keeps a held CPU pressure on its last measured share when a sample measures none, and always names a reading', () => {
    const cpu = (busyTicks: number, totalTicks: number, runnerUsec: number) => ({ busyTicks, totalTicks, runnerUsec })
    const idle = evaluateHostPressure(sample({ cpu: cpu(0, 0, 0) }))

    // A kernel without CPU PSI: the share alone enters.
    const entered = evaluateHostPressure(sample({ cpu: cpu(900, 1000, 3_000_000) }), idle)

    expect(entered.cpuSaturated).toBe(true)

    // The Runner slice was recreated, so its usage went back and this interval measures no share.
    const reset = evaluateHostPressure(sample({ cpu: cpu(1800, 2000, 0) }), entered)

    expect(reset.cpuSaturated).toBe(true)
    expect(hostPressureProblems(reset, 2).map(problem => problem.reading)).toEqual([
      'other processes use 60% of the host CPU'
    ])

    // With nothing measured, carried or corroborated, it lets go rather than hold on no reading.
    const unmeasured = evaluateHostPressure(sample({ cpu: cpu(1800, 2000, 0) }), {
      ...reset,
      externalCpuShare: undefined
    })

    expect(unmeasured.cpuSaturated).toBe(false)

    // CPU PSI that has cleared lets go of it even while the share is unmeasured.
    const cleared = evaluateHostPressure(
      sample({ cpu: cpu(1800, 2000, 0), cpuPsi: { avg10: 1, avg60: 2, avg300: 5 } }),
      entered
    )

    expect(cleared.cpuSaturated).toBe(false)
  })

  it("reads a cgroup's memory without the cache the kernel can take back", () => {
    const stat = 'anon 700\nfile 250\nactive_file 150\ninactive_file 100\nslab_reclaimable 50\nslab_unreclaimable 9\n'

    expect(cgroupMemoryInUse('1000\n', stat)).toBe(700)
    expect(cgroupMemoryInUse('200\n', stat)).toBe(0)
    expect(cgroupMemoryInUse(undefined, stat)).toBeUndefined()
    expect(cgroupMemoryInUse('1000\n', undefined)).toBeUndefined()
  })

  it('without the Runner slice it has no CPU gate, however busy the host and its CPU PSI', () => {
    const files = new Map([
      ['/proc/stat', 'cpu  1000 0 0 0 0 0 0 0 0 0\n'],
      ['/proc/pressure/cpu', 'some avg10=90.00 avg60=90.00 avg300=90.00 total=0\n'],
      ['/proc/self/cgroup', '0::/user.slice/user-1000.slice/session-2.scope\n']
    ])

    const read = (path: string) => files.get(path)
    const first = readHostPressureSample({ platform: 'linux', read })

    expect(first.cpu).toBeUndefined()
    expect(first.cpuPsi?.avg10).toBe(90)
    expect(evaluateHostPressure(first, evaluateHostPressure(first)).cpuSaturated).toBe(false)
    expect(readHostPressureSample({ platform: 'darwin', read }).cpuPsi).toBeUndefined()
  })

  it("finds the Runner slice outside it from the user manager it runs under, and its containers' in the system slice", () => {
    const slice = runnerSliceName('runner-1')

    const read = (path: string) =>
      path === '/proc/self/cgroup'
        ? '0::/user.slice/user-1000.slice/user@1000.service/app.slice/kitman-runner.service\n'
        : path === `/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/${slice}/cpu.stat`
          ? 'usage_usec 42\n'
          : path === '/sys/fs/cgroup/system.slice/system-kitman\\x2drunner\\x2drunner\\x2d1.slice/cpu.stat'
            ? 'usage_usec 7\n'
            : path === '/proc/stat'
              ? 'cpu  10 0 0 90 0 0 0 0 0 0\n'
              : undefined

    expect(readHostPressureSample({ platform: 'linux', read, runnerId: 'runner-1' }).cpu).toEqual({
      busyTicks: 10,
      totalTicks: 100,
      runnerUsec: 42,
      containersUsec: 7
    })
    expect(readHostPressureSample({ platform: 'linux', read }).cpu).toBeUndefined()
  })

  it('under memory and CPU pressure together holds every check and new claim, and says so without contradiction', () => {
    const memory = { totalBytes: 100 * gib, availableBytes: 3 * gib, swapTotalBytes: 0, swapFreeBytes: 0 }
    const before = evaluateHostPressure(sample({ cpu: { busyTicks: 0, totalTicks: 0, runnerUsec: 0 } }))

    const both = evaluateHostPressure(
      sample({
        memory,
        cpu: { busyTicks: 1000, totalTicks: 1000, runnerUsec: 0 },
        cpuPsi: { avg10: 50, avg60: 30, avg300: 9 }
      }),
      before
    )

    expect(both.memorySaturated && both.cpuSaturated).toBe(true)
    expect(hostThrottle(both, 2)).toEqual({
      holdsWork: true,
      computeConcurrency: 0
    })
    expect(hostPressureProblems(both, 2).map(problem => [problem.message, problem.reading])).toEqual([
      [
        expect.stringContaining('claims only deploys to targets that name it and starts no queued verification'),
        '3% RAM free'
      ],
      [
        'Processes outside the Runner contend for the host CPU (other processes use 100% of the host CPU, CPU PSI some=50.0%); the Runner still starts io work, such as agent Steps, once memory recovers.',
        'other processes use 100% of the host CPU, CPU PSI some=50.0%'
      ]
    ])
  })

  it('reports CPU, memory and PSI readings as the structured measurement that opened each pressure', () => {
    const psi = (avg10: number) => ({ avg10, avg60: avg10, avg300: avg10 })

    const before = evaluateHostPressure(sample({ cpu: { busyTicks: 0, totalTicks: 0, runnerUsec: 0 } }))

    const opened = evaluateHostPressure(
      sample({
        memory: { totalBytes: 32 * gib, availableBytes: 2 * gib, swapTotalBytes: 0, swapFreeBytes: 0 },
        memoryPsi: { some: psi(27.46), full: psi(3) },
        cpuPsi: psi(31.02),
        cpu: { busyTicks: 700, totalTicks: 900, runnerUsec: 1_000_000 }
      }),
      before
    )

    const measurement = {
      cpu: { otherProcessesPercent: 66.67 },
      memory: { availablePercent: 6.25 },
      psi: { cpuSomeAvg10: 31.02, memorySomeAvg10: 27.46 }
    }

    expect(hostPressureProblems(opened).map(problem => [problem.code, problem.measurement])).toEqual([
      ['memory_pressure', measurement],
      ['host_overloaded', measurement]
    ])
    expect(Schema.is(HostPressureMeasurement)(measurement)).toBe(true)

    // Later samples change the reading a person sees, not what opened the Problem.
    const held = evaluateHostPressure(
      sample({
        memory: { totalBytes: 32 * gib, availableBytes: 4 * gib, swapTotalBytes: 0, swapFreeBytes: 0 },
        memoryPsi: { some: psi(12), full: psi(1) },
        cpuPsi: psi(22),
        cpu: { busyTicks: 1200, totalTicks: 1900, runnerUsec: 2_000_000 }
      }),
      opened
    )

    expect(hostPressureProblems(held).map(problem => [problem.reading, problem.measurement])).toEqual([
      ['13% RAM free, PSI some=12.0% full=1.0%', measurement],
      ['other processes use 40% of the host CPU, CPU PSI some=22.0%', measurement]
    ])
  })

  it('leaves out of the measurement what the host does not measure, and keeps every number in range', () => {
    const opened = evaluateHostPressure(
      sample({
        memory: { totalBytes: 32 * gib, availableBytes: 0, swapTotalBytes: 0, swapFreeBytes: 0 }
      })
    )

    expect(hostPressureProblems(opened).map(problem => problem.measurement)).toEqual([
      { memory: { availablePercent: 0 } }
    ])

    const above = { avg10: 100.4, avg60: 100, avg300: 100 }

    const clamped = evaluateHostPressure(sample({ memoryPsi: { some: above, full: above }, cpuPsi: above }))

    expect(hostPressureProblems(clamped).map(problem => problem.measurement?.psi)).toEqual([
      { cpuSomeAvg10: 100, memorySomeAvg10: 100 }
    ])
  })

  it('eases the throttle when memory recovers while the CPU stays contended, and when the CPU recovers', () => {
    const memoryAndCpu = { holdsWork: true, computeConcurrency: 0 }
    const cpuOnly = { holdsWork: false, computeConcurrency: 1 }
    const healthy = { holdsWork: false, computeConcurrency: 2 }

    expect(throttleEased(memoryAndCpu, cpuOnly)).toBe(true)
    expect(throttleEased(cpuOnly, healthy)).toBe(true)
    expect(throttleEased(cpuOnly, cpuOnly)).toBe(false)
    expect(throttleEased(healthy, cpuOnly)).toBe(false)
  })

  it.effect('reports resumed=true exactly when monitor transitions from paused to normal', () =>
    Effect.gen(function* () {
      const memory = (availableGib: number) => ({
        totalBytes: 32 * gib,
        availableBytes: availableGib * gib,
        swapTotalBytes: 0,
        swapFreeBytes: 0
      })

      const readings: HostPressureSample[] = [
        sample({ memory: memory(16) }),
        sample({ memory: memory(2) }),
        sample({ memory: memory(5) }),
        sample({ memory: memory(10) })
      ]

      let cursor = 0
      const fallback = readings[readings.length - 1] ?? sample()
      const monitor = makeHostPressureMonitor({ readSample: () => readings[cursor++] ?? fallback })

      expect(monitor.paused()).toBe(false)

      const t1 = yield* monitor.refresh

      expect(t1.current.paused).toBe(true)
      expect(t1.resumed).toBe(false)

      const t2 = yield* monitor.refresh

      expect(t2.current.paused).toBe(true)
      expect(t2.resumed).toBe(false)

      const t3 = yield* monitor.refresh

      expect(t3.current.paused).toBe(false)
      expect(t3.resumed).toBe(true)
    })
  )
  it.effect('holds no agent Step and throttles no check while only the Runner slice keeps every core busy', () =>
    Effect.gen(function* () {
      const cores = 24
      const slice = runnerSliceName('runner-1')
      const ticksPerSecond = 100
      let seconds = 0
      // Every core busy for the whole interval, and all of that busy time is the Runner slice's own checks.
      const busyTicks = () => cores * ticksPerSecond * seconds

      const files = new Map([
        ['/proc/stat', () => `cpu  ${busyTicks()} 0 0 0 0 0 0 0 0 0\n`],
        [
          '/proc/pressure/cpu',
          () => 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'
        ],
        [
          '/proc/pressure/memory',
          () => 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'
        ],
        [
          '/proc/meminfo',
          () =>
            'MemTotal:       33554432 kB\nMemAvailable:   16777216 kB\nSwapTotal:       0 kB\nSwapFree:        0 kB\n'
        ],
        [
          '/proc/self/cgroup',
          () => `0::/user.slice/user-1000.slice/user@1000.service/${slice}/kitman-runner-runner-1.service\n`
        ]
      ])

      const read = (path: string) =>
        path.endsWith('/cpu.stat') && path.includes(slice)
          ? `usage_usec ${cores * 1_000_000 * seconds}\nuser_usec 0\nsystem_usec 0\n`
          : files.get(path)?.()

      const monitor = makeHostPressureMonitor({
        readSample: () => readHostPressureSample({ platform: 'linux', read })
      })

      for (let tick = 0; tick < 12; tick++) {
        seconds += 5
        yield* monitor.refresh
      }

      expect(hostThrottle(monitor.current(), 2)).toEqual({
        holdsWork: false,
        computeConcurrency: 2
      })
    })
  )
})
