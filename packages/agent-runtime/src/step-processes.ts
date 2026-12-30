// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads /proc synchronously in a single pass without per-PID Effect fibers
import { readdirSync, readFileSync } from 'node:fs'
import type { RunnerExecutionBackend, RunnerProblemReport } from '@kitman/core'
import type { ResourcePool } from '@kitman/core/resource-class'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import type * as Scope from 'effect/Scope'
import { ChildProcessSpawner } from 'effect/process'
import { psCpuSeconds } from './check-stall'
import { runCommand } from './command'
import { optionalEnv } from './env'
import { cpuWeight, stepMemoryLimit, type StepMemoryLimit } from './resource-budget'
import { runnerSliceName } from './runner-slice'
import {
  dockerStepContainers,
  stepAttemptDockerLabel,
  stepRunnerDockerLabel,
  type StepContainers
} from './step-containers'
import { inheritedEnvironment } from './srt-sandbox'
import { stepHerdrCoreEnvironment, stepHerdrCores, type StepHerdrCores } from './step-herdr-core'

/**
 * Lists, `:`-separated and innermost last, the StepAttempts that started a process. Every process an agent starts
 * inherits it, even one that left the terminal's process group or session, so it finds what a terminal's kill leaves
 * behind. A Runner that runs inside a Step keeps the outer attempts, so the outer Step's end stops its agents too.
 */
export const stepAttemptVariable = 'KITMAN_STEP_ATTEMPT'

/** Lists the Runners whose StepAttempts started a process, as `KITMAN_STEP_ATTEMPT` does, for what a crashed Runner left. */
export const stepRunnerVariable = 'KITMAN_STEP_RUNNER'

/**
 * Lists, as `KITMAN_STEP_ATTEMPT` does, the Work Units and the checks that started a process, so the end of either finds
 * it. Not `KITMAN_STEP_ATTEMPT`, which tells `kitman verify` it runs inside an agent Step.
 */
export const workUnitVariable = 'KITMAN_WORK_UNIT'

const listSeparator = ':'

const listing = (outer: string | undefined, id: string) => {
  const ids = (outer ?? '').split(listSeparator).filter(candidate => candidate !== '' && candidate !== id)

  return [...ids, id].join(listSeparator)
}

/** What a StepAttempt's terminal is given so its processes can be found, and its herdr-core stopped, once it ends. */
export const stepProcessEnvironment = (
  runnerId: string,
  attemptId: string,
  outer: Readonly<Record<string, string | undefined>> = process.env
) => ({
  [stepRunnerVariable]: listing(outer[stepRunnerVariable], runnerId),
  [stepAttemptVariable]: listing(outer[stepAttemptVariable], attemptId),
  ...stepHerdrCoreEnvironment(runnerId, attemptId)
})

/**
 * What a Work Unit's command is given so its processes can be found, and its herdr-core stopped, once the Work Unit, or
 * its check, ends.
 */
export const workUnitProcessEnvironment = (
  runnerId: string,
  workUnitId: string,
  outer: Readonly<Record<string, string | undefined>> = process.env
) => ({
  [workUnitVariable]: listing(outer[workUnitVariable], workUnitId),
  ...stepHerdrCoreEnvironment(runnerId, workUnitId)
})

/** The Work Unit a StepAttempt's Surfaces run as: not its own, whose processes are stopped as soon as its agent ends. */
export const surfacesWorkUnitId = (attemptId: string) => `${attemptId}-surfaces`

/** What a StepAttempt's Surfaces are given so their processes can be found once it ends, or its Runner starts again. */
export const surfaceProcessEnvironment = (
  runnerId: string,
  attemptId: string,
  outer: Readonly<Record<string, string | undefined>> = process.env
) => ({
  [stepRunnerVariable]: listing(outer[stepRunnerVariable], runnerId),
  ...workUnitProcessEnvironment(runnerId, surfacesWorkUnitId(attemptId), outer)
})

const lists = (value: string, id: string) => value.split(listSeparator).includes(id)

export type StepProcess = { readonly pid: number; readonly command: string }

/** A variable whose `:`-separated value lists `value`. */
type Marker = { readonly name: string; readonly value: string }

/** The host's processes, as far as this user may see and signal them. */
export type ProcessTable = {
  /** The processes whose environment variable `name` lists `value`. */
  readonly marked: (marker: Marker) => Effect.Effect<readonly StepProcess[]>
  /** The processes whose environment matches any of `markers`, inspected in a single pass when supported. */
  readonly markedAny?: (markers: readonly Marker[]) => Effect.Effect<readonly StepProcess[]>
  /** Sends `signal`; a process that is gone or not ours is no error. */
  readonly signal: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => Effect.Effect<void>
  /** Whether `pid` still runs; a zombie holds nothing and does not. */
  readonly alive: (pid: number) => Effect.Effect<boolean>
  /** When each of `pids` started, in epoch milliseconds, without those that are gone. */
  readonly startTimes: (pids: readonly number[]) => Effect.Effect<ReadonlyMap<number, number>>
}

