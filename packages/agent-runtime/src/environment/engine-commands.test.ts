import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Stream from 'effect/Stream'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CommandFailed, runCommand } from '../command'
import { readCommand, startCommand } from './engine-commands'

const programs = ['cat', 'cut', 'dd', 'mkdir', 'mv', 'sh', 'sleep', 'tail', 'wc']

describe.skipIf(process.platform !== 'linux')('a command in an Environment', () => {
  it.live.each([
    ['in an image with setsid', [...programs, 'setsid']],
    ['in an image without setsid', programs]
  ] as const)('runs to its end %s', ([, has]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-programs-' })
      yield* Effect.forEach(has, program => fs.symlink(`/usr/bin/${program}`, `${bin}/${program}`))

      const id = SecureRandom.uuidV4Unsafe()
      yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(`/var/tmp/kitman-${id}`, { recursive: true })))

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      // Not detached: the spawner signals a detached one's group as it exits, where a command without `setsid` still runs.
      const execute = ({ command: [, ...args] }: { readonly command: readonly string[] }) =>
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(`${bin}/sh`, args, {
              stdin: 'ignore',
              extendEnv: true,
              env: { PATH: bin },
              detached: false
            })
          )

          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(handle.stdout)),
              Stream.mkString(Stream.decodeText(handle.stderr)),
              handle.exitCode
            ],
            { concurrency: 'unbounded' }
          )

          if (exitCode !== 0)
            return yield* new CommandFailed({ command: 'sh', reason: `exit code ${exitCode}: ${stderr}` })

          return stdout
        }).pipe(Effect.scoped)

      yield* execute(startCommand(id, { command: ['sh', '-c', 'echo ran; exit 3'] }))

      const exit = yield* fs
        .readFileString(`/var/tmp/kitman-${id}/exit`)
        .pipe(Effect.retry({ schedule: Schedule.spaced('20 millis'), times: 250 }))

      expect(exit.trim()).toBe('3 4')
      expect(yield* execute(readCommand(id, 0))).toContain('ran')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keeps the length of its output through a signal to its group while that is counted', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-programs-' })
      const signalled = `${bin}/signalled`

      // Signals the group as a process the command left behind may, but always while the length is counted.
      yield* fs.writeFileString(
        `${bin}/wc`,
        `#!/bin/sh\nmkdir "${signalled}" 2>/dev/null && kill -TERM 0\nexec /usr/bin/wc "$@"\n`
      )
      yield* fs.chmod(`${bin}/wc`, 0o755)

      const id = SecureRandom.uuidV4Unsafe()
      yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(`/var/tmp/kitman-${id}`, { recursive: true })))

      const [, ...args] = startCommand(id, { command: ['sh', '-c', 'echo ran; exit 3'] }).command
      yield* runCommand('sh', args, { env: { PATH: `${bin}:/usr/bin:/bin` } })

      const exit = yield* fs
        .readFileString(`/var/tmp/kitman-${id}/exit`)
        .pipe(Effect.retry({ schedule: Schedule.spaced('20 millis'), times: 250 }))

      expect(exit.trim()).toBe('3 4')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
