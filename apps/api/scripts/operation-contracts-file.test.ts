import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'
import { operationContractsFile } from './operation-contracts-file'

const generatedPath = 'packages/sdk/src/openapi-operation-contracts.generated.ts'

const gitAttributes = new URL('../../../.gitattributes', import.meta.url).pathname

const listTasks = {
  schemas: { aaaa: { type: 'object', title: 'ListTasksInput' }, bbbb: { type: 'array', title: 'Tasks' } },
  contracts: { listTasks: { inputSchemaId: 'aaaa', outputSchemaId: 'bbbb' } }
}

describe('operationContractsFile', () => {
  it('puts each schema and each operation on a line of its own', () => {
    const lines = operationContractsFile(listTasks.schemas, listTasks.contracts).split('\n')

    expect(lines.filter(line => line.includes('ListTasksInput'))).toHaveLength(1)
    expect(lines.filter(line => /\bTasks\b/u.test(line))).toHaveLength(1)
    expect(lines.filter(line => line.includes('listTasks'))).toHaveLength(1)
  })

  it.effect('merges two branches that each add an operation without a conflict', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repository = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-contracts-merge-' })
      const generated = path.join(repository, generatedPath)

      const git = (...args: string[]) =>
        Effect.gen(function* () {
          const handle = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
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

          expect(exitCode, `git ${args.join(' ')}: ${stdout}${stderr}`).toBe(0)

          return stdout
        }).pipe(Effect.scoped)

      const commit = (message: string, file: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(generated, file)
          yield* git('add', '--all')
          yield* git('commit', '--quiet', '-m', message)
        })

      yield* fs.makeDirectory(path.dirname(generated), { recursive: true })
      yield* fs.writeFileString(path.join(repository, '.gitattributes'), yield* fs.readFileString(gitAttributes))
      yield* git('init', '--quiet', '--initial-branch=main')
      yield* commit('base', operationContractsFile(listTasks.schemas, listTasks.contracts))

      // Neighbouring names and ids, so both branches insert their lines at the same place in the file.
      yield* git('checkout', '--quiet', '-b', 'one')
      yield* commit(
        'add listTeams',
        operationContractsFile(
          { ...listTasks.schemas, cccc: { type: 'object', title: 'Teams' } },
          { ...listTasks.contracts, listTeams: { inputSchemaId: 'aaaa', outputSchemaId: 'cccc' } }
        )
      )

      yield* git('checkout', '--quiet', 'main')
      yield* git('checkout', '--quiet', '-b', 'two')
      yield* commit(
        'add listTemplates',
        operationContractsFile(
          { ...listTasks.schemas, cccd: { type: 'object', title: 'Templates' } },
          { ...listTasks.contracts, listTemplates: { inputSchemaId: 'aaaa', outputSchemaId: 'cccd' } }
        )
      )

      yield* git('merge', '--no-edit', 'one')
      expect(yield* git('status', '--porcelain')).toBe('')

      const merged = yield* fs.readFileString(generated)
      expect(merged).not.toMatch(/^(<<<<<<<|=======|>>>>>>>)/mu)

      const module = yield* Effect.promise(() => import(generated))

      expect(module.generatedOpenApiSchemas).toEqual({
        ...listTasks.schemas,
        cccc: { type: 'object', title: 'Teams' },
        cccd: { type: 'object', title: 'Templates' }
      })

      expect(module.generatedOpenApiOperationContracts).toEqual({
        ...listTasks.contracts,
        listTeams: { inputSchemaId: 'aaaa', outputSchemaId: 'cccc' },
        listTemplates: { inputSchemaId: 'aaaa', outputSchemaId: 'cccd' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