export type StartedProcess = {
  readonly command: string
  /** In epoch milliseconds. */
  readonly startedAt: number
}

/** Where to look for the commands an attempt's agent started, and which of them its Harness runs for itself. */
export type AgentCommandSearch = {
  /** Executables the Harness leaves running for itself after the agent's first tool call, by name. */
  readonly harnessDaemons: readonly string[]
  /** The processes of the attempt's container, which this host's process table may not show. */
  readonly inContainer?: Effect.Effect<readonly StartedProcess[]>
}

/**
 * Whether a command an attempt's agent started still runs, given a time before the agent's first tool call, by which its
 * Harness and MCP servers had started. Each look remembers which commands those are, so one that exits and is started
 * again is still told from the agent's.
 */
export type AgentCommandWatch = (startedAfter: number) => Effect.Effect<boolean>

const signalProcess = (pid: number, signal: 'SIGTERM' | 'SIGKILL') =>
  Effect.ignore(Effect.try(() => process.kill(pid, signal)))

/** Whether `pid` can be signalled, a zombie too. EPERM means it runs, as someone else's. */
export const signalled = (pid: number) =>
  Effect.try(() => process.kill(pid, 0)).pipe(
    Effect.as(true),
    Effect.catch(error => Effect.succeed(Predicate.hasProperty(error.cause, 'code') && error.cause.code === 'EPERM'))
  )

const procCommand = (fs: FileSystem.FileSystem, pid: number) =>
  Effect.map(fs.readFile(`/proc/${pid}/cmdline`).pipe(Effect.orElseSucceed(() => new Uint8Array())), commandLine)

const procChunkSize = 128

const readProcFileSync = (path: string): Buffer | undefined => {
  try {
    return readFileSync(path)
  } catch {
    return undefined
  }
}

const readProcEntriesSync = (): readonly string[] => {
  try {
    return readdirSync('/proc')
  } catch {
    return []
  }
}

/** How the search reads `/proc`: its entries, and a file's bytes unless it is gone or not this user's to read. */
export type ProcFiles = {
  readonly entries: () => readonly string[]
  readonly read: (path: string) => Uint8Array | undefined
}

const hostProcFiles: ProcFiles = { entries: readProcEntriesSync, read: readProcFileSync }

/** The looks at a process that is still starting, and the wait before each. */
const startingLooks = 10

const startingWaitMs = 10

const startingWait = Effect.callback<void>(resume => {
  // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- the process starts in real time, whatever clock the Effect runs on
  const timer = setTimeout(() => resume(Effect.void), startingWaitMs)

  return Effect.sync(() => clearTimeout(timer))
})

/** Linux gives times in `/proc` in USER_HZ, 100 on every architecture it supports. */
const userHz = 100

/** The fields of a `/proc/<pid>/stat` after its command, which is in parentheses and may hold any character. */
const fieldsOf = (stat: string) => stat.slice(stat.lastIndexOf(')') + 2).split(' ')

const statFields = (stat: Uint8Array | undefined) =>
  stat === undefined ? undefined : fieldsOf(new TextDecoder().decode(stat))

/** When the process of a `/proc/<pid>/stat` started, in epoch milliseconds, on a host up for `uptime` seconds at `now`. */
export const procStartedAt = (stat: string, uptime: number, now: number) => {
  const startedAt = now - (uptime - Number(fieldsOf(stat)[19]) / userHz) * 1000

  return Number.isFinite(startedAt) ? startedAt : undefined
}

/** `PF_KTHREAD`, in the flags `/proc/<pid>/stat` gives. */
const kernelThreadFlag = 0x00200000

