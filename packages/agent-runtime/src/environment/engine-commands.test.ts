import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { runCommand } from '../command'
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
})
