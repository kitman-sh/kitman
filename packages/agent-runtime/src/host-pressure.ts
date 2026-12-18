// oxlint-disable-next-line effecttsgo/node-builtin-import -- host pressure reads /proc synchronously per poll tick
import { readFileSync } from 'node:fs'
import { freemem, loadavg, totalmem } from 'node:os'

import type { RunnerProblemReport } from '@kitman/core'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import { effectiveCores } from './thread-budget'

export type PsiAverages = {
  readonly avg10: number
  readonly avg60: number
  readonly avg300: number
}

export type MemoryPsi = {
  readonly some: PsiAverages
  readonly full: PsiAverages
}

export type HostMemoryInfo = {
  readonly totalBytes: number
  readonly availableBytes: number
  readonly swapTotalBytes: number
  readonly swapFreeBytes: number
}

export type HostPressureSample = {
  readonly cores: number
  readonly load1m: number
  readonly load5m: number
  readonly memory: HostMemoryInfo
  readonly memoryPsi?: MemoryPsi | undefined
}

export type HostPressureReason = 'memory_pressure' | 'host_overloaded'

export type HostPressureState = {
  readonly memorySaturated: boolean
  readonly cpuSaturated: boolean
}

export type HostPressureSnapshot = HostPressureState & {
  readonly paused: boolean
  readonly reasons: readonly HostPressureReason[]
  readonly summary?: string | undefined
  readonly sample: HostPressureSample
}

export type HostPressureThresholds = {
  readonly psiFullAvg10Enter: number
  readonly psiSomeAvg10Enter: number
  readonly psiFullAvg60Enter: number
  readonly psiFullAvg10Exit: number
  readonly psiSomeAvg10Exit: number
  readonly psiFullAvg60Exit: number
  readonly memoryAvailableRatioEnter: number
  readonly memoryAvailableRatioExit: number
  readonly memoryAvailableWithSwapEnter: number
  readonly memoryAvailableHighExit: number
  readonly swapUsedRatioEnter: number
  readonly swapUsedRatioExit: number
  readonly loadPerCore1mEnter: number
  readonly loadPerCore5mEnter: number
  readonly loadPerCore1mSpikeEnter: number
  readonly loadPerCore1mExit: number
  readonly loadPerCore5mExit: number
}

export const defaultHostPressureThresholds: HostPressureThresholds = {
  psiFullAvg10Enter: 10,
  psiSomeAvg10Enter: 25,
  psiFullAvg60Enter: 5,
  psiFullAvg10Exit: 3,
  psiSomeAvg10Exit: 10,
  psiFullAvg60Exit: 2,
  memoryAvailableRatioEnter: 0.1,
  memoryAvailableRatioExit: 0.18,
  memoryAvailableWithSwapEnter: 0.15,
  memoryAvailableHighExit: 0.25,
  swapUsedRatioEnter: 0.5,
  swapUsedRatioExit: 0.35,
  loadPerCore1mEnter: 1.5,
  loadPerCore5mEnter: 1.25,
  loadPerCore1mSpikeEnter: 2.0,
  loadPerCore1mExit: 1.0,
  loadPerCore5mExit: 0.9
}

const readText = (file: string) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

const parsePsiLine = (line: string | undefined): PsiAverages | undefined => {
  if (line === undefined) return undefined
  const avg10 = /\bavg10=([\d.]+)/u.exec(line)?.[1]
  const avg60 = /\bavg60=([\d.]+)/u.exec(line)?.[1]
  const avg300 = /\bavg300=([\d.]+)/u.exec(line)?.[1]

  if (avg10 === undefined || avg60 === undefined || avg300 === undefined) return undefined

  const values = { avg10: Number(avg10), avg60: Number(avg60), avg300: Number(avg300) }

  return Number.isFinite(values.avg10) && Number.isFinite(values.avg60) && Number.isFinite(values.avg300)
    ? values
    : undefined
}

/** Parses Linux `/proc/pressure/memory`; returns `undefined` when unavailable or unparseable. */
export const parseMemoryPsi = (text: string | undefined): MemoryPsi | undefined => {
  if (text === undefined) return undefined
  const lines = text.split('\n')
  const some = parsePsiLine(lines.find(line => line.startsWith('some ')))
  const full = parsePsiLine(lines.find(line => line.startsWith('full ')))

  return some !== undefined && full !== undefined ? { some, full } : undefined
}

const parseMeminfoKiB = (lines: readonly string[], key: string): number | undefined => {
  const line = lines.find(entry => entry.startsWith(`${key}:`))

  if (line === undefined) return undefined
  const match = /^\S+:\s+(\d+)/u.exec(line)

  return match?.[1] === undefined ? undefined : Number(match[1]) * 1024
}