/** The processes of `files` whose environment matches any of `markers`. */
export const scanProcMarked = (files: ProcFiles, markers: readonly Marker[]): Effect.Effect<readonly StepProcess[]> =>
  Effect.gen(function* () {
    if (markers.length === 0) return []

    const compiled = markers.map(marker => {
      const prefix = `${marker.name}=`

      return { prefix, prefixBytes: Buffer.from(prefix), value: marker.value }
    })

    const found: StepProcess[] = []

    const statOf = (pid: string) => statFields(files.read(`/proc/${pid}/stat`))

    const ended = (stat: readonly string[] | undefined) => stat !== undefined && /^[ZX]/.test(stat[0] ?? '')

    /**
     * Whether its `exec` is under way: Linux sets `start_code` only after the environment, and the command line before it.
     * Zombies and kernel threads show none either.
     */
    const isStarting = (pid: string) => {
      const stat = statOf(pid)

      return stat !== undefined && stat[23] === '0' && !ended(stat) && (Number(stat[6]) & kernelThreadFlag) === 0
    }

    /** Adds the process if a marker matches; whether it is still starting, so its environment cannot be read yet. */
    const inspect = (pid: string) => {
      let environ = files.read(`/proc/${pid}/environ`)

      // Linux shows an empty environment during an `exec`, and for a moment refuses it.
      if (environ === undefined || environ.length === 0) {
        if (isStarting(pid)) return true

        // It may have finished starting between the two reads.
        environ = files.read(`/proc/${pid}/environ`)
      }

      if (environ === undefined) return false

      const bytes = Buffer.from(environ.buffer, environ.byteOffset, environ.byteLength)

      if (!compiled.some(({ prefixBytes }) => bytes.includes(prefixBytes))) return false

      const decoded = environEntries(environ)

      const matched = compiled.some(({ prefix, value }) =>
        decoded.some(entry => entry.startsWith(prefix) && lists(entry.slice(prefix.length), value))
      )

      if (!matched || ended(statOf(pid))) return false

      const cmdline = files.read(`/proc/${pid}/cmdline`)

      found.push({ pid: Number(pid), command: cmdline === undefined ? '' : commandLine(cmdline) })

      return false
    }

    const pids = files.entries().filter(entry => /^\d+$/.test(entry))
    let starting: string[] = []

    for (let index = 0; index < pids.length; index += procChunkSize) {
      if (index > 0) yield* Effect.yieldNow
      starting.push(...pids.slice(index, index + procChunkSize).filter(inspect))
    }

    for (let look = 0; look < startingLooks && starting.length > 0; look += 1) {
      yield* startingWait
      starting = starting.filter(inspect)
    }

    return found
  })

/** Reads `/proc`; a process whose environment this user may not read is not one of its Steps'. */
export const procProcessTable = Effect.map(FileSystem.FileSystem, (fs): ProcessTable => ({
  marked: marker => scanProcMarked(hostProcFiles, [marker]),
  markedAny: markers => scanProcMarked(hostProcFiles, markers),
  signal: signalProcess,
  // The state follows the command name, which is in parentheses and may hold any character.
  alive: pid =>
    fs.readFileString(`/proc/${pid}/stat`).pipe(
      Effect.map(stat => !/^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2))),
      Effect.orElseSucceed(() => false)
    ),
  startTimes: pids =>
    Effect.map(Clock.currentTimeMillis, now => {
      const uptime = Number.parseFloat(new TextDecoder().decode(readProcFileSync('/proc/uptime')))

      return new Map(
        pids.flatMap(pid => {
          const stat = readProcFileSync(`/proc/${pid}/stat`)
          const startedAt = stat === undefined ? undefined : procStartedAt(new TextDecoder().decode(stat), uptime, now)

          return startedAt === undefined ? [] : [[pid, startedAt] as const]
        })
      )
    })
}))

const environEntries = (environ: Uint8Array) => new TextDecoder().decode(environ).split('\0')

const commandLine = (cmdline: Uint8Array) =>
  new TextDecoder()
    .decode(cmdline)
    .split('\0')
    .filter(part => part !== '')
    .join(' ')

const executableName = (command: string) => (command.split(' ', 1)[0] ?? '').split('/').at(-1) ?? ''

const psRows = (listed: string) =>
  listed.split('\n').flatMap(line => {
    const matched = /^\s*(\d+)\s+(.*)$/.exec(line)

    return matched === null ? [] : [{ pid: Number(matched[1]), text: matched[2] ?? '' }]
  })

/**
 * Reads `ps`, for this user's processes only. `ps -E` appends a process's environment to its command line, so it only
 * finds them; their commands, which must not carry the agent's secrets, come from `ps` without it.
 */
export const psProcessTable = Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner): ProcessTable => {
  const ps = (args: readonly string[]) =>
    runCommand('ps', [...args, '-ww', '-U', String(process.getuid?.() ?? ''), '-o', 'pid=,command='], {
      timeout: '30 seconds'
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.map(psRows))

  return {
    marked: ({ name, value }) =>
      Effect.gen(function* () {
        const entry = ` ${name}=`

        const pids = (yield* ps(['-E'])).flatMap(({ pid, text }) => {
          const at = text.lastIndexOf(entry)

          if (at < 0) return []
          const listed = text.slice(at + entry.length).split(' ')[0] ?? ''

          return lists(listed, value) ? [pid] : []
        })

        if (pids.length === 0) return []
        const commands = new Map((yield* ps([])).map(({ pid, text }) => [pid, text]))

        return pids.flatMap(pid => {
          const command = commands.get(pid)

          return command === undefined ? [] : [{ pid, command }]
        })
      }).pipe(Effect.orElseSucceed(() => [])),
    signal: signalProcess,
    alive: signalled,
    startTimes: pids =>
      pids.length === 0
        ? Effect.succeed(new Map())
        : runCommand('ps', ['-o', 'pid=,etime=', '-p', pids.join(',')], { timeout: '30 seconds' }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.flatMap(listed =>
              Effect.map(
                Clock.currentTimeMillis,
                now =>
                  new Map(
                    psRows(listed).flatMap(({ pid, text }) => {
                      const elapsed = psCpuSeconds(text.trim())

                      return elapsed === undefined ? [] : [[pid, now - elapsed * 1000] as const]
                    })
                  )
              )
            ),
            Effect.orElseSucceed(() => new Map())
          )
  }
})

