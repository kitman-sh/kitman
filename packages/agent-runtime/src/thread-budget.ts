// oxlint-disable-next-line effecttsgo/node-builtin-import -- the cap and budget are read synchronously, at each Verification
import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'

import { verificationCap, type RunnerSettings } from '@kitman/core'

/** The CPUs a cgroup v2 `cpu.max` allows, as `400000 100000` for 4, or none for `max` or no file (not Linux, cgroup v1). */
export const cpuQuota = (cpuMax: string | undefined) => {
  const [max, period] = (cpuMax ?? 'max').trim().split(/\s+/)
  const quota = Number(max) / Number(period)

  return Number.isFinite(quota) && quota > 0 ? quota : undefined
}

const readCpuMax = () => {
  try {
    return readFileSync('/sys/fs/cgroup/cpu.max', 'utf8')
  } catch {
    return undefined
  }
}

/** The cores this process may use: those its affinity allows, lowered to its container's or pod's CPU limit. */
export const effectiveCores = (cores = availableParallelism(), cpuMax = readCpuMax()) => {
  const quota = cpuQuota(cpuMax)

  return quota === undefined ? cores : Math.max(1, Math.min(cores, Math.ceil(quota)))
}

/** Splits the cores between the Runner's concurrent attempts, so each does not size its thread pools to all of them. */
export const threadBudget = (cores: number, concurrency: number) => Math.max(2, Math.floor(cores / concurrency))

type VerificationSettings = Pick<RunnerSettings, 'concurrency' | 'verificationConcurrency'>

/** How many Verifications this Runner process runs at once, the default sized by this machine's effective cores. */
export const runnerVerificationCap = (settings: VerificationSettings, cores = effectiveCores()) =>
  verificationCap(settings, cores)

/** Threads for each check: none unless Verifications are capped below the concurrency, then the cores split by that cap. */
export const checkThreadBudget = (settings: VerificationSettings, cores = effectiveCores()) => {
  const cap = runnerVerificationCap(settings, cores)

  return cap < settings.concurrency ? threadBudget(cores, cap) : undefined
}

export const threadBudgetVariables = [
  'GOMAXPROCS',
  'RAYON_NUM_THREADS',
  'UV_THREADPOOL_SIZE',
  'VITEST_MAX_WORKERS'
] as const

const threadBudgetNames: ReadonlySet<string> = new Set(threadBudgetVariables)

/** The thread budget variables for `budget`, or none when there is no budget and tools size their own pools. */
export const threadBudgetEnvironment = (budget: number | undefined): Readonly<Record<string, string>> =>
  budget === undefined ? {} : Object.fromEntries(threadBudgetVariables.map(name => [name, String(budget)]))

/** Why a Secret or variable named for a thread budget variable is refused, or undefined when none is. */
export const threadBudgetCollision = (kind: string, names: readonly string[]) => {
  const reserved = names.filter(name => threadBudgetNames.has(name))

  return reserved.length === 0
    ? undefined
    : `The ${kind} ${reserved.join(', ')} name a thread budget variable, which the Runner sets for every attempt; rename them.`
}
