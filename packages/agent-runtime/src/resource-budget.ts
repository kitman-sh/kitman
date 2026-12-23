import { totalmem } from 'node:os'

import { runnerSliceName } from './runner-slice'
import { effectiveCores, readAtBytePath, readBytes } from './thread-budget'

const mib = 1024 * 1024

const nanoCpusPerCore = 1_000_000_000

/** Parses a cgroup v2 `memory.max` value in bytes, or undefined for `max`, missing, or non-positive values. */
export const memoryLimitBytes = (memoryMax: string | undefined) => {
  if (memoryMax === undefined) return undefined
  const trimmed = memoryMax.trim()

  if (trimmed === '' || trimmed === 'max') return undefined
  const bytes = Number(trimmed)

  return Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : undefined
}

const lineAfter = (text: string, prefix: string) =>
  text
    .split('\n')
    .find(line => line.startsWith(prefix))
    ?.slice(prefix.length)

/**
 * The lowest cgroup v2 `memory.max` limit from this process's cgroup up to the cgroup mount.
 */
export const cgroupMemoryLimit = (procCgroup: string | undefined, read: (file: string) => string | undefined) => {
  const path = procCgroup === undefined ? undefined : lineAfter(procCgroup, '0::/')
  const named = path === undefined ? [] : path.split('/').filter(part => part !== '' && part !== '.')
  const parts = named.includes('..') ? [] : named

  const limits = parts
    .map((_, depth) => parts.slice(0, parts.length - depth).join('/'))
    .concat('')
    .map(dir => memoryLimitBytes(read(`/sys/fs/cgroup${dir === '' ? '' : `/${dir}`}/memory.max`)))
    .filter(limit => limit !== undefined)

  return limits.length === 0 ? undefined : Math.min(...limits)
}

/** The memory in bytes this Runner process may use: host total RAM lowered to its cgroup v2 `memory.max` if set. */
export const effectiveMemoryBytes = (
  hostMemoryBytes = totalmem(),
  // `null` is no limit; leaving it out reads this process's cgroup, so a caller saying "none" never gets the host's.
  cgroupLimit: number | null = cgroupMemoryLimit(readBytes('/proc/self/cgroup'), readAtBytePath) ?? null
) => (cgroupLimit === null ? hostMemoryBytes : Math.min(hostMemoryBytes, cgroupLimit))

/** Per-verification CPU, memory, worker, and container resource budgets. */
export type VerificationBudget = {
  /** CPU cores allotted to one verification. */
  readonly cpuCores: number
  /** systemd `CPUQuota` percentage (e.g. `300` for `300%`). */
  readonly cpuQuotaPercent: number
  /** Worker/thread cap injected into verification tooling. */
  readonly workers: number
  /** Soft memory limit (`MemoryHigh`) in bytes. */
  readonly memoryHighBytes: number
  /** Hard memory limit (`MemoryMax`) in bytes. */
  readonly memoryMaxBytes: number
  /** Node.js `--max-old-space-size` cap in MiB. */
  readonly nodeMaxOldSpaceMb: number
  /** Docker `HostConfig.NanoCpus` limit (1 CPU = 1e9). */
  readonly containerNanoCpus: number
  /** Docker `HostConfig.Memory` limit in bytes. */
  readonly containerMemoryBytes: number
}

/** Default CPU and memory limits for containers created by a Step or check. */
export type ContainerResourceBudget = {
  readonly nanoCpus: number
  readonly memoryBytes: number
}

/**
 * Derives a per-verification CPU, RAM, and worker budget from host cores, host RAM, and `verificationConcurrency`.
 * Reserves ~15% CPU headroom on multi-core hosts and ~20% RAM headroom for the OS, Runner, and agents.
 */
export const verificationBudget = (input: {
  readonly cores?: number | undefined
  readonly totalMemoryBytes?: number | undefined
  readonly verificationConcurrency: number
}): VerificationBudget => {
  const cores = Math.max(1, input.cores ?? effectiveCores())
  const totalMemoryBytes = Math.max(512 * mib, input.totalMemoryBytes ?? effectiveMemoryBytes())
  const cap = Math.max(1, Math.floor(input.verificationConcurrency))

  const usableCores = cores >= 2 ? cores * 0.85 : cores
  const cpuCores = Math.min(cores, Math.max(1, Number((usableCores / cap).toFixed(2))))
  const cpuQuotaPercent = Math.max(100, Math.round(cpuCores * 100))
  const workers = Math.max(1, Math.min(Math.floor(cores), Math.floor(cpuCores)))

  const usableMemoryBytes = Math.floor(totalMemoryBytes * 0.8)
  const memoryMaxBytes = Math.max(512 * mib, Math.min(totalMemoryBytes, Math.floor(usableMemoryBytes / cap)))
  const memoryHighBytes = Math.max(384 * mib, Math.floor(memoryMaxBytes * 0.85))
  const nodeMaxOldSpaceMb = Math.max(512, Math.floor((memoryHighBytes * 0.75) / mib))

  return {
    cpuCores,
    cpuQuotaPercent,
    workers,
    memoryHighBytes,
    memoryMaxBytes,
    nodeMaxOldSpaceMb,
    containerNanoCpus: Math.max(nanoCpusPerCore, Math.round(cpuCores * nanoCpusPerCore)),
    containerMemoryBytes: memoryMaxBytes
  }
}