/** This host's process table: `/proc` on Linux, `ps` elsewhere. */
export const systemProcessTable: Effect.Effect<
  ProcessTable,
  never,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> = process.platform === 'linux' ? procProcessTable : psProcessTable

/** A cgroup per StepAttempt, which holds every process its agent starts whatever it does to its environment. */
export type StepScopes = {
  /** Runs `argv` in a new scope of the attempt's. */
  readonly contain: (
    runnerId: string,
    attemptId: string,
    argv: readonly string[],
    pool: ResourcePool
  ) => Effect.Effect<readonly string[]>
  /** The processes in the attempt's scopes, or in every scope of the Runner's attempts. */
  readonly processes: (runnerId: string, attemptId?: string) => Effect.Effect<readonly StepProcess[]>
  /** Left out where scopes have no memory limit. */
  readonly watchMemory?: StepProcessesValue['watchMemory']
}

/** Watches the memory limit on what an attempt's agent runs. */
export type StepMemoryWatch = {
  /** What the attempt's processes may take together. */
  readonly limitBytes: number
  /**
   * How many of the attempt's processes the kernel ended for memory since it was last asked. Has it also end what the
   * agent started since the watch began before the Harness, which may be larger than each of many small ones.
   */
  readonly ended: Effect.Effect<number>
}

/** Added to the `oom_score_adj` of what an agent starts: as if each took 30% of the limit more than it does. */
const commandOomScore = 300

// Unit names allow only some characters, so the rest become `_` and their hex; `.` separates the ids.
const unitPart = (id: string) => id.replaceAll(/[^A-Za-z0-9-]/g, char => `_${char.charCodeAt(0).toString(16)}`)

const unitPrefix = (runnerId: string, attemptId?: string) =>
  `kitman-step-${unitPart(runnerId)}.${attemptId === undefined ? '' : `${unitPart(attemptId)}.`}`

const unitSuffix = SecureRandom.SecureRandom.pipe(
  Effect.flatMap(random => random.uuidV4()),
  Effect.map(uuid => uuid.slice(0, 8)),
  Effect.provide(SecureRandom.layerWebCrypto)
)

/** A new systemd scope for the StepAttempt, Work Unit or check `id`, by a name its end finds. */
export const stepScopeUnit = (runnerId: string, id: string) =>
  Effect.map(unitSuffix, suffix => `${unitPrefix(runnerId, id)}${suffix}.scope`)

const busVariables = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const

const memoryProperties = ({ memoryMaxBytes, swapMaxBytes }: StepMemoryLimit) => [
  `--property=MemoryMax=${memoryMaxBytes}`,
  `--property=MemorySwapMax=${swapMaxBytes}`,
  // By default systemd ends the whole scope, and so the agent, once the kernel ended one process in it.
  '--property=OOMPolicy=continue'
]

