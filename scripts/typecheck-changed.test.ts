import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'

import { typecheckedPaths } from './typecheck-changed'

const script = `${import.meta.dir}/typecheck-changed.ts`

let fixture = ''

const project = (name: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = `${fixture}/${name}`

    yield* fs.makeDirectory(`${dir}/src`, { recursive: true })
    yield* fs.writeFileString(
      `${dir}/tsconfig.json`,
      '{"compilerOptions":{"strict":true,"noEmit":true,"types":[],"module":"ESNext","moduleResolution":"Bundler"},"include":["src/**/*.ts"]}'
    )

    for (const [file, source] of Object.entries(files)) yield* fs.writeFileString(`${dir}/${file}`, source)
  })

const runFs = <A, E>(program: Effect.Effect<A, E, FileSystem.FileSystem>) =>
  Effect.runPromise(program.pipe(Effect.provide(BunServices.layer)))

beforeAll(() =>
  runFs(
    Effect.gen(function* () {
      fixture = yield* (yield* FileSystem.FileSystem).makeTempDirectory({ prefix: 'kitman-typecheck-changed-' })

      yield* project('one', {
        'src/changed.ts':
          "import { imported } from './imported'\nexport const changed: number = imported\nexport const wrongInChanged: string = 1\n",
        'src/imported.ts': 'export const imported: number = 2\nexport const wrongInImported: string = 2\n',
        'src/clean.ts': "import { imported } from './imported'\nexport const clean: number = imported\n",
        'outside.ts': 'export const wrongOutsideProject: string = 3\n'
      })
      yield* project('two', { 'src/other.ts': 'export const wrongInOtherProject: string = 4\n' })
    })
  )
)

afterAll(() =>
  runFs(
    Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).remove(fixture, { recursive: true })
    })
  )
)

const typecheckChanged = (...files: string[]) => {
  const ran = Bun.spawnSync([process.execPath, script, ...files.map(file => `${fixture}/${file}`)], { cwd: fixture })

  return { exitCode: ran.exitCode, output: `${ran.stdout.toString()}${ran.stderr.toString()}` }
}

test('considers only .ts files of apps, packages, kits and scripts, outside apps/web and generated files', () => {
  expect(
    typecheckedPaths([
      'packages/core/src/index.ts',
      'apps/api/src/index.ts',
      'kits/software-engineering/kitman.config.ts',
      'scripts/lint-code.ts',
      'apps/web/server/api/health.ts',
      'packages/sdk/src/namespaces.generated.ts',
      'packages/core/src/data.json',
      'docs/example.ts',
      'release/runner/build-package.ts'
    ])
  ).toEqual([
    'packages/core/src/index.ts',
    'apps/api/src/index.ts',
    'kits/software-engineering/kitman.config.ts',
    'scripts/lint-code.ts'
  ])
})

test('reports the error of a changed file and not the errors of the files it imports', () => {
  const { exitCode, output } = typecheckChanged('one/src/changed.ts')

  expect(exitCode).toBe(1)
  expect(output).toContain('one/src/changed.ts')
  expect(output).not.toContain('imported.ts')
  expect(output).not.toContain('clean.ts')
})

test('passes when the changed files are clean, even though a file they import has an error', () => {
  expect(typecheckChanged('one/src/clean.ts')).toMatchObject({ exitCode: 0 })
})

test('checks changed files of several projects, each in its own project', () => {
  const { exitCode, output } = typecheckChanged('one/src/clean.ts', 'two/src/other.ts')

  expect(exitCode).toBe(1)
  expect(output).toContain('two/src/other.ts')
  expect(output).not.toContain('imported.ts')
})

test('skips a changed file that no project includes', () => {
  const { exitCode, output } = typecheckChanged('one/outside.ts')

  expect(exitCode).toBe(0)
  expect(output).toContain('outside.ts')
  expect(output).not.toContain('wrongOutsideProject')
})