/** Derives default Docker container CPU and RAM limits for an agent Step from host resources and Runner concurrency. */
export const stepContainerBudget = (input: {
  readonly cores?: number | undefined
  readonly totalMemoryBytes?: number | undefined
  readonly concurrency: number
}): ContainerResourceBudget => {
  const budget = verificationBudget({
    cores: input.cores,
    totalMemoryBytes: input.totalMemoryBytes,
    verificationConcurrency: Math.max(1, Math.floor(input.concurrency))
  })

  return {
    nanoCpus: budget.containerNanoCpus,
    memoryBytes: budget.containerMemoryBytes
  }
}

/**
 * Merges `--max-old-space-size=<maxOldSpaceMb>` into an existing `NODE_OPTIONS` string while preserving all other
 * user/check-supplied flags. If `--max-old-space-size` is already set, keeps the stricter (smaller) limit.
 */
export const mergeNodeOptions = (existing: string | undefined, maxOldSpaceMb: number): string => {
  const cap = Math.max(256, Math.floor(maxOldSpaceMb))
  const trimmed = existing?.trim() ?? ''

  if (trimmed === '') return `--max-old-space-size=${cap}`

  const tokens = trimmed.split(/\s+/u).filter(token => token !== '')
  const result: string[] = []
  let found = false

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? ''

    if (token.startsWith('--max-old-space-size=')) {
      const value = Number(token.slice('--max-old-space-size='.length))
      const effective = Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), cap) : cap

      result.push(`--max-old-space-size=${effective}`)
      found = true
    } else if (token === '--max-old-space-size' && index + 1 < tokens.length) {
      const next = tokens[++index] ?? ''
      const value = Number(next)
      const effective = Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), cap) : cap

      result.push(`--max-old-space-size=${effective}`)
      found = true
    } else {
      result.push(token)
    }
  }

  if (!found) result.push(`--max-old-space-size=${cap}`)

  return result.join(' ')
}

export const verificationBudgetVariables = [
  'GOMAXPROCS',
  'OMP_NUM_THREADS',
  'RAYON_NUM_THREADS',
  'TURBO_CONCURRENCY',
  'UV_THREADPOOL_SIZE',
  'VITEST_MAX_WORKERS',
  'NODE_OPTIONS'
] as const

export type VerificationBudgetEnvironment = Readonly<
  Partial<Record<(typeof verificationBudgetVariables)[number], string>>
>

/**
 * Environment variables enforcing worker and memory caps for a verification, preserving any user/check-supplied
 * `NODE_OPTIONS` flags.
 */
export const verificationBudgetEnvironment = (
  budget: VerificationBudget | undefined,
  existingNodeOptions?: string
): VerificationBudgetEnvironment => {
  if (budget === undefined) return {}
  const workers = String(budget.workers)

  return {
    GOMAXPROCS: workers,
    OMP_NUM_THREADS: workers,
    RAYON_NUM_THREADS: workers,
    TURBO_CONCURRENCY: workers,
    UV_THREADPOOL_SIZE: workers,
    VITEST_MAX_WORKERS: workers,
    NODE_OPTIONS: mergeNodeOptions(existingNodeOptions, budget.nodeMaxOldSpaceMb)
  }
}

export type VerificationSystemdOptions = {
  /** True when the host has a reachable systemd user manager (`systemd-run --user --scope`). */
  readonly scoped: boolean
  /** Optional Runner id so verification scopes nest inside `kitman-runner-<id>.slice`. */
  readonly runnerId?: string | undefined
  /** The scope's unit name; systemd's own choice by default. */
  readonly unit?: string | undefined
  readonly platform?: NodeJS.Platform | undefined
}

/**
 * Builds the `systemd-run --user --scope` prefix enforcing `CPUQuota`, `MemoryHigh`, and `MemoryMax` on Linux.
 * Returns `undefined` on non-Linux hosts or when no systemd user manager is available.
 */
export const systemdBudgetArgs = (
  budget: VerificationBudget,
  options: VerificationSystemdOptions
): readonly [string, ...string[]] | undefined => {
  if (!options.scoped || (options.platform ?? process.platform) !== 'linux') return undefined

  return [
    'systemd-run',
    '--user',
    '--scope',
    '--quiet',
    '--collect',
    ...(options.unit === undefined ? [] : [`--unit=${options.unit}`]),
    ...(options.runnerId === undefined ? [] : [`--slice=${runnerSliceName(options.runnerId)}`]),
    `--property=CPUQuota=${budget.cpuQuotaPercent}%`,
    `--property=MemoryHigh=${budget.memoryHighBytes}`,
    `--property=MemoryMax=${budget.memoryMaxBytes}`,
    '--'
  ]
}

/** Wraps `argv` in a budgeted systemd user scope when Linux + systemd user manager are available. */
export const wrapArgvWithSystemdBudget = (
  argv: readonly [string, ...string[]],
  budget: VerificationBudget | undefined,
  options: VerificationSystemdOptions | undefined
): readonly [string, ...string[]] => {
  if (budget === undefined || options === undefined) return argv
  const prefix = systemdBudgetArgs(budget, options)

  return prefix === undefined ? argv : [...prefix, ...argv]
}
