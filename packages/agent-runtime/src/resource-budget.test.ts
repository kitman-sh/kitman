import { describe, expect, it } from '@effect/vitest'

import { autoIoConcurrency } from '@kitman/core'
import {
  cgroupMemoryLimit,
  cpuShares,
  cpuSharesArgs,
  cpuWeight,
  effectiveMemoryBytes,
  memoryLimitBytes,
  mergeNodeOptions,
  stepContainerBudget,
  stepMemoryLimit,
  systemdBudgetArgs,
  verificationBudget,
  verificationBudgetEnvironment,
  wrapArgvWithSystemdBudget
} from './resource-budget'
import { runnerSliceName } from './runner-slice'

const mib = 1024 * 1024

const gib = 1024 * mib

describe('resource-budget', () => {
  it('parses cgroup v2 memory.max limits and lowers host RAM to the tightest ancestor limit', () => {
    expect(memoryLimitBytes('8589934592\n')).toBe(8 * gib)
    expect(memoryLimitBytes('max\n')).toBeUndefined()
    expect(memoryLimitBytes(undefined)).toBeUndefined()

    const files = (limits: Record<string, string>) => (file: string) => limits[file]

    expect(
      cgroupMemoryLimit(
        '0::/user.slice/kitman.slice/runner.service\n',
        files({
          '/sys/fs/cgroup/user.slice/kitman.slice/runner.service/memory.max': 'max\n',
          '/sys/fs/cgroup/user.slice/kitman.slice/memory.max': `${16 * gib}\n`,
          '/sys/fs/cgroup/user.slice/memory.max': `${32 * gib}\n`
        })
      )
    ).toBe(16 * gib)

    expect(effectiveMemoryBytes(64 * gib, 16 * gib)).toBe(16 * gib)
    expect(effectiveMemoryBytes(8 * gib, 16 * gib)).toBe(8 * gib)
    expect(effectiveMemoryBytes(16 * gib, null)).toBe(16 * gib)
  })

  it('derives bounded per-verification CPU, RAM, worker, and container budgets', () => {
    const budget = verificationBudget({ cores: 16, totalMemoryBytes: 32 * gib, computeConcurrency: 4 })

    // 16 * 0.85 / 4 = 3.4 cores
    expect(budget.cpuCores).toBe(3.4)
    expect(budget.cpuQuotaPercent).toBe(340)
    expect(budget.workers).toBe(3)
    // 32 GiB * 0.8 / 4 = 6.4 GiB
    expect(budget.memoryMaxBytes).toBe(Math.floor((32 * gib * 0.8) / 4))
    expect(budget.memoryHighBytes).toBeLessThan(budget.memoryMaxBytes)
    expect(budget.nodeMaxOldSpaceMb).toBeGreaterThanOrEqual(512)
    expect(budget.nodeMaxOldSpaceMb * mib).toBeLessThan(budget.memoryHighBytes)
    expect(budget.containerNanoCpus).toBe(3_400_000_000)
    expect(budget.containerMemoryBytes).toBe(budget.memoryMaxBytes)
  })

  it('enforces safe floors on small hosts', () => {
    const budget = verificationBudget({ cores: 1, totalMemoryBytes: 1 * gib, computeConcurrency: 2 })

    expect(budget.cpuCores).toBe(1)
    expect(budget.cpuQuotaPercent).toBe(100)
    expect(budget.workers).toBe(1)
    expect(budget.memoryMaxBytes).toBe(512 * mib)
    expect(budget.memoryHighBytes).toBeGreaterThanOrEqual(384 * mib)
    expect(budget.nodeMaxOldSpaceMb).toBeGreaterThanOrEqual(512)
  })

  it.each([
    [16, 6.4],
    [32, 12.8],
    [64, 25.6]
  ])('lets the processes of one agent Step take half of what the Runner may use, on %i GB', (machine, limit) => {
    const { memoryMaxBytes, swapMaxBytes } = stepMemoryLimit(machine * gib)

    expect(memoryMaxBytes / gib).toBeCloseTo(limit, 5)
    expect(swapMaxBytes / gib).toBeCloseTo(limit / 8, 5)
  })

  it('leaves an agent Step room to work on a small machine, and never more than the Runner may use', () => {
    expect(stepMemoryLimit(4 * gib).memoryMaxBytes).toBe(2 * gib)
    expect(stepMemoryLimit(2 * gib).memoryMaxBytes).toBe(Math.floor(2 * gib * 0.8))
  })

  it('derives step container budgets from the io concurrency', () => {
    const limits = stepContainerBudget({ cores: 8, totalMemoryBytes: 16 * gib, ioConcurrency: 4 })

    expect(limits.nanoCpus).toBe(1_700_000_000)
    expect(limits.memoryBytes).toBe(Math.floor((16 * gib * 0.8) / 4))
  })

  it('weighs a check above every io slot together, in a systemd scope as in a container', () => {
    expect(cpuWeight.compute).toBeGreaterThan(cpuWeight.io * autoIoConcurrency * 4)
    expect(cpuShares('compute') / cpuShares('io')).toBeCloseTo(cpuWeight.compute / cpuWeight.io, -1)
    expect(cpuSharesArgs('io')).toEqual(['--cpu-shares', String(cpuShares('io'))])
  })

  it('merges NODE_OPTIONS while preserving user flags and honoring stricter heap limits', () => {
    expect(mergeNodeOptions(undefined, 3072)).toBe('--max-old-space-size=3072')
    expect(mergeNodeOptions('  ', 3072)).toBe('--max-old-space-size=3072')
    expect(mergeNodeOptions('--enable-source-maps --dns-result-order=ipv4first', 3072)).toBe(
      '--enable-source-maps --dns-result-order=ipv4first --max-old-space-size=3072'
    )
    // Keeps stricter user-supplied heap cap.
    expect(mergeNodeOptions('--enable-source-maps --max-old-space-size=1024', 3072)).toBe(
      '--enable-source-maps --max-old-space-size=1024'
    )
    // Caps looser user-supplied heap cap to the verification budget.
    expect(mergeNodeOptions('--max-old-space-size=8192 --trace-warnings', 3072)).toBe(
      '--max-old-space-size=3072 --trace-warnings'
    )
    // Handles space-separated form too.
    expect(mergeNodeOptions('--max-old-space-size 6144 --enable-source-maps', 3072)).toBe(
      '--max-old-space-size=3072 --enable-source-maps'
    )
  })

  it('injects all standard worker and memory environment variables', () => {
    const budget = verificationBudget({ cores: 12, totalMemoryBytes: 24 * gib, computeConcurrency: 3 })
    const env = verificationBudgetEnvironment(budget, '--enable-source-maps')

    expect(env).toEqual({
      GOMAXPROCS: String(budget.workers),
      OMP_NUM_THREADS: String(budget.workers),
      RAYON_NUM_THREADS: String(budget.workers),
      TURBO_CONCURRENCY: String(budget.workers),
      UV_THREADPOOL_SIZE: String(budget.workers),
      VITEST_MAX_WORKERS: String(budget.workers),
      NODE_OPTIONS: `--enable-source-maps --max-old-space-size=${budget.nodeMaxOldSpaceMb}`
    })
    expect(verificationBudgetEnvironment(undefined)).toEqual({})
  })

  it('builds systemd-run scope args with CPUQuota, MemoryHigh, and MemoryMax on Linux only', () => {
    const budget = verificationBudget({ cores: 8, totalMemoryBytes: 16 * gib, computeConcurrency: 2 })

    expect(systemdBudgetArgs(budget, { scoped: true, runnerId: 'r-1', platform: 'linux' })).toEqual([
      'systemd-run',
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      `--slice=${runnerSliceName('r-1')}`,
      '--property=CPUWeight=500',
      `--property=CPUQuota=${budget.cpuQuotaPercent}%`,
      `--property=MemoryHigh=${budget.memoryHighBytes}`,
      `--property=MemoryMax=${budget.memoryMaxBytes}`,
      '--'
    ])

    expect(systemdBudgetArgs(budget, { scoped: true, unit: 'check.scope', platform: 'linux' })).toContain(
      '--unit=check.scope'
    )
    expect(systemdBudgetArgs(budget, { scoped: false, runnerId: 'r-1', platform: 'linux' })).toBeUndefined()
    expect(systemdBudgetArgs(budget, { scoped: true, runnerId: 'r-1', platform: 'darwin' })).toBeUndefined()

    expect(
      wrapArgvWithSystemdBudget(['sh', '-c', 'bun run test'], budget, { scoped: true, platform: 'linux' })
    ).toEqual([
      'systemd-run',
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      '--property=CPUWeight=500',
      `--property=CPUQuota=${budget.cpuQuotaPercent}%`,
      `--property=MemoryHigh=${budget.memoryHighBytes}`,
      `--property=MemoryMax=${budget.memoryMaxBytes}`,
      '--',
      'sh',
      '-c',
      'bun run test'
    ])

    expect(
      wrapArgvWithSystemdBudget(['sh', '-c', 'bun run test'], budget, { scoped: false, platform: 'linux' })
    ).toEqual(['sh', '-c', 'bun run test'])
  })
})
