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

  it.effect('conflicts, rather than merging lines, when two branches change the same operation', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const repository = yield* contractsRepository(operationContractsFile(listTasks.schemas, listTasks.contracts))

      yield* repository.git('checkout', '--quiet', '-b', 'one')
      yield* repository.commit(
        'listTasks returns Teams',
        operationContractsFile(
          { ...listTasks.schemas, cccc: { type: 'object', title: 'Teams' } },
          { listTasks: { inputSchemaId: 'aaaa', outputSchemaId: 'cccc' } }
        )
      )

      yield* repository.git('checkout', '--quiet', 'main')
      yield* repository.git('checkout', '--quiet', '-b', 'two')
      yield* repository.commit(
        'listTasks returns Templates',
        operationContractsFile(
          { ...listTasks.schemas, cccd: { type: 'object', title: 'Templates' } },
          { listTasks: { inputSchemaId: 'aaaa', outputSchemaId: 'cccd' } }
        )
      )

      expect(yield* repository.gitExit('merge', '--no-edit', 'one')).not.toBe(0)
      expect(yield* repository.git('diff', '--name-only', '--diff-filter=U')).toBe(`${generatedPath}\n`)

      const merged = yield* fs.readFileString(repository.generated)
      expect(merged.split('\n').filter(line => line.includes('"listTasks"'))).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

/** A git repository with this repository's `.gitattributes` and `initial` as the generated contracts on `main`. */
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
    yield* fs.writeFileString(path.join(repository, '.gitattributes'), yield* fs.readFileString(gitAttributes))
    yield* git('init', '--quiet', '--initial-branch=main')
    yield* commit('base', initial)

    return { generated, git, gitExit, commit }
  })
