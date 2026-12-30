// An Egress of another version than this one, run as `kitman egress serve` is: of the control version its first argument
// gives, or with `before` of the one from before the control socket named its version.
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { controlSocketOfVersion } from '@kitman/agent-runtime/egress/version-before.test-support'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'

const [version = 'before'] = Bun.argv.slice(2)

const option = (name: string) => Bun.argv[Bun.argv.indexOf(name) + 1] ?? ''

if (import.meta.main)
  Effect.gen(function* () {
    const files = egressFilesIn(option('--directory'))
    const egress = `${files.directory}/behind.sock`

    yield* startEgress({
      files: { ...files, socket: egress },
      authorities: `${files.directory}/authorities`,
      port: Number(option('--port'))
    })
    yield* (yield* FileSystem.FileSystem).remove(files.socket, { force: true })
    yield* controlSocketOfVersion({
      socket: files.socket,
      egress,
      ...(version === 'before' ? undefined : { control: Number(version) })
    })

    return yield* Effect.never
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), BunRuntime.runMain)