/** `systemdScopes`, whose attempts may take `limit` each. */
export const systemdScopesWithin = Effect.fnUntraced(function* (
  limit: StepMemoryLimit
): Effect.fn.Return<StepScopes | undefined, never, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> {
  if (process.platform !== 'linux') return undefined
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const systemd = (command: string, args: readonly string[]) =>
    runCommand(command, args, { timeout: '30 seconds' }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
    )

  const limits = memoryProperties(limit)

  const refusal = (properties: readonly string[]) =>
    systemd('systemd-run', ['--user', '--scope', '--quiet', '--collect', ...properties, '--', 'true']).pipe(
      Effect.as(undefined),
      Effect.catch(error => Effect.succeed(error))
    )

  const unlimited = yield* refusal(limits)
  const limited = unlimited === undefined

  if (!limited) {
    const unusable = yield* refusal([])

    if (unusable !== undefined)
      return yield* Effect.as(Effect.logWarning('step_scopes_unavailable', unusable), undefined)

    // systemd before 253 takes no `OOMPolicy` for a scope, and a limit without it could end the agent.
    yield* Effect.logWarning('step_memory_unlimited', unlimited)
  }

  // herdr-core may start a terminal without them, and systemd-run needs them to reach the user's systemd.
  const bus = Object.entries(yield* inheritedEnvironment(busVariables)).map(([name, value]) => `${name}=${value}`)

  const cgroupProcesses = (cgroup: string) =>
    Effect.gen(function* () {
      const root = `/sys/fs/cgroup${cgroup}`

      const nested = (yield* fs.readDirectory(root, { recursive: true }).pipe(Effect.orElseSucceed(() => [])))
        .filter(entry => entry.endsWith('/cgroup.procs'))
        .map(entry => `${root}/${entry}`)

      const pids = yield* Effect.forEach([`${root}/cgroup.procs`, ...nested], file =>
        fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
      )

      return pids.flatMap(text => text.split('\n').filter(pid => /^\d+$/.test(pid))).map(Number)
    })

  const cgroupsOf = (runnerId: string, attemptId?: string) =>
    Effect.gen(function* () {
      const units = (yield* systemd('systemctl', [
        '--user',
        'list-units',
        '--all',
        '--plain',
        '--no-legend',
        '--type=scope',
        `${unitPrefix(runnerId, attemptId)}*`
      ]))
        .split('\n')
        .flatMap(line => line.trim().split(/\s+/)[0] ?? [])
        .filter(unit => unit.endsWith('.scope'))

      const cgroups = yield* Effect.forEach(units, unit =>
        systemd('systemctl', ['--user', 'show', '--property=ControlGroup', '--value', unit])
      )

      return cgroups.map(cgroup => cgroup.trim()).filter(cgroup => cgroup !== '')
    })

  const pidsIn = (cgroups: readonly string[]) =>
    Effect.map(Effect.forEach(cgroups, cgroupProcesses), pids => [...new Set(pids.flat())])

  const oomScoreFile = (pid: number) => `/proc/${pid}/oom_score_adj`

  const oomScoreOf = (pid: number) =>
    fs.readFileString(oomScoreFile(pid)).pipe(
      Effect.map(Number),
      Effect.orElseSucceed(() => undefined)
    )

  const oomKillsIn = (cgroups: readonly string[]) =>
    Effect.map(
      Effect.forEach(cgroups, cgroup =>
        fs.readFileString(`/sys/fs/cgroup${cgroup}/memory.events`).pipe(Effect.orElseSucceed(() => ''))
      ),
      events => events.reduce((sum, text) => sum + Number(/^oom_kill (\d+)$/mu.exec(text)?.[1] ?? 0), 0)
    )

  const watchMemory: StepProcessesValue['watchMemory'] = (runnerId, attemptId) =>
    Effect.gen(function* () {
      const cgroups = yield* Effect.orElseSucceed(cgroupsOf(runnerId, attemptId), () => [])
      const harness = yield* pidsIn(cgroups)
      const scores = (yield* Effect.forEach(harness, oomScoreOf)).filter(score => score !== undefined)

      if (scores.length === 0) return undefined

      const raised = Math.min(1000, Math.max(...scores) + commandOomScore)
      const known = new Set(harness)
      let counted = yield* oomKillsIn(cgroups)

      return {
        limitBytes: limit.memoryMaxBytes,
        ended: Effect.gen(function* () {
          for (const pid of yield* pidsIn(cgroups)) {
            if (known.has(pid)) continue
            known.add(pid)

            // What a raised process starts has its score already. One that ended, or another user's, is left.
            if (((yield* oomScoreOf(pid)) ?? raised) < raised)
              yield* Effect.ignore(fs.writeFileString(oomScoreFile(pid), String(raised)))
          }

          const kills = yield* oomKillsIn(cgroups)
          const since = Math.max(0, kills - counted)
          counted = Math.max(counted, kills)

          return since
        })
      }
    })

  return {
    ...(limited ? { watchMemory } : undefined),
    contain: (runnerId, attemptId, argv, pool) =>
      Effect.map(stepScopeUnit(runnerId, attemptId), unit => {
        const scoped = [
          'systemd-run',
          '--user',
          '--scope',
          '--quiet',
          '--collect',
          `--unit=${unit}`,
          `--slice=${runnerSliceName(runnerId)}`,
          `--property=CPUWeight=${cpuWeight[pool]}`,
          ...(limited ? limits : []),
          `--description=Kitman StepAttempt ${attemptId}`,
          '--',
          ...argv
        ]

        return bus.length === 0 ? scoped : ['env', ...bus, ...scoped]
      }),
    processes: (runnerId, attemptId) =>
      Effect.gen(function* () {
        const pids = yield* pidsIn(yield* cgroupsOf(runnerId, attemptId))

        return yield* Effect.forEach(pids, pid => Effect.map(procCommand(fs, pid), command => ({ pid, command })))
      }).pipe(Effect.orElseSucceed(() => []))
  }
})

/**
 * Each attempt's terminal runs in a systemd user scope, a cgroup a process cannot leave by detaching or clearing its
 * environment. Without a systemd user manager it is `undefined`, and the environment alone finds a Step's processes.
 */
export const systemdScopes = Effect.suspend(() => systemdScopesWithin(stepMemoryLimit()))

const reapRounds = 3

const problemText = (text: string) => (text.length <= 500 ? text : `${text.slice(0, 499)}…`)

