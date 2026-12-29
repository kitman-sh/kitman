// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads /proc and cgroup files synchronously in a single pass without per-PID Effect fibers
import { readdirSync, readFileSync } from 'node:fs'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { TreeEvidence } from '@kitman/core'
import { runCommand, totalCpuTime, type CpuTime, type StallWatch } from './command'

/** How long any check may go without output or CPU time before it is taken as stalled. */
export const checkStallFloor = Duration.minutes(10)

/** One check of one repository, as its history is kept. */
export type HistoricCheck = { readonly repository: string; readonly name: string; readonly command: string }

/** How long a Runner has seen each check take since it started, and so how long one may make no progress. */
export type CheckHistory = {
  /**
   * How long `check` may make no progress: as long as its longest run that ended took, since a check that once ran
   * that long may sit that long on one quiet step, and never less than the floor.
   */
  readonly stallBound: (check: HistoricCheck) => Effect.Effect<Duration.Duration>
  readonly ran: (check: HistoricCheck, took: Duration.Duration) => Effect.Effect<void>
}

const historyKey = (check: HistoricCheck) => JSON.stringify([check.repository, check.name, check.command])

export const makeCheckHistory = (options?: { readonly floor?: Duration.Input }): CheckHistory => {
  const floor = Duration.fromInputUnsafe(options?.floor ?? checkStallFloor)
  const longest = new Map<string, Duration.Duration>()

  return {
    stallBound: check => Effect.sync(() => Duration.max(floor, longest.get(historyKey(check)) ?? floor)),
    ran: (check, took) =>
      Effect.sync(() => {
        const key = historyKey(check)
        const before = longest.get(key)

        if (before === undefined || Duration.isGreaterThan(took, before)) longest.set(key, took)
      })
  }
}

/** A check made no progress for `after`, so the Runner ended it: its Runner's failure, which another run may not meet. */
export class CheckStalled extends Data.TaggedError('CheckStalled')<{
  readonly check: string
  readonly after: Duration.Duration
  /** What the verification's other checks came to before it, by tree. */
  readonly finished?: readonly TreeEvidence[]
}> {
  override get message() {
    return `${this.check} made no progress, with no output and no CPU time, for ${Duration.format(this.after)}. The Runner ended it as an infrastructure failure.`
  }
}

type ProcessCpu = { readonly ppid: number; readonly used: number }

/** The CPU time `pid` and its descendants in `table` have used. */
const treeCpuTime = (table: ReadonlyMap<number, ProcessCpu>, pid: number) => {
  if (!table.has(pid)) return undefined

  const children = new Map<number, number[]>()

  for (const [child, { ppid }] of table) children.set(ppid, [...(children.get(ppid) ?? []), child])

  let used = 0
  const pending = [pid]

  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    used += table.get(next)?.used ?? 0
    pending.push(...(children.get(next) ?? []))
  }

  return used
}

/** The parent and CPU ticks `/proc/<pid>/stat` gives, its own and its reaped children's. */
const procStat = (pid: string): ProcessCpu | undefined => {
  let stat: string

  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  } catch {
    return undefined
  }

  // The command name, in parentheses, may hold any character; fields after it start at the state.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  const field = (index: number) => Number(fields[index])

  return { ppid: field(1), used: field(11) + field(12) + field(13) + field(14) }
}

const procTable = () => {
  const table = new Map<number, ProcessCpu>()

  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    const stat = procStat(entry)

    if (stat !== undefined) table.set(Number(entry), stat)
  }

  return table
}

/** Seconds of a `ps` CPU time, `[[dd-]hh:]mm:ss[.ss]`. */
export const psCpuSeconds = (time: string) => {
  const [days, clock] = time.includes('-') ? time.split('-', 2) : ['0', time]
  const parts = (clock ?? '').split(':').map(Number)
  const seconds = parts.reduce((total, part) => total * 60 + part, 0) + Number(days) * 86_400

  return Number.isFinite(seconds) ? seconds : undefined
}

