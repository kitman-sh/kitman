// oxlint-disable-next-line effecttsgo/node-builtin-import -- host pressure reads /proc synchronously per poll tick
import { readFileSync } from 'node:fs'
import { freemem, totalmem } from 'node:os'

import {
  computeSlotsUnderCpuContention,
  type HostPressureMeasurement,
  LowAvailableMemoryPercent,
  type RunnerProblemReport
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { runnerSliceCgroup, runnerSystemSliceCgroup } from './runner-slice'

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

/** Host CPU time from `/proc/stat`, and the Runner's from its slices' `cpu.stat`, read at the same moment. */
export type CpuAccounting = {
  readonly busyTicks: number
  readonly totalTicks: number
  readonly runnerUsec: number
  /** Of the containers a root Docker daemon runs for the Runner, in its slice of the system's systemd; none without one. */
  readonly containersUsec?: number | undefined
}

export type HostPressureSample = {
  readonly memory: HostMemoryInfo
  /** The memory in use in the Runner's slices, its Environments' included; none without its slice. */
  readonly runnerMemoryBytes?: number | undefined
  readonly memoryPsi?: MemoryPsi | undefined
  /** `some` of `/proc/pressure/cpu`. */
  readonly cpuPsi?: PsiAverages | undefined
  /** None without the Runner's slice, whose usage tells the Runner's own CPU time from other processes'. */
  readonly cpu?: CpuAccounting | undefined
}

export type HostPressureReason = 'memory_pressure' | 'host_overloaded'

export type HostPressureState = {
  readonly memorySaturated: boolean
  readonly memoryThrottled?: boolean | undefined
  readonly cpuSaturated: boolean
}

export type HostPressureSnapshot = HostPressureState & {
  readonly paused: boolean
  readonly reasons: readonly HostPressureReason[]
  readonly summary?: string | undefined
  readonly sample: HostPressureSample
  /** The share of the host's CPU time processes outside the Runner's slices used since the previous sample. */
  readonly externalCpuShare?: number | undefined
  /** The measurement that started each pressure that still lasts. */
  readonly openedBy: OpeningMeasurements
}

type OpeningMeasurements = { readonly [Reason in HostPressureReason]?: HostPressureMeasurement }

export type HostPressureThresholds = {
  readonly psiFullAvg10Enter: number
  readonly psiFullAvg10HardEnter: number
  readonly psiSomeAvg10Enter: number
  readonly psiFullAvg60Enter: number
  readonly psiFullAvg10Exit: number
  readonly psiFullAvg10FastExit: number
  readonly psiSomeAvg10Exit: number
  readonly psiFullAvg60Exit: number
  readonly memoryAvailableRatioEnter: number
  readonly memoryAvailableRatioExit: number
  readonly memoryAvailableWithSwapEnter: number
  readonly memoryAvailableHighExit: number
  readonly swapUsedRatioEnter: number
  readonly swapUsedRatioExit: number
  readonly externalCpuShareEnter: number
  readonly externalCpuShareExit: number
  readonly cpuPsiSomeAvg10Enter: number
  readonly cpuPsiSomeAvg10Exit: number
  readonly cpuPsiSomeAvg60Exit: number
}

export const defaultHostPressureThresholds: HostPressureThresholds = {
  psiFullAvg10Enter: 10,
  psiFullAvg10HardEnter: 15,
  psiSomeAvg10Enter: 25,
  psiFullAvg60Enter: 5,
  psiFullAvg10Exit: 3,
  psiFullAvg10FastExit: 1,
  psiSomeAvg10Exit: 10,
  psiFullAvg60Exit: 2,
  memoryAvailableRatioEnter: 0.1,
  memoryAvailableRatioExit: 0.18,
  memoryAvailableWithSwapEnter: LowAvailableMemoryPercent / 100,
  memoryAvailableHighExit: 0.25,
  swapUsedRatioEnter: 0.5,
  swapUsedRatioExit: 0.35,
  externalCpuShareEnter: 0.5,
  externalCpuShareExit: 0.3,
  cpuPsiSomeAvg10Enter: 20,
  cpuPsiSomeAvg10Exit: 5,
  cpuPsiSomeAvg60Exit: 10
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

/** Parses `/proc/pressure/cpu`'s `some` line; `undefined` when unavailable or unparseable. */
export const parseCpuPsi = (text: string | undefined): PsiAverages | undefined =>
  parsePsiLine(text?.split('\n').find(line => line.startsWith('some ')))

/** Busy and total ticks of `/proc/stat`'s `cpu` line; iowait counts as idle, and guest time is already in user. */
export const parseProcStat = (text: string | undefined) => {
  const fields = text
    ?.split('\n')
    .find(line => line.startsWith('cpu '))
    ?.trim()
    .split(/\s+/u)
    .slice(1, 9)
    .map(Number)

  if (fields === undefined || fields.length < 5 || fields.some(field => !Number.isFinite(field))) return undefined
  const [, , , idle = 0, iowait = 0] = fields
  const totalTicks = fields.reduce((sum, field) => sum + field, 0)

  return { busyTicks: totalTicks - idle - iowait, totalTicks }
}

/** `usage_usec` of a cgroup v2 `cpu.stat`. */
export const parseCgroupCpuUsage = (text: string | undefined) => {
  const usage = text === undefined ? undefined : /^usage_usec (\d+)$/mu.exec(text)?.[1]

  return usage === undefined ? undefined : Number(usage)
}

/**
 * The memory a cgroup v2 holds, from its `memory.current` and `memory.stat`, less the cache the kernel can take back,
 * which `MemAvailable` counts as available too.
 */
export const cgroupMemoryInUse = (current: string | undefined, stat: string | undefined) => {
  if (current === undefined || !/^\d+$/u.test(current.trim()) || stat === undefined) return undefined
  const reclaimable = [...stat.matchAll(/^(?:active_file|inactive_file|slab_reclaimable) (\d+)$/gmu)]

  return Math.max(
    0,
    reclaimable.reduce((left, [, bytes]) => left - Number(bytes), Number(current))
  )
}

/** Linux reports `/proc/stat` in USER_HZ, 100 on every architecture it supports. */
const usecPerTick = 10_000

/** Reads a host memory and CPU pressure sample from `/proc` and the Runner slice's cgroup (Linux) or Node OS APIs. */
export const readHostPressureSample = (options?: {
  readonly platform?: NodeJS.Platform | undefined
  readonly read?: ((file: string) => string | undefined) | undefined
  /**
   * Finds the Runner's slice when its process runs outside it, and its containers' under a root Docker daemon; one
   * running in its slice finds that slice unnamed.
   */
  readonly runnerId?: string | undefined
}): HostPressureSample => {
  const platform = options?.platform ?? process.platform
  const read = options?.read ?? readText
  const linux = platform === 'linux'

  const memoryPsi = linux ? parseMemoryPsi(read('/proc/pressure/memory')) : undefined
  const procMemory = linux ? parseMeminfo(read('/proc/meminfo')) : undefined
  const cpuPsi = linux ? parseCpuPsi(read('/proc/pressure/cpu')) : undefined
  const slice = linux ? runnerSliceCgroup(read('/proc/self/cgroup'), options?.runnerId) : undefined
  const runnerUsec = slice === undefined ? undefined : parseCgroupCpuUsage(read(`/sys/fs/cgroup/${slice}/cpu.stat`))

  const containersUsec =
    runnerUsec === undefined || options?.runnerId === undefined
      ? undefined
      : parseCgroupCpuUsage(read(`/sys/fs/cgroup/${runnerSystemSliceCgroup(options.runnerId)}/cpu.stat`))

  const memoryIn = (cgroup: string) =>
    cgroupMemoryInUse(read(`/sys/fs/cgroup/${cgroup}/memory.current`), read(`/sys/fs/cgroup/${cgroup}/memory.stat`))

  const sliceMemory = slice === undefined ? undefined : memoryIn(slice)

  const containersMemory =
    sliceMemory === undefined || options?.runnerId === undefined
      ? undefined
      : memoryIn(runnerSystemSliceCgroup(options.runnerId))

  const host = runnerUsec === undefined ? undefined : parseProcStat(read('/proc/stat'))

  const memory: HostMemoryInfo = procMemory ?? {
    totalBytes: Math.max(1, totalmem()),
    availableBytes: Math.max(0, freemem()),
    swapTotalBytes: 0,
    swapFreeBytes: 0
  }

  return {
    memory,
    ...(sliceMemory === undefined ? undefined : { runnerMemoryBytes: sliceMemory + (containersMemory ?? 0) }),
    ...(memoryPsi === undefined ? undefined : { memoryPsi }),
    ...(cpuPsi === undefined ? undefined : { cpuPsi }),
    ...(host === undefined || runnerUsec === undefined
      ? undefined
      : { cpu: { ...host, runnerUsec, ...(containersUsec === undefined ? undefined : { containersUsec }) } })
  }
}

/**
 * The share of the host's CPU time between two samples that processes outside the Runner's slices used; none without
 * both samples' accounting, or when a counter went back, as when a slice was removed or recreated.
 */
export const externalCpuShare = (before: CpuAccounting | undefined, after: CpuAccounting | undefined) => {
  if (before === undefined || after === undefined) return undefined
  const total = after.totalTicks - before.totalTicks
  const busy = after.busyTicks - before.busyTicks
  const runner = (after.runnerUsec - before.runnerUsec) / usecPerTick
  const containers = ((after.containersUsec ?? 0) - (before.containersUsec ?? 0)) / usecPerTick

  if (total <= 0 || busy < 0 || runner < 0 || containers < 0) return undefined

  return Math.max(0, Math.min(1, (busy - runner - containers) / total))
}

const memoryAvailableRatio = (memory: HostMemoryInfo) =>
  memory.totalBytes > 0 ? Math.max(0, Math.min(1, memory.availableBytes / memory.totalBytes)) : 1

const swapUsedRatio = (memory: HostMemoryInfo) =>
  memory.swapTotalBytes > 0
    ? Math.max(0, Math.min(1, (memory.swapTotalBytes - memory.swapFreeBytes) / memory.swapTotalBytes))
    : 0

const formatPercent = (ratio: number) => `${Math.round(ratio * 100)}%`

const memoryReading = (sample: HostPressureSample) => {
  const psi = sample.memoryPsi
  const psiNote = psi === undefined ? '' : `, PSI some=${psi.some.avg10.toFixed(1)}% full=${psi.full.avg10.toFixed(1)}%`

  return `${formatPercent(memoryAvailableRatio(sample.memory))} RAM free${psiNote}`
}

const cpuReading = (snapshot: Pick<HostPressureSnapshot, 'sample' | 'externalCpuShare'>) => {
  const psi = snapshot.sample.cpuPsi
  const share = snapshot.externalCpuShare

  return [
    ...(share === undefined ? [] : [`other processes use ${formatPercent(share)} of the host CPU`]),
    ...(psi === undefined ? [] : [`CPU PSI some=${psi.avg10.toFixed(1)}%`])
  ].join(', ')
}

const toPercent = (value: number) => Math.round(Math.max(0, Math.min(100, value)) * 100) / 100

const hostPressureMeasurement = ({
  sample,
  externalCpuShare: share
}: Pick<HostPressureSnapshot, 'sample' | 'externalCpuShare'>): HostPressureMeasurement => ({
  ...(share === undefined ? undefined : { cpu: { otherProcessesPercent: toPercent(share * 100) } }),
  memory: { availablePercent: toPercent(memoryAvailableRatio(sample.memory) * 100) },
  ...(sample.cpuPsi === undefined || sample.memoryPsi === undefined
    ? undefined
    : {
        psi: {
          cpuSomeAvg10: toPercent(sample.cpuPsi.avg10),
          memorySomeAvg10: toPercent(sample.memoryPsi.some.avg10)
        }
      })
})

/**
 * Evaluates host memory and CPU pressure with enter/exit hysteresis so the Runner holds back work under saturation
 * without flapping. CPU pressure counts only contention the Runner did not cause: CPU time outside its slices,
 * corroborated by CPU PSI. Without the slice's accounting there is no CPU pressure, since the Runner cannot tell its
 * own load from anyone else's.
 */
export const evaluateHostPressure = (
  sample: HostPressureSample,
  previous: HostPressureState & {
    readonly sample?: HostPressureSample | undefined
    readonly externalCpuShare?: number | undefined
    readonly openedBy?: OpeningMeasurements | undefined
  } = {
    memorySaturated: false,
    cpuSaturated: false
  },
  overrides?: Partial<HostPressureThresholds>
): HostPressureSnapshot => {
  const t: HostPressureThresholds = { ...defaultHostPressureThresholds, ...overrides }
  const availRatio = memoryAvailableRatio(sample.memory)
  const swapRatio = swapUsedRatio(sample.memory)
  const psi = sample.memoryPsi

  const memoryHardEnter =
    availRatio <= t.memoryAvailableRatioEnter ||
    (availRatio <= t.memoryAvailableWithSwapEnter && swapRatio >= t.swapUsedRatioEnter) ||
    (psi !== undefined && psi.full.avg10 >= t.psiFullAvg10HardEnter)

  const memorySoftEnter =
    psi !== undefined &&
    (psi.full.avg10 >= t.psiFullAvg10Enter ||
      psi.some.avg10 >= t.psiSomeAvg10Enter ||
      psi.full.avg60 >= t.psiFullAvg60Enter)

  const memoryFastExit =
    availRatio >= t.memoryAvailableHighExit && (psi === undefined || psi.full.avg10 <= t.psiFullAvg10FastExit)

  const memoryExit =
    memoryFastExit ||
    ((psi === undefined ||
      (psi.full.avg10 <= t.psiFullAvg10Exit &&
        psi.some.avg10 <= t.psiSomeAvg10Exit &&
        psi.full.avg60 <= t.psiFullAvg60Exit)) &&
      availRatio >= t.memoryAvailableRatioExit &&
      (swapRatio <= t.swapUsedRatioExit || availRatio >= t.memoryAvailableHighExit))

  const previousSoft = previous.memoryThrottled === true
  const memorySaturated = previous.memorySaturated ? !memoryExit : memoryHardEnter

  const memoryThrottled = !memorySaturated && (previousSoft || previous.memorySaturated ? !memoryExit : memorySoftEnter)

  const memoryPressured = memorySaturated || memoryThrottled

  const cpuPsi = sample.cpuPsi
  const measuredShare = externalCpuShare(previous.sample?.cpu, sample.cpu)

  // A sample whose accounting went back measures nothing: a held CPU pressure keeps its last share until the next one.
  const share =
    measuredShare ?? (previous.cpuSaturated && sample.cpu !== undefined ? previous.externalCpuShare : undefined)

  const cpuPsiCleared =
    cpuPsi !== undefined && cpuPsi.avg10 <= t.cpuPsiSomeAvg10Exit && cpuPsi.avg60 <= t.cpuPsiSomeAvg60Exit

  const cpuEnter =
    share !== undefined &&
    share >= t.externalCpuShareEnter &&
    (cpuPsi === undefined || cpuPsi.avg10 >= t.cpuPsiSomeAvg10Enter)

  const cpuExit =
    share === undefined
      ? sample.cpu === undefined || cpuPsi === undefined || cpuPsiCleared
      : share <= t.externalCpuShareExit || cpuPsiCleared

  const cpuSaturated = previous.cpuSaturated ? !cpuExit : cpuEnter

  const reasons: HostPressureReason[] = [
    ...(memoryPressured ? (['memory_pressure'] as const) : []),
    ...(cpuSaturated ? (['host_overloaded'] as const) : [])
  ]

  const reading = { sample, externalCpuShare: share }

  const measurement = hostPressureMeasurement(reading)

  const openedBy = Object.fromEntries(
    reasons.map(reason => [reason, previous.openedBy?.[reason] ?? measurement])
  ) satisfies OpeningMeasurements

  const details = [
    ...(memoryPressured ? [`memory_pressure (${memoryReading(sample)})`] : []),
    ...(cpuSaturated ? [`host_overloaded (${cpuReading(reading)})`] : [])
  ]

  return {
    memorySaturated,
    memoryThrottled,
    cpuSaturated,
    paused: reasons.length > 0,
    reasons,
    ...(details.length === 0 ? undefined : { summary: details.join('; ') }),
    sample,
    openedBy,
    ...(share === undefined ? undefined : { externalCpuShare: share })
  }
}

/**
 * What the Runner holds back under host pressure. Memory pressure holds all queued compute work and every new claim but
 * one for deploys, as `holdsClaim` says.
 * Contention from other processes for the CPU runs compute work one at a time; it never holds `io` work, which mostly
 * waits on something else.
 */
export type HostThrottle = {
  readonly holdsWork: boolean
  /** How much compute work it starts at once now; at most its compute concurrency. */
  readonly computeConcurrency: number
}

export const hostThrottle = (state: HostPressureState, computeConcurrency: number): HostThrottle => ({
  holdsWork: state.memorySaturated,
  computeConcurrency: state.memorySaturated
    ? 0
    : state.memoryThrottled === true
      ? Math.min(computeConcurrency, 1)
      : state.cpuSaturated
        ? computeSlotsUnderCpuContention(computeConcurrency)
        : computeConcurrency
})

/**
 * Whether the Runner sends no claim that asks for `options` now. Memory pressure holds every claim but one for deploys:
 * a deploy mostly waits on another machine, while the Builds that cause the pressure can run for hours.
 */
export const holdsClaim = (
  runner: { readonly claiming: boolean; readonly diskLow: boolean; readonly memorySaturated: boolean },
  options: { readonly deployOnly?: boolean } = {}
) => !runner.claiming || runner.diskLow || (runner.memorySaturated && options.deployOnly !== true)

/** The throttle lets more work start than it did: held work and idle slots should look again now. */
export const throttleEased = (previous: HostThrottle, current: HostThrottle) =>
  (previous.holdsWork && !current.holdsWork) || current.computeConcurrency > previous.computeConcurrency

const computeAtOnce = (now: number, configured: number) =>
  now === configured ? `compute work ${now} at a time` : `compute work ${now} at a time instead of ${configured}`

const openingMeasurement = ({ openedBy }: HostPressureSnapshot, reason: HostPressureReason) => {
  const measurement = openedBy[reason]

  return measurement === undefined ? undefined : { measurement }
}

/** Runner Problems surfaced in heartbeats while host memory or CPU pressure holds work back, each with its reading and what opened it. */
export const hostPressureProblems = (
  snapshot: HostPressureSnapshot,
  computeConcurrency = 1
): readonly RunnerProblemReport[] => {
  const problems: RunnerProblemReport[] = []

  if (snapshot.memorySaturated) {
    const reading = memoryReading(snapshot.sample)

    problems.push({
      code: 'memory_pressure',
      message: `The host is under memory pressure (${reading}); until memory recovers, the Runner claims only deploys to targets that name it and starts no queued verification.`,
      fix: 'Wait for in-flight work to finish, lower the io or compute concurrency of this Runner, or free memory on the host.',
      reading,
      ...openingMeasurement(snapshot, 'memory_pressure')
    })
  } else if (snapshot.memoryThrottled === true) {
    const reading = memoryReading(snapshot.sample)

    problems.push({
      code: 'memory_pressure',
      message: `The host is under moderate memory pressure (${reading}); the Runner runs ${computeAtOnce(hostThrottle(snapshot, computeConcurrency).computeConcurrency, computeConcurrency)} until memory recovers.`,
      fix: 'Wait for in-flight work to finish, lower the io or compute concurrency of this Runner, or free memory on the host.',
      reading,
      ...openingMeasurement(snapshot, 'memory_pressure')
    })
  }

  if (snapshot.cpuSaturated) {
    const reading = cpuReading(snapshot)

    problems.push({
      code: 'host_overloaded',
      message: `Processes outside the Runner contend for the host CPU (${reading}); ${snapshot.memorySaturated ? 'the Runner still starts io work, such as agent Steps, once memory recovers' : `the Runner runs ${computeAtOnce(hostThrottle(snapshot, computeConcurrency).computeConcurrency, computeConcurrency)} until they ease, and still starts io work, such as agent Steps`}.`,
      fix: 'Stop or lower the competing workloads on the host, or wait for them to finish.',
      reading,
      ...openingMeasurement(snapshot, 'host_overloaded')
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
