import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'
import { operationContractsFile } from './operation-contracts-file'

const generatedPath = 'packages/sdk/src/openapi-operation-contracts.generated.ts'

const task = { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } }

const withField = (name: string, after: string) => ({
  ...task,
  properties: Object.fromEntries(
    Object.entries(task.properties).flatMap(entry =>
      entry[0] === after ? [entry, [name, { type: 'number' }]] : [entry]
    )
  )
})

/** The contracts of operations that each take and return `schema`, by a hash as the generator makes them. */
const fileOf = (operations: { readonly [name: string]: { readonly [field: string]: JsonValue } }) =>
  operationContractsFile(
    Object.fromEntries(Object.entries(operations).map(([name, schema]) => [`hash of ${name}`, schema])),
    Object.fromEntries(
      Object.keys(operations).map(name => [
        name,
        { inputSchemaId: `hash of ${name}`, outputSchemaId: `hash of ${name}` }
      ])
    )
  )

const base = { getTask: task, listTasks: task }

/** What git makes of two branches from `base`: the merged file, or undefined for a conflict. */
const mergeOf = (one: string, two: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const repository = yield* contractsRepository(fileOf(base))

    yield* repository.git('checkout', '--quiet', '-b', 'one')
    yield* repository.commit('one', one)
    yield* repository.git('checkout', '--quiet', 'main')
    yield* repository.git('checkout', '--quiet', '-b', 'two')
    yield* repository.commit('two', two)

    return (yield* repository.gitExit('merge', '--no-edit', 'one')) === 0
      ? yield* fs.readFileString(repository.generated)
      : undefined
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('operationContractsFile', () => {
  it.effect('exports each schema by its operation, whatever characters it has', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-contracts-' })
      const schema = { ...task, description: 'A `Task`, "quoted", ${not} $code, \\n and \n — ›' }

      yield* fs.writeFileString(path.join(directory, 'contracts.ts'), fileOf({ getTask: schema }))

      const written = yield* Effect.promise(() => import(path.join(directory, 'contracts.ts')))

      expect(written.generatedOpenApiOperationContracts).toEqual({
        getTask: { inputSchemaId: 'getTask.input', outputSchemaId: 'getTask.output' }
      })
      expect(written.generatedOpenApiSchemas).toEqual({ 'getTask.input': schema, 'getTask.output': schema })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('merges two branches that each add an operation', () =>
    Effect.gen(function* () {
      const merged = yield* mergeOf(
        fileOf({ ...base, archiveTask: task }),
        fileOf({ ...base, updateTask: withField('done', 'id') })
      )

      expect(merged).toBe(fileOf({ ...base, archiveTask: task, updateTask: withField('done', 'id') }))
    })
  )

  it.effect('merges two branches that change a type the same operations use', () =>
    Effect.gen(function* () {
      const changed = (schema: typeof task) => ({ getTask: schema, listTasks: schema })
      const merged = yield* mergeOf(fileOf(changed(withField('a', 'id'))), fileOf(changed(withField('b', 'title'))))

      const both = {
        ...task,
        properties: { id: { type: 'string' }, a: { type: 'number' }, title: { type: 'string' }, b: { type: 'number' } }
      }

      expect(merged).toBe(fileOf(changed(both)))
    })
  )

  it.effect('conflicts when two branches change the same value', () =>
    Effect.gen(function* () {
      const described = (description: string) => fileOf({ ...base, listTasks: { ...task, type: description } })

      expect(yield* mergeOf(described('array'), described('string'))).toBeUndefined()
    })
  )
})

/** A git repository with `initial` as the generated contracts on `main`. */
const contractsRepository = (initial: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const repository = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-contracts-merge-' })
    const generated = path.join(repository, generatedPath)

    const run = (...args: string[]) =>
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            'git',
            [
              '-C',
              repository,
              '-c',
              'user.name=Kitman',
              '-c',
              'user.email=kitman@test',
              '-c',
              'commit.gpgsign=false',
              ...args
            ],
            { stdin: 'ignore' }
          )
        )

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode
          ],
          { concurrency: 3 }
        )

        return { output: `${stdout}${stderr}`, stdout, exitCode }
      }).pipe(Effect.scoped)

    const git = (...args: string[]) =>
      Effect.gen(function* () {
        const result = yield* run(...args)
        expect(result.exitCode, `git ${args.join(' ')}: ${result.output}`).toBe(0)

        return result.stdout
      })

    const gitExit = (...args: string[]) => Effect.map(run(...args), result => result.exitCode)

    const commit = (message: string, content: string) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(generated, content)
        yield* git('add', '--all')
        yield* git('commit', '--quiet', '-m', message)
      })

    yield* fs.makeDirectory(path.dirname(generated), { recursive: true })
    yield* git('init', '--quiet', '--initial-branch=main')
    yield* commit('base', initial)

    return { generated, git, gitExit, commit }
  })
