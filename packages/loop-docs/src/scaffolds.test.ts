import {
  exampleLoop,
  exampleTest,
  forkConfig,
  forkTest,
  replacedStep,
  scaffoldFiles
} from '@kitman-sh/cli/src/scaffold-files'
import { testLoop } from '@kitman-sh/sdk/loop'
import { officialMarketplaceReferences } from '@kitman/core'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import fix from '../examples/loops/fix'
import { regions } from './regions'

// Each scaffold runs its own `bun test` and typecheck.
setDefaultTimeout(120_000)

const packageRoot = path.resolve(import.meta.dirname, '..')

/** Scaffolds are written here, inside the package, so they resolve its dependencies as an installed Kit would. */
const scaffolds = path.join(packageRoot, '.scaffolds')

afterAll(() => rmSync(scaffolds, { recursive: true, force: true }))

const writeScaffold = (directory: string, files: { readonly [file: string]: string }) => {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true })
    writeFileSync(path.join(directory, file), content)
  }
}

const run = (command: string, args: readonly string[], cwd: string) => {
  const ran = spawnSync(command, args, { cwd, encoding: 'utf8' })

  return { status: ran.status, output: ran.stdout + ran.stderr }
}

const typechecked = (directory: string) => {
  writeFileSync(
    path.join(directory, 'tsconfig.json'),
    JSON.stringify({ extends: '../../tsconfig.json', include: ['**/*.ts'], exclude: [] })
  )

  return run('bun', ['check', '--no-script'], directory)
}

const example = (file: string) => readFileSync(path.join(packageRoot, 'examples', file), 'utf8')

const target = { apiUrl: 'https://kitman.acme.test', workspaceId: 'workspace-1' }

const forkable =
  officialMarketplaceReferences.find(kit => kit.package === '@kitman-sh/software-engineering')?.loops ?? []

describe('kitman init --kit', () => {
  test("scaffolds the guide's Loop of two Steps and its test", () => {
    expect(exampleLoop).toBe(
      example('loops/fix.ts')
        .split('\n')
        .filter(line => !/\/\/ #(end)?region/u.test(line))
        .join('\n')
    )
    expect(regions(example('loops/fix.test.ts'))).toContain(exampleTest)
  })

  test('scaffolds a Kit whose test passes and whose Loop typechecks', () => {
    const directory = path.join(scaffolds, 'init')

    writeScaffold(directory, scaffoldFiles('acme-kit', {}, target))

    const tested = run('bun', ['test'], directory)

    expect(tested.output).toContain(' 0 fail')
    expect(tested.status).toBe(0)
    expect(typechecked(directory).output).toContain('No type errors')
  })

  test('scaffolds a Loop whose checks pass, the second time from the journal', async () => {
    for (const { script } of fix.checks ?? []) {
      const first = await Effect.runPromise(testLoop(fix, script))
      const replayed = await Effect.runPromise(testLoop(fix, { ...script, journal: first.journal }))

      expect(Exit.isSuccess(first.result)).toBe(true)
      expect(replayed.steps).toEqual(first.steps)
      expect(replayed.activities).toEqual([])
    }
  })
})

describe('kitman loop fork', () => {
  test('scaffolds a fork of each shipped Loop that typechecks and whose test passes', () => {
    for (const { id } of forkable)
      writeScaffold(path.join(scaffolds, 'forks', id), {
        'kitman.config.ts': forkConfig(id),
        'kitman.config.test.ts': forkTest(id)
      })

    expect(typechecked(path.join(scaffolds, 'forks')).output).toContain('No type errors')

    const tested = run('bun', ['test', path.join(scaffolds, 'forks')], packageRoot)

    expect(tested.output).toContain(' 0 fail')
    expect(tested.status).toBe(0)
  })

  test('replaces a Step of every shipped Loop that defines one', () => {
    expect(forkable.filter(({ id }) => replacedStep(id) === undefined).map(({ id }) => id)).toEqual(['file-tasks'])
  })
})