/** Stops what Steps left running, and remembers what it could not stop until it is gone. */
export type StepProcessesValue = {
  /** Whether each attempt runs in a scope that holds every process it starts. */
  readonly scoped: boolean
  /** Runs an attempt's terminal `argv` so that every process it starts can be found once the attempt ends. */
  readonly contain: (
    runnerId: string,
    attemptId: string,
    argv: readonly string[],
    pool: ResourcePool
  ) => Effect.Effect<readonly string[]>
  /** The environment that labels what the attempt's agent creates through Docker, so its end removes it. */
  readonly dockerEnvironment: (
    runnerId: string,
    attemptId: string
  ) => Effect.Effect<Readonly<Record<string, string>>, never, Scope.Scope>
  /**
   * Stops the herdr-core and every process the attempt, or the Work Unit or check of that id, started and removes what
   * it created through Docker; the processes left.
   */
  readonly reapAttempt: (runnerId: string, attemptId: string) => Effect.Effect<readonly StepProcess[]>
  /** Whether a process the attempt, or the Work Unit of that id, started still runs. */
  readonly attemptRunning: (runnerId: string, attemptId: string) => Effect.Effect<boolean>
  /** Watches for commands the attempt's agent started, not counting its Harness and what that runs for itself. */
  readonly watchCommands: (runnerId: string, attemptId: string, search: AgentCommandSearch) => AgentCommandWatch
  /**
   * Stops the herdr-cores and every process any attempt, Work Unit or check of `runnerId` started, and removes what they
   * created through Docker, as after a crash.
   */
  readonly reapRunner: (runnerId: string) => Effect.Effect<readonly StepProcess[]>
  /**
   * The Runner Problem for the processes still running that could not be stopped, killing them again first. Starts
   * removing again, without waiting for it, what Docker could not remove before.
   */
  readonly problems: Effect.Effect<readonly RunnerProblemReport[]>
  /**
   * Watches the memory limit on what the attempt's agent starts from now on. Undefined where the attempt has none: outside
   * a scope, or where systemd cannot leave the agent running once the kernel ended a command.
   */
  readonly watchMemory: (runnerId: string, attemptId: string) => Effect.Effect<StepMemoryWatch | undefined>
}

