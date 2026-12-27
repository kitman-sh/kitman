import { CommandFailed } from '@kitman/agent-runtime/command'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a unit's process outlives the Effect that starts it
import { type ChildProcess, spawn } from 'node:child_process'

type Unit = { readonly definition: string; readonly process?: ChildProcess | undefined }

const settings = (definition: string, key: string) =>
  Array.from(definition.matchAll(new RegExp(`^${key}=(.*)$`, 'gmu')), ([, value = '']) => value)

const words = (command: string) =>
  Array.from(command.matchAll(/"([^"]*)"|(\S+)/gu), ([, quoted, word]) => quoted ?? word ?? '')

/**
 * A systemd user manager over the units in `home` that runs each one's `ExecStart` as a real process. As systemd does,
 * it runs the definition last loaded, and stopping or restarting a unit does the same to those bound to it by
 * `Requires=`, `BindsTo=` or `PartOf=`. Every process ends with the scope. A unit has a cgroup, below `cgroups`, only
 * while `setOtherProcesses` gave it processes beside its main one.
 */
export const makeProcessServiceManager = (home: string) =>
  Effect.gen(function* () {
    const platform: NodeJS.Platform = 'linux'
    const fs = yield* FileSystem.FileSystem
    const directory = `${home}/.config/systemd/user`
    const cgroups = `${home}/cgroup`
    const calls: string[] = []
    const units = new Map<string, Unit>()
    const enabled = new Set<string>()

    const read = (name: string) => fs.readFileString(`${directory}/${name}`).pipe(Effect.orElseSucceed(() => undefined))

    const pid = (name: string) => {
      const running = units.get(name)?.process

      return running === undefined || running.exitCode !== null || running.signalCode !== null ? undefined : running.pid
    }

    const load = (name: string) =>
      Effect.gen(function* () {
        const known = units.get(name)

        if (known !== undefined) return known
        const definition = yield* read(name)

        if (definition === undefined)
          return yield* new CommandFailed({ command: 'systemctl', reason: `Unit ${name} not loaded.` })
        const unit: Unit = { definition }
        units.set(name, unit)

        return unit
      })

    const boundTo = (name: string) =>
      Array.from(units)
        .filter(([, { definition }]) =>
          ['Requires', 'BindsTo', 'PartOf'].some(key =>
            settings(definition, key).some(value => value.split(' ').includes(name))
          )
        )
        .map(([bound]) => bound)

    const end = (name: string) =>
      Effect.callback<void>(resume => {
        const running = units.get(name)?.process

        if (running === undefined || pid(name) === undefined) return resume(Effect.void)
        running.once('exit', () => resume(Effect.void))
        running.kill('SIGTERM')
      })

    const start = (name: string) =>
      Effect.gen(function* () {
        const { definition } = yield* load(name)
        const [program = '', ...args] = words(settings(definition, 'ExecStart')[0] ?? '')
        const umask = settings(definition, 'UMask')[0] ?? '0022'
        const cwd = settings(definition, 'WorkingDirectory')[0] ?? home

        const started = spawn('/bin/sh', ['-c', `umask ${umask}; exec "$@"`, 'sh', program, ...args], {
          cwd,
          stdio: 'ignore'
        })

        started.on('error', () => undefined)
        units.set(name, { definition, process: started })
      })

    const restart = (name: string): Effect.Effect<void, CommandFailed> =>
      Effect.gen(function* () {
        yield* load(name)
        const bound = boundTo(name).filter(each => pid(each) !== undefined)
        yield* end(name)
        yield* start(name)
        yield* Effect.forEach(bound, restart, { discard: true })
      })

    const run = (command: string, args: readonly string[]) =>
      Effect.gen(function* () {
        calls.push([command, ...args].join(' '))

        if (command === 'launchctl') return yield* new CommandFailed({ command, reason: 'No such service.' })
        const [, verb = '', ...rest] = args
        const name = rest.find(arg => arg.endsWith('.service'))

        if (verb === 'daemon-reload') {
          for (const [each, unit] of units) {
            const definition = yield* read(each)

            if (definition !== undefined) units.set(each, { ...unit, definition })
            else if (pid(each) === undefined) units.delete(each)
          }

          return ''
        }

        if (name === undefined) return ''

        if (verb === 'show') {
          const file = yield* read(name)
          const loaded = units.get(name)?.definition
          const inCgroup = yield* fs.exists(`${cgroups}/${name}`).pipe(Effect.orElseSucceed(() => false))

          return [
            `MainPID=${pid(name) ?? 0}`,
            `ControlGroup=${inCgroup ? `/${name}` : ''}`,
            `ActiveState=${pid(name) === undefined ? 'inactive' : 'active'}`,
            `FragmentPath=${units.has(name) || file !== undefined ? `${directory}/${name}` : ''}`,
            `NeedDaemonReload=${loaded !== undefined && loaded !== file ? 'yes' : 'no'}`,
            `UnitFileState=${enabled.has(name) ? 'enabled' : 'disabled'}`,
            ''
          ].join('\n')
        }

        if (verb === 'is-active') {
          if (pid(name) !== undefined) return 'active\n'

          return yield* new CommandFailed({ command, reason: 'inactive' })
        }

        yield* load(name)

        if (verb === 'enable') enabled.add(name)

        if (verb === 'disable') enabled.delete(name)

        if (verb === 'restart') yield* restart(name)

        if (verb === 'stop') yield* Effect.forEach([...boundTo(name), name], end, { discard: true })

        return ''
      })

    yield* Effect.addFinalizer(() => Effect.forEach(units.keys(), end, { discard: true }))

    return {
      calls,
      enabled,
      pid,
      cgroups,
      /** Has `name` hold these processes beside its main one, in a cgroup of their own as an Engine's VMs are. */
      setOtherProcesses: (name: string, pids: readonly number[]) =>
        Effect.gen(function* () {
          const cgroup = `${cgroups}/${name}`
          yield* fs.remove(cgroup, { recursive: true, force: true })

          if (pids.length === 0) return
          yield* fs.makeDirectory(`${cgroup}/supervisor`, { recursive: true })
          yield* fs.makeDirectory(`${cgroup}/vm-1`)
          yield* fs.writeFileString(`${cgroup}/cgroup.procs`, '')
          yield* fs.writeFileString(`${cgroup}/supervisor/cgroup.procs`, `${pid(name) ?? ''}\n`)
          yield* fs.writeFileString(`${cgroup}/vm-1/cgroup.procs`, pids.map(each => `${each}\n`).join(''))
        }),
      manager: {
        platform,
        run,
        attach: (command: string, args: readonly string[]) => Effect.asVoid(run(command, args))
      }
    }
  })