/** Parses Linux `/proc/meminfo`; returns `undefined` when unavailable or missing `MemTotal`/`MemAvailable`. */
export const parseMeminfo = (text: string | undefined): HostMemoryInfo | undefined => {
  if (text === undefined) return undefined
  const lines = text.split('\n')
  const totalBytes = parseMeminfoKiB(lines, 'MemTotal')
  const availableBytes = parseMeminfoKiB(lines, 'MemAvailable') ?? parseMeminfoKiB(lines, 'MemFree')

  if (totalBytes === undefined || availableBytes === undefined || totalBytes <= 0) return undefined

  const swapTotalBytes = parseMeminfoKiB(lines, 'SwapTotal') ?? 0
  const swapFreeBytes = parseMeminfoKiB(lines, 'SwapFree') ?? swapTotalBytes

  return { totalBytes, availableBytes, swapTotalBytes, swapFreeBytes }
}

/** Reads a host CPU and memory pressure sample from `/proc` (Linux) or Node OS APIs. */
export const readHostPressureSample = (options?: {
  readonly platform?: NodeJS.Platform | undefined
  readonly read?: ((file: string) => string | undefined) | undefined
  readonly cores?: number | undefined
  readonly load?: readonly [number, number, number] | undefined
}): HostPressureSample => {
  const platform = options?.platform ?? process.platform
  const read = options?.read ?? readText
  const cores = Math.max(1, options?.cores ?? effectiveCores())
  const [load1m = 0, load5m = 0] = options?.load ?? loadavg()

  const memoryPsi = platform === 'linux' ? parseMemoryPsi(read('/proc/pressure/memory')) : undefined
  const procMemory = platform === 'linux' ? parseMeminfo(read('/proc/meminfo')) : undefined

  const memory: HostMemoryInfo = procMemory ?? {
    totalBytes: Math.max(1, totalmem()),
    availableBytes: Math.max(0, freemem()),
    swapTotalBytes: 0,
    swapFreeBytes: 0
  }

  return {
    cores,
    load1m,
    load5m,
    memory,
    ...(memoryPsi === undefined ? undefined : { memoryPsi })
  }
}

const memoryAvailableRatio = (memory: HostMemoryInfo) =>
  memory.totalBytes > 0 ? Math.max(0, Math.min(1, memory.availableBytes / memory.totalBytes)) : 1

const swapUsedRatio = (memory: HostMemoryInfo) =>
  memory.swapTotalBytes > 0
    ? Math.max(0, Math.min(1, (memory.swapTotalBytes - memory.swapFreeBytes) / memory.swapTotalBytes))
    : 0

const formatPercent = (ratio: number) => `${Math.round(ratio * 100)}%`

/**
 * Evaluates host CPU and memory pressure with enter/exit hysteresis so the Runner pauses claiming new work and starting
 * new queued verifications under saturation without flapping.
 */
export const evaluateHostPressure = (
  sample: HostPressureSample,
  previous: HostPressureState = { memorySaturated: false, cpuSaturated: false },
  overrides?: Partial<HostPressureThresholds>
): HostPressureSnapshot => {
  const t: HostPressureThresholds = { ...defaultHostPressureThresholds, ...overrides }
  const cores = Math.max(1, sample.cores)
  const loadPerCore1m = sample.load1m / cores
  const loadPerCore5m = sample.load5m / cores
  const availRatio = memoryAvailableRatio(sample.memory)
  const swapRatio = swapUsedRatio(sample.memory)
  const psi = sample.memoryPsi

  const memoryEnter =
    (psi !== undefined &&
      (psi.full.avg10 >= t.psiFullAvg10Enter ||
        psi.some.avg10 >= t.psiSomeAvg10Enter ||
        psi.full.avg60 >= t.psiFullAvg60Enter)) ||
    availRatio <= t.memoryAvailableRatioEnter ||
    (availRatio <= t.memoryAvailableWithSwapEnter && swapRatio >= t.swapUsedRatioEnter)

  const memoryExit =
    (psi === undefined ||
      (psi.full.avg10 <= t.psiFullAvg10Exit &&
        psi.some.avg10 <= t.psiSomeAvg10Exit &&
        psi.full.avg60 <= t.psiFullAvg60Exit)) &&
    availRatio >= t.memoryAvailableRatioExit &&
    (swapRatio <= t.swapUsedRatioExit || availRatio >= t.memoryAvailableHighExit)

  const memorySaturated = previous.memorySaturated ? !memoryExit : memoryEnter

  const cpuEnter =
    (loadPerCore1m >= t.loadPerCore1mEnter && loadPerCore5m >= t.loadPerCore5mEnter) ||
    loadPerCore1m >= t.loadPerCore1mSpikeEnter

  const cpuExit = loadPerCore1m <= t.loadPerCore1mExit && loadPerCore5m <= t.loadPerCore5mExit
  const cpuSaturated = previous.cpuSaturated ? !cpuExit : cpuEnter

  const reasons: HostPressureReason[] = [
    ...(memorySaturated ? (['memory_pressure'] as const) : []),
    ...(cpuSaturated ? (['host_overloaded'] as const) : [])
  ]

  const details: string[] = []

  if (memorySaturated) {
    const psiNote =
      psi === undefined ? '' : `, PSI some=${psi.some.avg10.toFixed(1)}% full=${psi.full.avg10.toFixed(1)}%`

    details.push(`memory_pressure (${formatPercent(availRatio)} RAM free${psiNote})`)
  }

  if (cpuSaturated)
    details.push(`host_overloaded (load ${sample.load1m.toFixed(2)}/${sample.load5m.toFixed(2)} on ${cores} cores)`)

  return {
    memorySaturated,
    cpuSaturated,
    paused: reasons.length > 0,
    reasons,
    ...(details.length === 0 ? undefined : { summary: details.join('; ') }),
    sample
  }
}