export const makeStepProcesses = (
  table: ProcessTable,
  options: {
    readonly scopes?: StepScopes | undefined
    readonly containers?: StepContainers | undefined
    /** Ends the programs in an attempt's herdr-core whose own environment and scope name no attempt. */
    readonly herdrCores?: StepHerdrCores
    readonly termGraceMs?: number
    readonly killGraceMs?: number
    readonly pollMs?: number
  } = {}
): StepProcessesValue => {
  const { scopes, containers, herdrCores } = options
  /** The Docker labels whose removal failed, tried again with each report. */
  const unremoved = new Set<string>()
  let removingAgain = false
  /** The attempts given a Docker environment, with their Runner, so only their end removes anything from Docker. */
  const labelling = new Map<string, string>()
  /** Each finder of what an ended attempt left, by what it finds, with what it last found. */
  const unreaped = new Map<string, { readonly find: Effect.Effect<readonly StepProcess[]>; left: StepProcess[] }>()
  const pollMs = options.pollMs ?? 50

  const finding = (markers: readonly Marker[], scoped: Effect.Effect<readonly StepProcess[]>) =>
    Effect.map(
      Effect.all([
        table.markedAny !== undefined
          ? table.markedAny(markers)
          : Effect.map(
              Effect.forEach(markers, marker => table.marked(marker)),
              groups => groups.flat()
            ),
        scoped
      ]),
      ([marked, inScopes]) => {
        const found = new Map([...marked, ...inScopes].map(candidate => [candidate.pid, candidate]))

        found.delete(process.pid)

        return [...found.values()]
      }
    )

  const running = (processes: readonly StepProcess[]) => Effect.filter(processes, ({ pid }) => table.alive(pid))

  const outlasting = (processes: readonly StepProcess[], graceMs: number) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + graceMs
      let left = processes

      while (left.length > 0 && (yield* Clock.currentTimeMillis) < deadline) {
        yield* Effect.sleep(pollMs)
        left = yield* running(left)
      }

      return left
    })

  const stop = (processes: readonly StepProcess[]) =>
    Effect.gen(function* () {
      yield* Effect.forEach(processes, ({ pid }) => table.signal(pid, 'SIGTERM'), { discard: true })

      const stubborn = yield* outlasting(processes, options.termGraceMs ?? 2_000)

      yield* Effect.forEach(stubborn, ({ pid }) => table.signal(pid, 'SIGKILL'), { discard: true })

      return yield* outlasting(stubborn, options.killGraceMs ?? 1_000)
    })

  const reap = (key: string, find: Effect.Effect<readonly StepProcess[]>) =>
    Effect.gen(function* () {
      const seen = new Set<number>()
      let stopped = 0

      // A process caught as it starts can miss a scan, and one being stopped can start more.
      for (let round = 0; round < reapRounds; round += 1) {
        const found = (yield* find).filter(candidate => !seen.has(candidate.pid))

        if (found.length === 0) break

        for (const candidate of found) seen.add(candidate.pid)

        const left = yield* stop(found)

        stopped += found.length - left.length
      }

      // Found again, so a pid another process took since is not counted.
      const left = seen.size === 0 ? [] : yield* running(yield* find)

      if (seen.size > 0) yield* Effect.logInfo('step_processes_reaped', { of: key, stopped, left: left.length })

      if (left.length > 0) {
        yield* Effect.logWarning('step_processes_unreaped', {
          of: key,
          processes: left.map(({ pid, command }) => `${pid} ${command}`)
        })

        unreaped.set(key, { find, left })
      }

      return left
    })

  const removeLabelled = (label: string) =>
    containers === undefined
      ? Effect.void
      : Effect.map(containers.remove(label), removed => {
          if (removed) unremoved.delete(label)
          else unremoved.add(label)
        })

  /** The fiber removing each label a report is trying again. */
  const removing = new Map<string, Fiber.Fiber<unknown, unknown>>()

  // What a running attempt creates carries its Runner's label too, so that label waits until none runs.
  const removableNow = (label: string) =>
    ![...labelling.values()].some(runnerId => stepRunnerDockerLabel(runnerId) === label)

  // Checked and registered with no yield between, so an attempt that starts either stops this removal or is seen here.
  const removeUnlessUsed = (label: string) =>
    Effect.withFiber(fiber => {
      if (!removableNow(label)) return Effect.void
      removing.set(label, fiber)

      return Effect.ensuring(
        removeLabelled(label),
        Effect.sync(() => removing.delete(label))
      )
    })

  const stopRemoving = (label: string) =>
    Effect.suspend(() => {
      const fiber = removing.get(label)

      return fiber === undefined ? Effect.void : Fiber.interrupt(fiber)
    })

  // A slow or stopped Docker must not hold up the heartbeat that reports problems.
  const removeAgain = Effect.suspend(() => {
    if (removingAgain || ![...unremoved].some(removableNow)) return Effect.void
    removingAgain = true

    // Each in a fiber of its own, so stopping one leaves the rest to go on.
    return Effect.forEach(
      [...unremoved],
      label => Effect.flatMap(Effect.forkChild(removeUnlessUsed(label)), Fiber.await),
      { discard: true }
    ).pipe(Effect.ensuring(Effect.sync(() => (removingAgain = false))), Effect.forkDetach, Effect.asVoid)
  })

  const problems = Effect.gen(function* () {
    yield* removeAgain

    for (const [key, entry] of unreaped) {
      entry.left = yield* running(yield* entry.find)

      if (entry.left.length === 0) unreaped.delete(key)
      else yield* Effect.forEach(entry.left, ({ pid }) => table.signal(pid, 'SIGKILL'), { discard: true })
    }

    const left = [
      ...new Map([...unreaped.values()].flatMap(entry => entry.left.map(stuck => [stuck.pid, stuck] as const))).values()
    ]

    if (left.length === 0) return []

    return [
      {
        code: 'processes_unreaped',
        message: problemText(
          `${left.length} ${left.length === 1 ? 'process' : 'processes'} a finished Step started could not be stopped: ${left
            .map(({ pid, command }) => `${pid} ${command.slice(0, 80)}`)
            .join('; ')}`
        ),
        fix: problemText(
          `Find out why ${left.length === 1 ? 'it ignores' : 'they ignore'} \`SIGKILL\`, such as waiting on a hung disk or network mount, or run by another user, as through \`sudo\`, and stop ${left.length === 1 ? 'it' : 'them'} on the Runner's host: \`sudo kill -9 ${left
            .map(({ pid }) => pid)
            .join(' ')}\``
        )
      }
    ] satisfies RunnerProblemReport[]
  })

  const none = Effect.succeed<readonly StepProcess[]>([])

  const attemptProcesses = (runnerId: string, attemptId: string) =>
    finding(
      [
        { name: stepAttemptVariable, value: attemptId },
        { name: workUnitVariable, value: attemptId }
      ],
      scopes === undefined ? none : scopes.processes(runnerId, attemptId)
    )

  /** `reaping` between the two: a process it stops can start a server again. */
  const withoutHerdrCores = <A>(reaping: Effect.Effect<A>, runnerId: string, id?: string) =>
    herdrCores === undefined
      ? reaping
      : Effect.andThen(
          herdrCores.stop(runnerId, id),
          Effect.tap(reaping, () => herdrCores.remove(runnerId, id))
        )

  return {
    scoped: scopes !== undefined,
    watchMemory: (runnerId, attemptId) => scopes?.watchMemory?.(runnerId, attemptId) ?? Effect.undefined,
    contain: (runnerId, attemptId, argv, pool) =>
      scopes === undefined ? Effect.succeed(argv) : scopes.contain(runnerId, attemptId, argv, pool),
    dockerEnvironment: (runnerId, attemptId) =>
      containers === undefined
        ? Effect.succeed({})
        : Effect.gen(function* () {
            // Before the environment is given, so no removal lists what the attempt creates.
            labelling.set(attemptId, runnerId)
            yield* stopRemoving(stepRunnerDockerLabel(runnerId))

            const environment = yield* containers.environment(runnerId, attemptId)

            if (Object.keys(environment).length === 0) labelling.delete(attemptId)

            return environment
          }),
    reapAttempt: (runnerId, attemptId) =>
      withoutHerdrCores(reap(`attempt ${attemptId}`, attemptProcesses(runnerId, attemptId)), runnerId, attemptId).pipe(
        Effect.tap(() =>
          labelling.delete(attemptId) ? removeLabelled(stepAttemptDockerLabel(attemptId)) : Effect.void
        )
      ),
    attemptRunning: (runnerId, attemptId) =>
      Effect.map(Effect.flatMap(attemptProcesses(runnerId, attemptId), running), alive => alive.length > 0),
    watchCommands: (runnerId, attemptId, { harnessDaemons, inContainer }) => {
      const harnessCommands = new Set<string>()

      const onHost = Effect.gen(function* () {
        const found = yield* Effect.flatMap(attemptProcesses(runnerId, attemptId), running)
        const startTimes = yield* table.startTimes(found.map(({ pid }) => pid))

        return found.flatMap(({ pid, command }): readonly StartedProcess[] => {
          const startedAt = startTimes.get(pid)

          return startedAt === undefined ? [] : [{ command, startedAt }]
        })
      })

      return startedAfter =>
        Effect.map(Effect.all([onHost, inContainer ?? Effect.succeed([])]), groups => {
          const found = groups.flat()

          for (const { command, startedAt } of found) if (startedAt < startedAfter) harnessCommands.add(command)

          return found.some(
            ({ command, startedAt }) =>
              startedAt >= startedAfter &&
              !harnessCommands.has(command) &&
              !harnessDaemons.includes(executableName(command))
          )
        })
    },
    reapRunner: runnerId =>
      withoutHerdrCores(
        reap(
          `runner ${runnerId}`,
          finding(
            [{ name: stepRunnerVariable, value: runnerId }],
            scopes === undefined ? none : scopes.processes(runnerId)
          )
        ),
        runnerId
      ).pipe(Effect.tap(() => removeLabelled(stepRunnerDockerLabel(runnerId)))),
    problems
  }
}

