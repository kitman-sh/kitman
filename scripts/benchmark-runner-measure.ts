import type { RunnerSettings } from '@kitman/core'

/** USER_HZ, the unit of /proc/stat and /proc/<pid>/stat, which Linux fixes at 100 for user space. */
const ticksPerSecond = 100

export const pinnedCommit = '78ea2ffc2c26017b59fd23861660d22c1d9c33cb'

export type RunnerFlags = {
  readonly verifications: number
  readonly steps: number
  /** A count of CPUs from the first online one, or a cpuset list, that the Runner and what it starts may use. */
  readonly cpus?: string
  readonly checks: readonly string[]
  readonly commit: string
  readonly sampleEverySeconds: number
  readonly beforeSeconds: number
  readonly sessionMib: number
  readonly harnessEverySeconds: number
  /** The Runner's concurrency: its slots and each check's thread budget; one slot per Work Unit without it. */
  readonly concurrency?: number
  readonly verificationConcurrency: RunnerSettings['verificationConcurrency']
}

type WholeNumberFlag =
  | 'verifications'
  | 'steps'
  | 'sampleEverySeconds'
  | 'beforeSeconds'
  | 'sessionMib'
  | 'harnessEverySeconds'
  | 'concurrency'

/** The batch's length is its Verifications', so it needs one. */
const wholeNumbers = new Map<string, readonly [WholeNumberFlag, number]>([
  ['--verifications', ['verifications', 1]],
  ['--steps', ['steps', 0]],
  ['--sample-every', ['sampleEverySeconds', 1]],
  ['--before', ['beforeSeconds', 0]],
  ['--session-mib', ['sessionMib', 0]],
  ['--harness-every', ['harnessEverySeconds', 1]],
  ['--concurrency', ['concurrency', 1]]
])

const defaultFlags: RunnerFlags = {
  verifications: 8,
  steps: 8,
  checks: ['typecheck', 'lint', 'test'],
  commit: pinnedCommit,
  sampleEverySeconds: 10,
  beforeSeconds: 15,
  sessionMib: 8,
  harnessEverySeconds: 10,
  verificationConcurrency: 'auto'
}

const scriptName = /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/

/** Checked as text, since Number rounds a long fraction to a whole number. */
const wholeNumber = (text: string) => (/^\d+$/u.test(text) ? Number(text) : Number.NaN)

export const takeNext = <Unit extends { readonly kind: string }>(queue: Unit[], takesVerifications: boolean) => {
  const at = takesVerifications ? 0 : queue.findIndex(unit => unit.kind !== 'verification')

  return at === -1 ? undefined : queue.splice(at, 1)[0]
}

/** The `checks` that are not among a package.json's `scripts`. */
export const missingScripts = (scripts: readonly string[], checks: readonly string[]) =>
  checks.filter(check => !scripts.includes(check))

export const runnerFlags = (argv: readonly string[]): RunnerFlags | { readonly error: string } => {
  const flags = { ...defaultFlags }

  for (let at = 0; at < argv.length; at += 2) {
    const flag = argv[at] ?? ''
    const value = argv[at + 1]
    const whole = wholeNumbers.get(flag)

    if (whole === undefined && !['--cpus', '--checks', '--commit', '--verification-concurrency'].includes(flag))
      return { error: `Unknown flag ${flag}` }

    if (value === undefined) return { error: `${flag} takes a value` }

    if (whole !== undefined) {
      const [key, min] = whole
      const parsed = wholeNumber(value)

      if (!Number.isSafeInteger(parsed) || parsed < min) return { error: `${flag} takes a whole number from ${min}` }
      Object.assign(flags, { [key]: parsed })
    } else if (flag === '--verification-concurrency') {
      const parsed = wholeNumber(value)

      if (value !== 'auto' && (!Number.isSafeInteger(parsed) || parsed < 1))
        return { error: '--verification-concurrency takes auto or a whole number from 1' }
      Object.assign(flags, { verificationConcurrency: value === 'auto' ? 'auto' : parsed })
    } else if (flag === '--cpus') Object.assign(flags, { cpus: value })
    else if (flag === '--checks') {
      const checks = value.split(',').filter(check => check !== '')

      if (checks.length === 0) return { error: '--checks takes at least one check' }

      if (!checks.every(check => scriptName.test(check)))
        return { error: '--checks takes the names of package.json scripts' }
      Object.assign(flags, { checks })
    } else Object.assign(flags, { commit: value })
  }

  // StepAttempts hold their slots until the last Verification ends.
  if (flags.concurrency !== undefined && flags.steps >= flags.concurrency)
    return { error: '--concurrency must exceed --steps, or the StepAttempts take every slot and no Verification runs' }

  return flags
}

/** Linux's highest CPU id, at its largest NR_CPUS. */
const maxCpuId = 8191

