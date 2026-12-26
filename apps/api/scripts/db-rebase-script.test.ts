import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'
import rootPackage from '../../../package.json'

// The `after-merge` command kitman.config.ts declares, which a base sync runs after merging the target in, given the target commit it merged.
const dbRebase = rootPackage.scripts['db:rebase']

describe('db:rebase', () => {
  it.effect('rebases the migrations onto the target, then regenerates the Code Mode contracts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-db-rebase-' })
      const calls = path.join(bin, 'calls')
      const bun = path.join(bin, 'bun')
      yield* fs.writeFileString(bun, `#!/bin/sh\necho "$*" >> '${calls}'\n`)
      yield* fs.chmod(bun, 0o755)

      const handle = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
        ChildProcess.make('sh', ['-c', `${dbRebase} "$@"`, 'sh', '--target', '0123abcd'], {
          stdin: 'ignore',
          env: { PATH: `${bin}:${yield* Config.String('PATH')}` },
          extendEnv: true
        })
      )

      const [output, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode], {
        concurrency: 2
      })

      expect({ exitCode, output }).toMatchObject({ exitCode: 0 })

      expect((yield* fs.readFileString(calls)).trim().split('\n')).toEqual([
        '--filter @kitman/db db:rebase --target 0123abcd',
        '--filter @kitman/api generate:code-mode-contracts'
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