/** How what Work Units and checks start is named for a Runner, and stopped by that name. */
export type WorkProcesses = {
  readonly runnerId: string
  /** Stops every process the Work Unit or check of an id started, including one reparented away from it. */
  readonly reap: (id: string) => Effect.Effect<void>
}

/**
 * Finds the processes by their environment alone, as where no Runner gives the systemd scopes it runs them in. Inside a
 * Step they are its Runner's, which stops their herdr-cores if this process is killed.
 */
export const workProcessesByEnvironment = Effect.gen(function* () {
  const processes = makeStepProcesses(yield* systemProcessTable, { herdrCores: yield* stepHerdrCores })
  const runnerId = (yield* optionalEnv(stepRunnerVariable))?.split(listSeparator).at(-1) ?? ''

  return { runnerId, reap: id => Effect.asVoid(processes.reapAttempt(runnerId, id)) } satisfies WorkProcesses
})

/**
 * The Runner Problem for a Runner whose agents can start a process its Steps' end cannot find: one that leaves its
 * session and clears its environment. A scope, srt's PID namespace on Linux, a container and a VM each hold every process.
 */
export const stepProcessesUncontained = (input: {
  readonly sandbox: RunnerExecutionBackend
  readonly scoped: boolean
  readonly platform?: NodeJS.Platform
}): RunnerProblemReport | undefined => {
  const platform = input.platform ?? process.platform

  if (
    input.scoped ||
    input.sandbox === 'docker' ||
    input.sandbox === 'vm' ||
    (input.sandbox === 'srt' && platform === 'linux')
  )
    return undefined

  return {
    code: 'processes_uncontained',
    message: `Agents run on \`${input.sandbox}\` without a systemd user scope, so a process one starts in a session of its own with a cleared environment outlives its Step unseen.`,
    fix:
      platform === 'linux'
        ? 'Run the Runner where `systemd-run --user --scope true` works, such as after `loginctl enable-linger`, or set the sandbox in the Runner settings to srt or docker.'
        : "Set the Runner's sandbox to docker in its settings, or run the Runner on Linux."
  }
}

export class StepProcesses extends Context.Service<StepProcesses, StepProcessesValue>()('StepProcesses') {}

/** Stops what Steps left in this host's process table, finding them by their environment alone. */
export const stepProcessesLayer = Layer.effect(
  StepProcesses,
  Effect.gen(function* () {
    return makeStepProcesses(yield* systemProcessTable, { herdrCores: yield* stepHerdrCores })
  })
)

/** Stops what Steps left, running each attempt in a systemd scope where the host has one. */
export const systemStepProcessesLayer = Layer.effect(
  StepProcesses,
  Effect.gen(function* () {
    const table = yield* systemProcessTable

    return makeStepProcesses(table, {
      scopes: yield* systemdScopes,
      containers: yield* dockerStepContainers(),
      herdrCores: yield* stepHerdrCores
    })
  })
)