/** The CPU ids of a kernel cpu list such as `0-3,8`; undefined for anything else. */
export const cpuIds = (list: string): readonly number[] | undefined => {
  const trimmed = list.trim()

  if (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(trimmed)) return undefined

  const ids = new Set<number>()

  for (const range of trimmed.split(',')) {
    const [from = 0, to = from] = range.split('-').map(Number)

    if (to < from || to > maxCpuId) return undefined

    for (let id = from; id <= to; id += 1) ids.add(id)
  }

  return [...ids].sort((left, right) => left - right)
}

export const cpuList = (ids: readonly number[]) => {
  const ranges: string[] = []
  let start = ids[0]

  for (let at = 0; at < ids.length; at += 1) {
    const id = ids[at] ?? 0
    const next = ids[at + 1]

    if (next === id + 1) continue
    ranges.push(start === id ? String(id) : `${start}-${id}`)
    start = next
  }

  return ranges.join(',')
}

/** The online CPUs `--cpus` names: a count takes the first ones. Undefined when the machine cannot give them. */
export const allowedCpus = (spec: string, online: readonly number[]) => {
  if (/^\d+$/.test(spec)) {
    const count = Number(spec)

    return count >= 1 && count <= online.length ? online.slice(0, count) : undefined
  }

  const ids = cpuIds(spec)

  return ids !== undefined && ids.every(id => online.includes(id)) ? ids : undefined
}

export const cgroupUsageSeconds = (cpuStat: string) => {
  const usage = /^usage_usec (\d+)$/m.exec(cpuStat)?.[1]

  return usage === undefined ? undefined : Number(usage) / 1_000_000
}

export type LoadAverage = { readonly one: number; readonly five: number; readonly fifteen: number }

export const loadAverage = (loadavg: string): LoadAverage | undefined => {
  const [one, five, fifteen] = loadavg.trim().split(/\s+/).map(Number)

  return [one, five, fifteen].every(value => value !== undefined && Number.isFinite(value))
    ? { one: one ?? 0, five: five ?? 0, fifteen: fifteen ?? 0 }
    : undefined
}

/** CPU seconds the whole machine spent busy, from the first line of /proc/stat. */
export const machineBusySeconds = (procStat: string) => {
  const [label, ...fields] = (procStat.split('\n')[0] ?? '').trim().split(/\s+/)
  const [user, nice, system, , , irq, softirq, steal] = fields.map(Number)
  const busy = [user, nice, system, irq, softirq, steal]

  return label === 'cpu' && busy.every(value => value !== undefined && Number.isFinite(value))
    ? busy.reduce<number>((sum, value) => sum + (value ?? 0), 0) / ticksPerSecond
    : undefined
}

export const processSeconds = (stat: string) => {
  const command = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'))
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  const [utime = 0, stime = 0, startTicks = 0] = [fields[11], fields[12], fields[19]].map(Number)

  return { command, seconds: (utime + stime) / ticksPerSecond, started: startTicks }
}

/** Processes by pid and start time, so a reused pid is a new process. */
export type ProcessSeconds = ReadonlyMap<string, { readonly command: string; readonly seconds: number }>

export const processKey = (pid: number, started: number) => `${pid}@${started}`

/** The `count` processes that spent the most CPU between two reads; a process that started between them counts whole. */
export const topConsumers = (before: ProcessSeconds, after: ProcessSeconds, count: number) =>
  [...after]
    .flatMap(([key, { command, seconds }]) => {
      const spent = seconds - (before.get(key)?.seconds ?? 0)

      return spent > 0 ? [{ pid: Number(key.split('@')[0]), command, seconds: spent }] : []
    })
    .sort((left, right) => right.seconds - left.seconds)
    .slice(0, count)

export type LoadSample = { readonly atSeconds: number; readonly load: LoadAverage; readonly busyCores: number }

export const loadLines = (samples: readonly LoadSample[]) => [
  `${'at_s'.padStart(7)}${'load_1'.padStart(9)}${'load_5'.padStart(9)}${'load_15'.padStart(9)}${'busy_cores'.padStart(12)}`,
  ...samples.map(
    sample =>
      `${String(Math.round(sample.atSeconds)).padStart(7)}${sample.load.one.toFixed(2).padStart(9)}${sample.load.five
        .toFixed(2)
        .padStart(9)}${sample.load.fifteen.toFixed(2).padStart(9)}${sample.busyCores.toFixed(2).padStart(12)}`
  )
]

export type LayerSeconds = {
  readonly checks: number
  readonly runner: number
  readonly agents: number
  readonly machine: number
}

