import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { runCommand } from '../command'
import { commandProgress, readCommand, startCommand } from './engine-commands'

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

      const execute = ({ command: [, ...args] }: { readonly command: readonly string[] }) =>
        runCommand(`${bin}/sh`, args, { env: { PATH: bin } })

      yield* execute(startCommand(id, { command: ['sh', '-c', 'echo ran; exit 3'] }))

      const exit = yield* fs
        .readFileString(`/var/tmp/kitman-${id}/exit`)
        .pipe(Effect.retry({ schedule: Schedule.spaced('20 millis'), times: 250 }))

      expect(exit.trim()).toBe('3 4')
      expect(yield* execute(readCommand(id, 0))).toContain('ran')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const killedBefore = '[    1.000000] Out of memory: Killed process 7 (before) total-vm:100kB'
  const killedNow = '[    2.000000] Out of memory: Killed process 9 (node) total-vm:100kB'
  const killedAtItsLimit = '[    2.000000] Memory cgroup out of memory: Killed process 9 (node) total-vm:100kB'

  it.live.each([
    [
      'fails once the kernel ended a process of the VM for memory',
      killedNow,
      'exit 3',
      { exitCode: 3, outOfMemory: true }
    ],
    ['succeeds though the kernel ended one', killedNow, 'exit 0', { exitCode: 0 }],
    ['fails without that', '', 'exit 3', { exitCode: 3 }],
    ['fails once a container met its own limit', killedAtItsLimit, 'exit 3', { exitCode: 3 }],
    [
      'is ended itself, with its wrapper, for memory',
      killedNow,
      'kill -9 $PPID; kill -9 $$',
      { exitCode: 137, signal: 'SIGKILL', outOfMemory: true }
    ]
  ] as const)('says how a command ended that %s', ([, kernelSays, ending, exit]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-programs-' })
      const log = `${bin}/kernel.log`
      yield* fs.writeFileString(log, `${killedBefore}\n`)
      yield* fs.writeFileString(`${bin}/dmesg`, `#!/bin/sh\ncat ${log}\n`, { mode: 0o755 })

      const id = SecureRandom.uuidV4Unsafe()
      yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(`/var/tmp/kitman-${id}`, { recursive: true })))

      const execute = ({ command }: { readonly command: readonly string[] }, redirected = '') =>
        runCommand('sh', ['-c', `exec "$@"${redirected}`, 'sh', ...command], {
          env: { PATH: `${bin}:/usr/bin:/bin` }
        })

      yield* execute(
        startCommand(id, { command: ['sh', '-c', 'echo "$1" >>"$2"; eval "$3"', 'sh', kernelSays, log, ending] })
      )

      const { exit: ended } = yield* execute(readCommand(id, 0), ' 2>&1 >/dev/null').pipe(
        Effect.map(said => commandProgress(said) ?? { size: 0 }),
        Effect.repeat({
          until: progress => progress.exit !== undefined,
          schedule: Schedule.spaced('20 millis'),
          times: 250
        })
      )

      expect(ended).toEqual(exit)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