const verificationHoldMinutes = 10

const checksAtOnce = (now: number, configured: number) =>
  now === configured
    ? `checks ${now} at a time`
    : `checks ${now} at a time instead of ${configured}; a check held ${verificationHoldMinutes} minutes runs next`

/** How long host pressure may hold back a check before it runs anyway, ahead of new agent Steps. */
export const verificationHoldLimit = Duration.minutes(verificationHoldMinutes)

/**
 * What the Runner holds back under host pressure. An overloaded CPU holds new agent Steps first, since they add the
 * load, and runs checks one at a time so the Runs they end keep finishing. Memory pressure holds every new claim.
 */
export type HostThrottle = {
  readonly holdsAgentSteps: boolean
  readonly holdsVerifications: boolean
  /** The Verifications it starts at once now; at most its verification concurrency. */
  readonly verificationConcurrency: number
}

export const hostThrottle = (state: HostPressureState, verificationConcurrency: number): HostThrottle => ({
  holdsAgentSteps: state.cpuSaturated || state.memorySaturated,
  holdsVerifications: state.memorySaturated,
  verificationConcurrency: state.memorySaturated
    ? 0
    : state.cpuSaturated
      ? Math.min(1, verificationConcurrency)
      : verificationConcurrency
})

/** The throttle lets more work start than it did: held work and idle slots should look again now. */
export const throttleEased = (previous: HostThrottle, current: HostThrottle) =>
  (previous.holdsAgentSteps && !current.holdsAgentSteps) ||
  (previous.holdsVerifications && !current.holdsVerifications) ||
  current.verificationConcurrency > previous.verificationConcurrency

/** Runner Problems surfaced in heartbeats while the host is paused due to memory or CPU pressure. */
export const hostPressureProblems = (
  snapshot: HostPressureSnapshot,
  verificationConcurrency = 1
): readonly RunnerProblemReport[] => {
  const problems: RunnerProblemReport[] = []

  if (snapshot.memorySaturated) {
    const avail = formatPercent(memoryAvailableRatio(snapshot.sample.memory))

    problems.push({
      code: 'memory_pressure',
      message: `The host is under memory pressure (${avail} RAM free); the Runner paused claiming new Steps and starting queued verifications until memory recovers.`,
      fix: 'Wait for in-flight work to finish, lower the Runner concurrency or verification concurrency, or free memory on the host.'
    })
  }

  if (snapshot.cpuSaturated) {
    problems.push({
      code: 'host_overloaded',
      message: `The host CPU is saturated (load ${snapshot.sample.load1m.toFixed(2)} / ${snapshot.sample.load5m.toFixed(2)} on ${snapshot.sample.cores} cores); the Runner holds new agent Steps until load subsides${snapshot.memorySaturated ? '' : ` and runs ${checksAtOnce(hostThrottle(snapshot, verificationConcurrency).verificationConcurrency, verificationConcurrency)}`}.`,
      fix: 'Wait for in-flight agent Steps to finish, lower the Runner concurrency, or stop competing workloads on the host.'
    })
  }

  return problems
}

export type HostPressureMonitor = {
  /** Reads a fresh sample, updates hysteresis state, and reports whether pressure just subsided. */
  readonly refresh: Effect.Effect<{
    readonly previous: HostPressureSnapshot
    readonly current: HostPressureSnapshot
    readonly resumed: boolean
  }>
  readonly current: () => HostPressureSnapshot
  readonly paused: () => boolean
}

/** Stateful host pressure monitor with hysteresis; call `refresh` on a periodic tick. */
export const makeHostPressureMonitor = (options?: {
  readonly readSample?: () => HostPressureSample
  readonly thresholds?: Partial<HostPressureThresholds>
}): HostPressureMonitor => {
  const readSample = options?.readSample ?? (() => readHostPressureSample())
  let state = evaluateHostPressure(readSample(), undefined, options?.thresholds)

  return {
    refresh: Effect.sync(() => {
      const previous = state
      const current = evaluateHostPressure(readSample(), previous, options?.thresholds)
      state = current

      return { previous, current, resumed: previous.paused && !current.paused }
    }),
    current: () => state,
    paused: () => state.paused
  }
}