/** The rows of `ps -A -o pid=,ppid=,time=`. */
export const psCpuTable = (output: string) => {
  const table = new Map<number, ProcessCpu>()

  for (const line of output.split('\n')) {
    const [pid, ppid, time] = line.trim().split(/\s+/)
    const used = time === undefined ? undefined : psCpuSeconds(time)

    if (pid !== undefined && ppid !== undefined && used !== undefined)
      table.set(Number(pid), { ppid: Number(ppid), used })
  }

  return table
}

/**
 * The CPU time `pid` and its descendants have used, read from `/proc` on Linux, where it counts those that exited once
 * reaped, and from `ps` elsewhere; `undefined` when `pid` has gone or neither can be read.
 */
export const processTreeCpuTime = (
  pid: number
): Effect.Effect<number | undefined, never, ChildProcessSpawner.ChildProcessSpawner> =>
  process.platform === 'linux'
    ? Effect.sync(() => {
        try {
          return treeCpuTime(procTable(), pid)
        } catch {
          return undefined
        }
      })
    : runCommand('ps', ['-A', '-o', 'pid=,ppid=,time='], { timeout: '30 seconds' }).pipe(
        Effect.map(output => treeCpuTime(psCpuTable(output), pid)),
        Effect.orElseSucceed(() => undefined)
      )

/** Microseconds of CPU time the cgroup of `pid` has used, from cgroup v2's `cpu.stat` or v1's `cpuacct.usage`. */
export const cgroupCpuTime = (pid: number): number | undefined => {
  let memberships: string

  try {
    memberships = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
  } catch {
    return undefined
  }

  const read = (path: string) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  }

  for (const line of memberships.split('\n')) {
    const [, controllers, path] = line.split(':', 3)

    if (controllers === undefined || path === undefined) continue

    if (controllers === '') {
      const usage = read(`/sys/fs/cgroup${path}/cpu.stat`)?.match(/^usage_usec (\d+)$/m)?.[1]

      if (usage !== undefined) return Number(usage)
    } else if (controllers.split(',').includes('cpuacct')) {
      const nanos = read(`/sys/fs/cgroup/${controllers}${path}/cpuacct.usage`)

      if (nanos !== undefined && /^\d+\s*$/.test(nanos)) return Number(nanos) / 1000
    }
  }

  return undefined
}

/**
 * The CPU time a Docker container's processes have used, from its cgroup on this host; `undefined` off Linux, where
 * Docker runs its containers in a virtual machine, or when the container has gone.
 */
export const dockerContainerCpuTime = (
  container: string
): Effect.Effect<number | undefined, never, ChildProcessSpawner.ChildProcessSpawner> =>
  process.platform !== 'linux'
    ? Effect.undefined
    : runCommand('docker', ['inspect', '--format', '{{.State.Pid}}', container], { timeout: '30 seconds' }).pipe(
        Effect.map(output => {
          const pid = Number(output.trim())

          return Number.isInteger(pid) && pid > 0 ? cgroupCpuTime(pid) : undefined
        }),
        Effect.orElseSucceed(() => undefined)
      )

/** How long a command may make no progress, and what CPU time its work uses outside its own processes. */
export type StallBound = {
  readonly after: Duration.Input
  readonly every?: Duration.Input
  /** Such as a Docker daemon's containers, which a pipeline check drives. */
  readonly outsideCpuTime?: CpuTime
}

/** Watches a command for `bound`, its own processes' CPU time read by `own`. */
export const stallWatch = (bound: StallBound, own: (pid: number) => CpuTime): StallWatch => ({
  after: bound.after,
  ...(bound.every === undefined ? undefined : { every: bound.every }),
  cpuTime: pid => totalCpuTime(bound.outsideCpuTime === undefined ? [own(pid)] : [own(pid), bound.outsideCpuTime])
})
