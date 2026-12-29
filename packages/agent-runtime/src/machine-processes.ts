// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads /proc synchronously, for callers given no FileSystem
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { procStatFields } from './process-identity'

export type MachineProcess = {
  readonly pid: number
  readonly parent: number
  /** In milliseconds since the machine's boot, which no correction of its clock moves. */
  readonly startedAt: number
  readonly argv: readonly string[]
  /** The program's file; `undefined` when this user may not see it, as for another user's process. */
  readonly executable: string | undefined
  /** The contents of its `/proc/<pid>/cgroup`. */
  readonly cgroup: string
}

/** The inode Linux gives the PID namespace that sees every process of the machine, containers' included. */
const initialPidNamespace = 'pid:[4026531836]'

/** Linux counts a process's start in these, whatever the kernel's own tick is. */
const millisPerTick = 10

/** Whether `/proc` shows this process every other, whoever's it is. */
const seesEveryProcess = () =>
  process.platform === 'linux' &&
  readlinkSync('/proc/self') === String(process.pid) &&
  readlinkSync('/proc/self/ns/pid') === initialPidNamespace &&
  // Empty or unreadable where /proc is mounted with `hidepid`.
  readFileSync('/proc/1/cmdline', 'utf8') !== ''

const executableOf = (pid: number) => {
  try {
    return readlinkSync(`/proc/${pid}/exe`)
  } catch {
    return undefined
  }
}

/** The process `pid`; none when it ended meanwhile. */
const readProcess = (pid: number): readonly MachineProcess[] => {
  try {
    const stat = procStatFields(readFileSync(`/proc/${pid}/stat`, 'utf8'))

    return [
      {
        pid,
        parent: Number(stat.parent),
        startedAt: Number(stat.startedAt) * millisPerTick,
        argv: readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, -1),
        executable: executableOf(pid),
        cgroup: readFileSync(`/proc/${pid}/cgroup`, 'utf8')
      }
    ]
  } catch (error) {
    if (!existsSync(`/proc/${pid}`)) return []
    throw error
  }
}

/** Every process of this machine, whoever's it is; `undefined` when this process may not see them all, as on macOS. */
export const machineProcesses = Effect.sync((): readonly MachineProcess[] | undefined => {
  try {
    return seesEveryProcess()
      ? readdirSync('/proc')
          .filter(name => /^\d+$/.test(name))
          .flatMap(name => readProcess(Number(name)))
      : undefined
  } catch {
    return undefined
  }
})

/** What {@link machineProcesses} finds; tests substitute a machine's. */
export const MachineProcesses = Context.Reference<Effect.Effect<readonly MachineProcess[] | undefined>>(
  'kitman/agent-runtime/MachineProcesses',
  { defaultValue: () => machineProcesses }
)
