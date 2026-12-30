// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads /proc synchronously, for callers given no FileSystem
import { readFileSync, readlinkSync } from 'node:fs'
import * as Effect from 'effect/Effect'
import { runCommand } from './command'
import { signalled } from './step-processes'

/** `unknown` when this process cannot tell, as for one of another machine, boot or PID namespace. */
export type ProcessState = 'running' | 'gone' | 'unknown'

const separator = '/'

const attempt = <A>(read: () => A) => {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** Where a pid names one process: this boot of this machine and, on Linux, this PID namespace. */
const pidScope = Effect.suspend(() => {
  if (process.platform !== 'linux')
    return runCommand('sysctl', ['-n', 'kern.bootsessionuuid'], { timeout: '10 seconds' }).pipe(
      Effect.map(boot => (boot.trim() === '' ? undefined : boot.trim())),
      Effect.orElseSucceed(() => undefined)
    )

  return Effect.succeed(
    attempt(() => {
      // A sandbox can show the /proc of another PID namespace, whose pids are not this process's.
      if (readlinkSync('/proc/self') !== String(process.pid)) return undefined

      return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${readlinkSync('/proc/self/ns/pid')}`
    })
  )
})

type ProcessStart = { readonly startedAt: string; readonly zombie: boolean }

/** The fields of `/proc/<pid>/stat`, whose parenthesised command name may hold any character. */
export const procStatFields = (stat: string) => {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')

  return { state: fields[0], parent: fields[1], startedAt: fields[19] }
}

const linuxProcessStart = (stat: string): ProcessStart | undefined => {
  const { state = '', startedAt } = procStatFields(stat)

  return startedAt === undefined ? undefined : { startedAt, zombie: /^[ZX]/.test(state) }
}

/** The row of `ps -o stat=,lstart=`. */
export const psProcessStart = (row: string): ProcessStart | undefined => {
  const [state, ...started] = row.trim().split(/\s+/)

  return state === undefined || started.length === 0
    ? undefined
    : { startedAt: started.join('-'), zombie: state.startsWith('Z') }
}

const processStart = (pid: number) =>
  process.platform === 'linux'
    ? Effect.sync(() => attempt(() => linuxProcessStart(readFileSync(`/proc/${pid}/stat`, 'utf8'))))
    : runCommand('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], {
        timeout: '10 seconds',
        // `lstart` is written in the reader's language and time zone.
        env: { LC_ALL: 'C', TZ: 'UTC' }
      }).pipe(
        Effect.map(psProcessStart),
        Effect.orElseSucceed(() => undefined)
      )

/** Names the process `pid` for `processState`, without whitespace; `undefined` where that cannot be read. */
export const processIdentity = (pid: number) =>
  Effect.gen(function* () {
    const scope = yield* pidScope
    const start = yield* processStart(pid)

    return scope === undefined || start === undefined ? undefined : [scope, pid, start.startedAt].join(separator)
  })

/** The pid in an `identity`, which names its process only while `processState` says that runs. */
export const identifiedPid = (identity: string) => Number(identity.split(separator)[1])

/** Whether the process `identity` names still runs. A later process given its pid is not it. */
export const processState = (identity: string) =>
  Effect.gen(function* () {
    const [scope, pidText, startedAt, ...rest] = identity.split(separator)
    const pid = Number(pidText)

    if (startedAt === undefined || rest.length > 0 || !Number.isInteger(pid) || pid <= 0) return 'unknown'

    if (scope !== (yield* pidScope)) return 'unknown'

    if (!(yield* signalled(pid))) return 'gone'
    const start = yield* processStart(pid)

    if (start === undefined) return 'unknown'

    return !start.zombie && start.startedAt === startedAt ? 'running' : 'gone'
  }).pipe(Effect.map((state): ProcessState => state))
