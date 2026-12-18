import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'

import {
  evaluateHostPressure,
  hostPressureProblems,
  hostThrottle,
  makeHostPressureMonitor,
  throttleEased,
  parseMeminfo,
  parseMemoryPsi,
  type HostPressureSample
} from './host-pressure'

const gib = 1024 ** 3

const sample = (overrides: Partial<HostPressureSample> = {}): HostPressureSample => ({
  cores: 8,
  load1m: 2,
  load5m: 2,
  memory: {
    totalBytes: 32 * gib,
    availableBytes: 16 * gib,
    swapTotalBytes: 8 * gib,
    swapFreeBytes: 8 * gib
  },
  ...overrides
})

describe('host-pressure', () => {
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

    // Enter memory pressure via PSI full avg10 >= 10
    const entered = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 30, avg60: 12, avg300: 5 }, full: { avg10: 12, avg60: 4, avg300: 1 } }
      }),
      normal
    )

    expect(entered.paused).toBe(true)
    expect(entered.memorySaturated).toBe(true)
    expect(entered.reasons).toEqual(['memory_pressure'])
    expect(entered.summary).toContain('memory_pressure')
    expect(hostPressureProblems(entered).map(p => p.code)).toEqual(['memory_pressure'])

    // In hysteresis band (PSI dropped below enter threshold, still above exit threshold): must stay paused!
    const band = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 15, avg60: 8, avg300: 3 }, full: { avg10: 5, avg60: 2, avg300: 1 } }
      }),
      entered
    )

    expect(band.paused).toBe(true)
    expect(band.memorySaturated).toBe(true)

    // Fully subsided below exit thresholds: resumes automatically.
    const recovered = evaluateHostPressure(
      sample({
        memoryPsi: { some: { avg10: 4, avg60: 2, avg300: 1 }, full: { avg10: 1, avg60: 0.5, avg300: 0.2 } }
      }),
      band
    )

    expect(recovered.paused).toBe(false)
    expect(recovered.memorySaturated).toBe(false)
    expect(hostPressureProblems(recovered)).toEqual([])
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

  it('triggers host_overloaded on sustained CPU load relative to cores with hysteresis', () => {
    // Brief 1m bump (1.6x) with low 5m (0.6x) does not trip sustained saturation
    const briefBump = evaluateHostPressure(sample({ cores: 8, load1m: 12.8, load5m: 4.8 }))

    expect(briefBump.cpuSaturated).toBe(false)

    // Sustained load (1m >= 1.5x and 5m >= 1.25x) trips host_overloaded
    const saturated = evaluateHostPressure(sample({ cores: 8, load1m: 13, load5m: 11 }), briefBump)

    expect(saturated.paused).toBe(true)
    expect(saturated.cpuSaturated).toBe(true)
    expect(saturated.reasons).toEqual(['host_overloaded'])
    expect(hostPressureProblems(saturated).map(p => p.code)).toEqual(['host_overloaded'])
    expect(hostThrottle(saturated, 2)).toEqual({
      holdsAgentSteps: true,
      holdsVerifications: false,
      verificationConcurrency: 1
    })
    expect(hostPressureProblems(saturated, 2)[0]?.message).toBe(
      'The host CPU is saturated (load 13.00 / 11.00 on 8 cores); the Runner holds new agent Steps until load subsides and runs checks 1 at a time instead of 2; a check held 10 minutes runs next.'
    )

    // Load eases slightly into hysteresis band (1.1x / 1.0x): stays paused
    const band = evaluateHostPressure(sample({ cores: 8, load1m: 8.8, load5m: 8.0 }), saturated)

    expect(band.cpuSaturated).toBe(true)

    // Load subsides below exit thresholds (<= 1.0x / <= 0.9x): resumes
    const recovered = evaluateHostPressure(sample({ cores: 8, load1m: 6.4, load5m: 6.4 }), band)

    expect(recovered.paused).toBe(false)
    expect(recovered.cpuSaturated).toBe(false)
  })

  it('under memory and CPU pressure together holds every check, and says so without contradiction', () => {
    const memory = { totalBytes: 100 * gib, availableBytes: 3 * gib, swapTotalBytes: 0, swapFreeBytes: 0 }
    const cpu = evaluateHostPressure(sample({ cores: 8, load1m: 13, load5m: 11 }), evaluateHostPressure(sample()))
    const both = evaluateHostPressure(sample({ cores: 8, load1m: 13, load5m: 11, memory }), cpu)

    expect(both.memorySaturated && both.cpuSaturated).toBe(true)
    expect(hostThrottle(both, 2)).toEqual({
      holdsAgentSteps: true,
      holdsVerifications: true,
      verificationConcurrency: 0
    })
    expect(hostPressureProblems(both, 2).map(problem => problem.message)).toEqual([
      expect.stringContaining('paused claiming new Steps and starting queued verifications'),
      'The host CPU is saturated (load 13.00 / 11.00 on 8 cores); the Runner holds new agent Steps until load subsides.'
    ])
  })

  it('eases the throttle when memory recovers while the CPU stays overloaded, and when the CPU recovers', () => {
    const memoryAndCpu = { holdsAgentSteps: true, holdsVerifications: true, verificationConcurrency: 0 }
    const cpuOnly = { holdsAgentSteps: true, holdsVerifications: false, verificationConcurrency: 1 }
    const healthy = { holdsAgentSteps: false, holdsVerifications: false, verificationConcurrency: 2 }

    expect(throttleEased(memoryAndCpu, cpuOnly)).toBe(true)
    expect(throttleEased(cpuOnly, healthy)).toBe(true)
    expect(throttleEased(cpuOnly, cpuOnly)).toBe(false)
    expect(throttleEased(healthy, cpuOnly)).toBe(false)
  })

  it.effect('reports resumed=true exactly when monitor transitions from paused to normal', () =>
    Effect.gen(function* () {
      const readings: HostPressureSample[] = [
        sample({ cores: 8, load1m: 2, load5m: 2 }),
        sample({ cores: 8, load1m: 14, load5m: 12 }),
        sample({ cores: 8, load1m: 9, load5m: 8 }),
        sample({ cores: 8, load1m: 5, load5m: 5 })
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
})
