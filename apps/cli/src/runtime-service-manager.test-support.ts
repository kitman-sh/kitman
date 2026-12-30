import { runCommand } from '@kitman/agent-runtime/command'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { ChildProcessSpawner } from 'effect/process'

/**
 * This user's own systemd as the service manager of `home`, whose units it has only until the scope closes: they are
 * copied to where a reboot removes them, and enabled there.
 */
export const makeRuntimeServiceManager = (home: string) =>
  Effect.gen(function* () {
    const platform: NodeJS.Platform = 'linux'
    const fs = yield* FileSystem.FileSystem
    const written = `${home}/.config/systemd/user`

    // The test's own configuration has no XDG_RUNTIME_DIR.
    const runtime = yield* Config.String('XDG_RUNTIME_DIR').pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv())
    )

    const loaded = `${runtime}/systemd/user`
    const units = new Set<string>()
    const slices = new Set<string>()

    const systemctl = (args: readonly string[]) => runCommand('/usr/bin/systemctl', ['--user', ...args])

    const copyUnits = Effect.gen(function* () {
      const now = (yield* fs.readDirectory(written).pipe(Effect.orElseSucceed(() => []))).filter(name =>
        name.endsWith('.service')
      )

      yield* fs.makeDirectory(loaded, { recursive: true })

      for (const name of units) if (!now.includes(name)) yield* fs.remove(`${loaded}/${name}`, { force: true })

      for (const name of now) {
        units.add(name)
        const slice = /^Slice=(.+)$/mu.exec(yield* fs.readFileString(`${written}/${name}`))?.[1]

        if (slice !== undefined) slices.add(slice)
        yield* fs.copyFile(`${written}/${name}`, `${loaded}/${name}`)
      }
    })

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        for (const name of units) {
          yield* Effect.ignore(systemctl(['--runtime', 'disable', name]))
          yield* Effect.ignore(systemctl(['kill', '--signal=SIGKILL', name]))
          yield* Effect.ignore(systemctl(['stop', name]))
          yield* fs.remove(`${loaded}/${name}`, { force: true })
          yield* Effect.ignore(systemctl(['reset-failed', name]))
        }

        for (const slice of slices) yield* Effect.ignore(systemctl(['stop', slice]))

        yield* systemctl(['daemon-reload'])
      }).pipe(Effect.ignore)
    )

    const run = (
      command: string,
      args: readonly string[]
    ): Effect.Effect<string, Error, ChildProcessSpawner.ChildProcessSpawner> => {
      if (command === 'loginctl') return Effect.succeed('Linger=yes\n')

      if (command !== 'systemctl') return runCommand(command, args)
      const [, verb = '', ...rest] = args

      if (verb === 'daemon-reload') return Effect.andThen(Effect.orDie(copyUnits), systemctl([verb]))

      return systemctl(verb === 'enable' || verb === 'disable' ? ['--runtime', verb, ...rest] : [verb, ...rest])
    }

    return {
      systemctl,
      manager: {
        platform,
        run,
        attach: (command: string, args: readonly string[]) => Effect.asVoid(run(command, args))
      }
    }
  })
