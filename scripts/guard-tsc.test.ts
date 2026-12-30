import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { guardTsc } from './guard-tsc'

const bin = (scope: string, version: string) => `${scope}/node_modules/.bun/typescript@${version}/typescript`

/** A checkout with a `typescript` of its own and another for a workspace, whose compilers print what they are given. */
const checkout = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-guard-tsc-' })
  const cached = `${root}/cached-tsc`

  yield* fs.writeFileString(cached, '#!/usr/bin/env node\nimport "../lib/tsc.js"\n')
  yield* fs.makeDirectory(`${root}/apps/web/node_modules`, { recursive: true })
  yield* fs.writeFileString(`${root}/apps/web/package.json`, '{}')

  for (const [version, type, at] of [
    ['7', 'module', `${root}/node_modules/typescript`],
    ['6', 'commonjs', `${root}/apps/web/node_modules/typescript`]
  ] as const) {
    const installed = bin(root, version)

    yield* fs.makeDirectory(`${installed}/bin`, { recursive: true })
    yield* fs.makeDirectory(`${installed}/lib`)
    yield* fs.writeFileString(`${installed}/package.json`, `{ "type": "${type}" }`)
    yield* fs.writeFileString(`${installed}/lib/tsc.js`, 'console.log(process.argv.slice(2).join(" "))')
    // As `bun install` puts it there: the file of Bun's cache.
    yield* fs.link(cached, `${installed}/bin/tsc`)
    yield* fs.symlink(installed, at)
  }

  yield* guardTsc(root)

  return {
    cached,
    tsc: (version: string, ...args: readonly string[]) => {
      const { exitCode, stdout, stderr } = Bun.spawnSync([`${bin(root, version)}/bin/tsc`, ...args])

      return { exitCode, stdout: stdout.toString().trim(), stderr: stderr.toString() }
    }
  }
})

const inCheckout = <A, E>(
  use: (given: Effect.Success<typeof checkout>) => Effect.Effect<A, E, FileSystem.FileSystem>
) => Effect.runPromise(checkout.pipe(Effect.flatMap(use), Effect.scoped, Effect.provide(BunServices.layer)))

test.each([
  [['--noEmit', '-p', 'packages/core'], 'bun check --no-script -p packages/core\n'],
  [['--project', 'packages/core', '--noemit'], 'bun check --no-script -p packages/core\n'],
  [['-noEmit', 'true'], 'bun check --no-script -p <workspace>\n']
])('refuses `tsc %p`, and names the command to run instead', (args, instead) =>
  inCheckout(({ tsc }) =>
    Effect.sync(() => {
      for (const version of ['6', '7']) {
        const refused = tsc(version, ...args)

        expect(refused).toMatchObject({ exitCode: 1, stdout: '' })
        expect(refused.stderr).toContain(instead)
        expect(refused.stderr).toContain('bun run typecheck')
      }
    })
  )
)

test.each([['-p types.json --emitDeclarationOnly'], ['--noEmit false -p types.json'], ['--version'], ['noEmit.ts']])(
  'leaves `tsc %s` to TypeScript',
  given =>
    inCheckout(({ tsc }) =>
      Effect.sync(() => {
        for (const version of ['6', '7'])
          expect(tsc(version, ...given.split(' '))).toEqual({ exitCode: 0, stdout: given, stderr: '' })
      })
    )
)

test("leaves the file in Bun's cache as it is, which other checkouts share", () =>
  inCheckout(({ cached }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      expect(yield* fs.readFileString(cached)).toBe('#!/usr/bin/env node\nimport "../lib/tsc.js"\n')
    })
  ))
