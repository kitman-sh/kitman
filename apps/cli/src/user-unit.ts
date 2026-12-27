import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { createServer } from 'node:net'
import { CliError } from './errors'
import { ServiceManager } from './init'

/** These are below the ports Linux hands out itself. */
const loopbackPorts = { first: 20_000, count: 10_000 }

export const systemctl = (...args: readonly string[]) =>
  Effect.gen(function* () {
    return yield* (yield* ServiceManager).run('systemctl', ['--user', ...args])
  })

/** `text` with systemd's specifiers taken literally. */
export const literal = (text: string) => text.replaceAll('%', '%%')

/** One word of an `ExecStart=`, as systemd reads it back unchanged. */
export const commandWord = (word: string) => {
  const escaped = literal(word).replaceAll('$', () => '$$')

  return /[\s"'\\;]/u.test(escaped) ? `"${escaped.replace(/["\\]/gu, String.raw`\$&`)}"` : escaped
}

export const requireUserManager = systemctl('show', '--property=Version').pipe(
  Effect.mapError(
    error =>
      new CliError({
        message: `This machine has no systemd user manager Kitman can reach, and the Engine and Egress run as its services: ${error.message}`
      })
  )
)

/** What systemd has loaded of `unit`. */
export const loadedUnit = (unit: string) =>
  Effect.map(systemctl('show', unit, '--property=ActiveState,NeedDaemonReload,UnitFileState'), shown => ({
    active: /^ActiveState=active$/mu.test(shown),
    current: !/^NeedDaemonReload=yes$/mu.test(shown),
    enabled: /^UnitFileState=enabled$/mu.test(shown)
  }))

/** Where this machine's cgroups are; tests substitute a directory. */
export const CgroupRoot = Context.Reference<string>('kitman/cli/CgroupRoot', { defaultValue: () => '/sys/fs/cgroup' })

/** Whether `unit` holds a process beside its main one, such as one that outlived it. Fails where that cannot be told. */
export const hasOtherProcesses = (unit: string) =>
  Effect.gen(function* () {
    const shown = yield* systemctl('show', unit, '--property=MainPID,ControlGroup')
    const cgroup = /^ControlGroup=(.*)$/mu.exec(shown)?.[1]

    if (cgroup === undefined) return yield* new CliError({ message: `systemd does not say where ${unit} runs` })

    // systemd lets go of a unit's cgroup only once no process is left in it.
    if (cgroup === '') return false
    const fs = yield* FileSystem.FileSystem
    const directory = `${yield* CgroupRoot}${cgroup}`
    const main = /^MainPID=(\d+)$/mu.exec(shown)?.[1]

    const lists = (yield* fs.readDirectory(directory, { recursive: true })).filter(
      file => file === 'cgroup.procs' || file.endsWith('/cgroup.procs')
    )

    const processes = yield* Effect.forEach(lists, file =>
      fs.readFileString(`${directory}/${file}`).pipe(
        // A VM's cgroup goes with it.
        Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed(''))
      )
    )

    return processes.some(list => list.split('\n').some(pid => pid !== '' && pid !== main))
  })

export const portIsFree = (port: number) =>
  Effect.callback<boolean>(resume => {
    const server = createServer()

    server.once('error', () => resume(Effect.succeed(false)))
    server.listen(port, '127.0.0.1', () => server.close(() => resume(Effect.succeed(true))))
  })

/** The first free loopback port, from one that differs between names, so two stopped services rarely share one. */
export const freePort = (name: string) =>
  Effect.gen(function* () {
    const offset = Array.from(name).reduce(
      (hash, char) => (hash * 31 + (char.codePointAt(0) ?? 0)) % loopbackPorts.count,
      0
    )

    for (let tried = 0; tried < loopbackPorts.count; tried += 1) {
      const port = loopbackPorts.first + ((offset + tried) % loopbackPorts.count)

      if (yield* portIsFree(port)) return port
    }

    return yield* new CliError({ message: 'No loopback port is free' })
  })

/** Replaces the unit file whole, so systemd never reads half of one. */
export const writeUnit = (unitFile: string, definition: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const temporary = path.join(path.dirname(unitFile), `.${path.basename(unitFile)}.${process.pid}.tmp`)

    yield* fs.makeDirectory(path.dirname(unitFile), { recursive: true })
    yield* fs.writeFileString(temporary, definition).pipe(
      Effect.andThen(fs.rename(temporary, unitFile)),
      Effect.tapError(() => Effect.ignore(fs.remove(temporary, { force: true })))
    )
  })