export const layerLines = (layers: LayerSeconds, wallSeconds: number) => {
  const measured = layers.checks + layers.runner + layers.agents

  const rows: readonly (readonly [string, number])[] = [
    ['checks', layers.checks],
    ['runner', layers.runner],
    ['fake harnesses', layers.agents],
    // Docker's daemon and every container, the checks' Postgres included, are in other.
    ['other on the machine', Math.max(0, layers.machine - measured)],
    ['machine', layers.machine]
  ]

  const share = (seconds: number) => (layers.machine > 0 ? (100 * seconds) / layers.machine : 0)

  return [
    `${'layer'.padEnd(24)}${'cpu_s'.padStart(11)}${'share'.padStart(7)}${'avg_cores'.padStart(11)}`,
    ...rows.map(
      ([name, seconds]) =>
        `${name.padEnd(24)}${seconds.toFixed(1).padStart(11)}${`${share(seconds).toFixed(1)}%`.padStart(7)}${(wallSeconds >
        0
          ? seconds / wallSeconds
          : 0
        )
          .toFixed(2)
          .padStart(11)}`
    )
  ]
}

/** Text another process controls, with what could steer a terminal replaced. */
export const printable = (text: string, limit = 120) => text.replaceAll(/[^\x20-\x7e]/g, '?').slice(0, limit)

/** What each command spent, from each of its processes' CPU seconds when first and last seen in the batch. */
export const consumersByCommand = (
  processes: readonly { readonly command: string; readonly from: number; readonly to: number }[],
  count: number
) => {
  const byCommand = new Map<string, { seconds: number; processes: number }>()

  for (const { command, from, to } of processes) {
    if (to <= from) continue
    const sum = byCommand.get(command) ?? { seconds: 0, processes: 0 }
    byCommand.set(command, { seconds: sum.seconds + to - from, processes: sum.processes + 1 })
  }

  return [...byCommand]
    .map(([command, sum]) => ({ command, ...sum }))
    .sort((left, right) => right.seconds - left.seconds)
    .slice(0, count)
}

const colour = new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, 'g')

/**
 * The failed tests a check's evidence names, at most `limit`; without them, the lines of its output that name a
 * failure, then its last two lines, which hold the summary.
 */
export const failureLines = (
  check: { readonly outputTail: string; readonly tests?: { readonly failedTests?: readonly string[] } },
  limit = 12
) => {
  const named = check.tests?.failedTests ?? []

  if (named.length > 0)
    return [
      ...named.slice(0, limit).map(test => printable(test, 300)),
      ...(named.length > limit ? [`and ${named.length - limit} more failed tests`] : [])
    ]

  const lines = check.outputTail
    .replaceAll(colour, '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')

  const failed = lines.filter(line => /\bFAIL\b|\(fail\)|✗|×/.test(line)).slice(0, limit)

  return [...new Set([...failed, ...lines.slice(-2)].map(line => printable(line, 300)))]
}

export type VerificationResult = {
  readonly id: string
  readonly outcome?: {
    readonly status: string
    readonly failureSummary?: string | undefined
    readonly checks?: readonly string[]
  }
}

export type StepLife = {
  readonly id: string
  /** Seconds into the batch its Harness had written its session; absent when it never did. */
  readonly readyAt?: number
  /** Seconds into the batch its Harness exited or its StepAttempt ended. */
  readonly endedAt?: number
  readonly endedBecause?: string
}

/** Whether a StepAttempt's Harness was live from inside the window until the last Verification finished. */
export const liveThroughout = (step: StepLife, windowSeconds: number) =>
  step.readyAt !== undefined &&
  step.readyAt <= windowSeconds &&
  (step.endedAt === undefined || step.endedAt >= windowSeconds)

/**
 * Why the batch does not measure the workload it asked for: a Verification that did not run every requested check,
 * or a StepAttempt whose Harness was not live from its start until the last Verification finished. A check that ran
 * and failed is a measurement, not a problem.
 */
export const sampleProblems = (input: {
  readonly checks: readonly string[]
  readonly verifications: readonly VerificationResult[]
  readonly steps: readonly StepLife[]
  readonly windowSeconds: number
}) => [
  ...input.verifications.flatMap(({ id, outcome }) => {
    if (outcome === undefined) return [`${id} ended without an outcome`]

    if (outcome.status !== 'completed')
      return [
        `${id} ${outcome.status} before its checks ran${outcome.failureSummary === undefined ? '' : `: ${printable(outcome.failureSummary, 300)}`}`
      ]

    const missing = input.checks.filter(check => !(outcome.checks ?? []).includes(check))

    return missing.length === 0 ? [] : [`${id} did not run ${missing.join(', ')}`]
  }),
  ...input.steps.flatMap(step => {
    if (step.readyAt === undefined)
      return [`${step.id}'s Harness never started${step.endedBecause === undefined ? '' : `: ${step.endedBecause}`}`]

    if (step.readyAt > input.windowSeconds)
      return [`${step.id} became ready at ${step.readyAt.toFixed(0)} s, after the last Verification`]

    return step.endedAt !== undefined && step.endedAt < input.windowSeconds
      ? [
          `${step.id} ended at ${step.endedAt.toFixed(0)} s, before the last Verification${step.endedBecause === undefined ? '' : `: ${step.endedBecause}`}`
        ]
      : []
  })
]
