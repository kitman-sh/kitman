// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads /proc synchronously, for callers given no FileSystem
import { readFileSync, readlinkSync } from 'node:fs'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type { ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'

export type MachineProcess = { readonly pid: number; readonly ageMillis: number; readonly command: string }

/** The inode Linux gives the PID namespace that sees every process of the machine, containers' included. */
const initialPidNamespace = 'pid:[4026531836]'

/** Whether `ps` shows this process the command line of every other, whoever's it is. */
const seesEveryProcess = Effect.sync(() => {
  if (process.platform !== 'linux') return process.platform === 'darwin'

  try {
    return (
      readlinkSync('/proc/self') === String(process.pid) &&
      readlinkSync('/proc/self/ns/pid') === initialPidNamespace &&
      // Empty or unreadable where /proc is mounted with `hidepid`.
      readFileSync('/proc/1/cmdline', 'utf8') !== ''
    )
  } catch {
    return false
  }
})

/** The rows of `ps -o pid=,etime=,args=`; `undefined` when there are none or one cannot be read. */
export const psProcesses = (listing: string): readonly MachineProcess[] | undefined => {
  const rows = listing.split('\n').filter(row => row.trim() !== '')

  const processes = rows.flatMap(row => {
    const [, pid, days = '0', hours = '0', minutes, seconds, command = ''] =
      /^\s*(\d+)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)(?:\s+(.*))?$/.exec(row) ?? []

    if (pid === undefined) return []

    const ageSeconds = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)

    return [{ pid: Number(pid), ageMillis: ageSeconds * 1000, command }]
  })

  return rows.length === 0 || processes.length < rows.length ? undefined : processes
}

/** Every process of this machine, whoever's it is; `undefined` when this process may not see them all. */
export const machineProcesses = Effect.gen(function* () {
  if (!(yield* seesEveryProcess)) return undefined

  return psProcesses(
    yield* runCommand('ps', ['-axww', '-o', 'pid=,etime=,args='], { timeout: '10 seconds', env: { LC_ALL: 'C' } })
  )
}).pipe(Effect.orElseSucceed(() => undefined))

/** What {@link machineProcesses} finds; tests substitute a machine's. */
export const MachineProcesses = Context.Reference<
  Effect.Effect<readonly MachineProcess[] | undefined, never, ChildProcessSpawner.ChildProcessSpawner>
>('kitman/agent-runtime/MachineProcesses', { defaultValue: () => machineProcesses })
