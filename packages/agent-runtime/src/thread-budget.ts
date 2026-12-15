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

const readText = (file: string) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/** A file as one character per byte, so a path in it that is not UTF-8 keeps its bytes. */
export const readBytes = (file: string) => {
  try {
    return readFileSync(file, 'latin1')
  } catch {
    return undefined
  }
}

/** The file at a path read with `readBytes`, named by its original bytes. */
export const readAtBytePath = (file: string) => {
  try {
    return readFileSync(Buffer.from(file, 'latin1'), 'utf8')
  } catch {
    return undefined
  }
}

/** The rest of the first line starting with `prefix`; the kernel ends lines with LF alone, and a cgroup name can hold CR. */
const lineAfter = (text: string, prefix: string) =>
  text
    .split('\n')
    .find(line => line.startsWith(prefix))
    ?.slice(prefix.length)

/** How many CPUs a list such as `0-3,8` names. */
export const cpuListSize = (list: string) =>
  list
    .trim()
    .split(',')
    .filter(range => range !== '')
    .reduce((size, range) => {
      const [first, last = first] = range.split('-').map(Number)

      return size + (last ?? 0) - (first ?? 0) + 1
    }, 0)

/** The CPUs this process's affinity allows, from `/proc/self/status`; Node's count where there is none. */
export const affinityCores = (status = readText('/proc/self/status')) => {
  const list = status === undefined ? undefined : lineAfter(status, 'Cpus_allowed_list:')?.trim()
  const size = list === undefined ? Number.NaN : cpuListSize(list)

  return Number.isInteger(size) && size > 0 ? size : availableParallelism()
}

/**
 * The lowest `cpu.max` quota from this process's cgroup v2, named in `/proc/self/cgroup` as `0::/path`, up to the
 * cgroup mount: a container in the host's cgroup namespace has its limit below the mount, in its own cgroup.
 */
export const cgroupCpuQuota = (procCgroup: string | undefined, read: (file: string) => string | undefined) => {
  const path = procCgroup === undefined ? undefined : lineAfter(procCgroup, '0::/')
  const named = path === undefined ? [] : path.split('/').filter(part => part !== '' && part !== '.')
  // A cgroup above this namespace's root shows as `..`, past the mount, so only the root's quota is readable.
  const parts = named.includes('..') ? [] : named

  const quotas = parts
    .map((_, depth) => parts.slice(0, parts.length - depth).join('/'))
    .concat('')
    .map(dir => cpuQuota(read(`/sys/fs/cgroup${dir === '' ? '' : `/${dir}`}/cpu.max`)))
    .filter(quota => quota !== undefined)

  return quotas.length === 0 ? undefined : Math.min(...quotas)
}

/** The cores this process may use: those its affinity allows, lowered to its cgroup's CPU quota, which may be fractional. */
export const effectiveCores = (
  affinity = affinityCores(),
  // `null` is no quota; leaving it out reads this process's cgroup, so a caller saying "none" never gets the host's.
  quota: number | null = cgroupCpuQuota(readBytes('/proc/self/cgroup'), readAtBytePath) ?? null
) => (quota === null ? affinity : Math.min(affinity, quota))

/** Splits the cores between the Runner's concurrent attempts, so each does not size its thread pools to all of them. */
export const threadBudget = (cores: number, concurrency: number) => Math.max(2, Math.floor(cores / concurrency))

type VerificationSettings = Pick<RunnerSettings, 'concurrency' | 'verificationConcurrency'>

/** How many Verifications this Runner process runs at once, the default sized by this machine's effective cores and RAM. */
export const runnerVerificationCap = (
  settings: VerificationSettings,
  cores = effectiveCores(),
  totalMemoryBytes?: number
) => verificationCap(settings, cores, totalMemoryBytes)

/** Threads for each check: none unless Verifications are capped below the concurrency, then the cores split by that cap. */
export const checkThreadBudget = (
  settings: VerificationSettings,
  cores = effectiveCores(),
  totalMemoryBytes?: number
) => {
  const cap = runnerVerificationCap(settings, cores, totalMemoryBytes)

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
