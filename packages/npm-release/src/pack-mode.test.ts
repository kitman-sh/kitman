import { expect, test } from 'bun:test'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { packPublicPackages, publicPackages, run } from './pack'

test('the packed CLI reads NODE_ENV at runtime', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()

      const write = (file: string, text: string) =>
        Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, text))

      yield* fs.makeDirectory(path.join(root, 'kits'))
      yield* fs.symlink(path.resolve(import.meta.dir, '../../../node_modules'), path.join(root, 'node_modules'))
      yield* write(path.join(root, 'package.json'), '{"name":"fixture"}')
      yield* write(path.join(root, 'tsconfig.base.json'), '{}')
      yield* write(path.join(root, 'LICENSE.md'), 'Fixture')

      for (const pkg of publicPackages) {
        const directory = path.join(root, pkg.directory)
        yield* write(path.join(directory, 'package.json'), JSON.stringify({ name: pkg.name }))

        for (const entry of Object.values(pkg.entries))
          yield* write(path.join(directory, entry), pkg.bin ? 'export const mode = process.env.NODE_ENV' : 'export {}')

        for (const asset of Object.values(pkg.assets ?? {})) yield* write(path.join(root, asset), '')
      }

      const packed = yield* packPublicPackages({ root, version: '0.0.0', out: path.join(root, 'out') })
      const source = yield* run('tar', ['-xzOf', packed.get('@kitman-sh/cli') ?? '', 'package/dist/index.js'], root)
      expect(source).toContain('process.env.NODE_ENV')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  ))
