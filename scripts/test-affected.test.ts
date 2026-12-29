import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { runCommand } from './script'
import { restCommands } from './test-rest'
import {
  affectedCommands,
  changedFiles,
  commandArgv,
  isDocOnlyChange,
  mergeBase,
  needsDbMigrate,
  suites
} from './test-affected'

// Each fixture starts Vitest, which is slow on a busy machine.
setDefaultTimeout(60_000)

const root = `${import.meta.dir}/..`

const decodePackageScripts = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }))
)

const decodeReport = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ testResults: Schema.Array(Schema.Struct({ name: Schema.String })) }))
)

describe('affectedCommands', () => {
  test('has every suite of the whole run, and no other', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { scripts } = yield* decodePackageScripts(yield* fs.readFileString(`${root}/package.json`))

      const commandsOf = (script: string) =>
        [...(scripts[script] ?? '').matchAll(/'([^']+)'/gu)].flatMap(([, run = '']) => run.split(' && '))

      const commands = commandsOf('test:suites').flatMap(run => (run === 'bun run test:rest' ? restCommands : [run]))

      expect(suites.map(suite => suite.run).toSorted()).toEqual(commands.toSorted())
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

  test('narrows each runner to the imports of what changed, batches script tests, and runs a suite whole for a file it only reads', () => {
    const commands = affectedCommands('abc', ['kits/software-engineering/agents/reviewer.md'])

    if (commands === 'all') throw new Error('A Kit agent runs every test')

    expect(commands).toContain('bun run test:vitest --changed=abc')
    expect(commands).toContain('bun run --filter @kitman-sh/software-engineering test')
    expect(commands).not.toContain('bun packages/agent-runtime/scripts/generate-kitman-skill.ts --check')

    const batched = commands.filter(command => command.startsWith('bun test --timeout=60000 '))

    expect(batched).toHaveLength(1)
    expect(batched[0]).toContain('--changed=abc')
    expect(batched[0]).toContain('./scripts/token-report.test.ts')
    expect(batched[0]).toContain('./scripts/test-affected.test.ts')
    expect(commands.filter(command => command.startsWith('bun run test:token-report'))).toEqual([])
  })

  test('batches script tests matched by reads separately from --changed script tests', () => {
    const commands = affectedCommands('abc', ['scripts/lint-code.ts'])

    if (commands === 'all') throw new Error('A script change runs every test')

    const batched = commands.filter(command => command.startsWith('bun test --timeout=60000 '))

    expect(batched).toHaveLength(2)
    expect(batched[0]).toBe('bun test --timeout=60000 ./scripts/lint-code.test.ts')
    expect(batched[1]).toContain('--changed=abc')
    expect(batched[1]).not.toContain('./scripts/lint-code.test.ts')
    expect(batched[1]).toContain('./scripts/token-report.test.ts')
  })

  test('adds JUnit output flags to batched bun test commands when KITMAN_RUN_FILES_DIR is set', () => {
    expect(
      commandArgv(
        'bun test --timeout=60000 --changed=abc ./scripts/token-report.test.ts',
        Option.some('/tmp/run files')
      )
    ).toEqual([
      'bun',
      'test',
      '--timeout=60000',
      '--reporter=junit',
      '--reporter-outfile=/tmp/run files/scripts-junit.xml',
      '--changed=abc',
      './scripts/token-report.test.ts'
    ])

    expect(commandArgv('bun test --timeout=60000 ./scripts/lint-code.test.ts', Option.some('/tmp/run'))).toEqual([
      'bun',
      'test',
      '--timeout=60000',
      '--reporter=junit',
      '--reporter-outfile=/tmp/run/scripts-reads-junit.xml',
      './scripts/lint-code.test.ts'
    ])

    expect(commandArgv('bun test --timeout=60000 ./scripts/lint-code.test.ts', Option.none())).toEqual([
      'bun',
      'test',
      '--timeout=60000',
      './scripts/lint-code.test.ts'
    ])
  })

  test('adds --max-concurrency to batched bun test commands when a budget is given', () => {
    expect(commandArgv('bun test --timeout=60000 ./scripts/lint-code.test.ts', Option.none(), 2)).toEqual([
      'bun',
      'test',
      '--timeout=60000',
      '--max-concurrency=2',
      './scripts/lint-code.test.ts'
    ])

    expect(
      commandArgv('bun test --timeout=60000 --changed=abc ./scripts/token-report.test.ts', Option.some('/tmp/run'), 2)
    ).toEqual([
      'bun',
      'test',
      '--timeout=60000',
      '--max-concurrency=2',
      '--reporter=junit',
      '--reporter-outfile=/tmp/run/scripts-junit.xml',
      '--changed=abc',
      './scripts/token-report.test.ts'
    ])

    expect(commandArgv('bun run test:vitest --changed=abc', Option.none(), 2)).toEqual([
      'bun',
      'run',
      'test:vitest',
      '--changed=abc'
    ])
  })

  test('skips all suites for unreferenced docs, while keeping docs that tests or generators read', () => {
    expect(isDocOnlyChange(['docs/adr/0001-a.md', 'docs/adr/0002-b.md'])).toBe(true)
    expect(isDocOnlyChange(['docs/agents/development.md'])).toBe(true)
    expect(affectedCommands('abc', ['docs/adr/0001-a.md', 'docs/adr/0002-b.md'])).toEqual([])

    expect(isDocOnlyChange(['docs/loops/authoring.md'])).toBe(false)
    expect(isDocOnlyChange(['docs/operations/deploy.md'])).toBe(false)
    expect(isDocOnlyChange(['docs/research/environments/project-types.md'])).toBe(false)
    expect(isDocOnlyChange(['README.md'])).toBe(false)
    expect(isDocOnlyChange(['kits/software-engineering/agents/reviewer.md'])).toBe(false)
  })

  test('skips db:migrate when every changed file is in non-DB paths or markdown', () => {
    expect(
      needsDbMigrate([
        'docs/adr/0001-a.md',
        '.github/workflows/ci.yml',
        'apps/site/app/pages/index.vue',
        'apps/desktop/src/main.ts',
        'kits/software-engineering/src/build.ts',
        'scripts/lint-code.ts',
        'README.md'
      ])
    ).toBe(false)

    expect(needsDbMigrate([])).toBe(false)
    expect(needsDbMigrate(['docs/a.md', 'packages/db/src/schema/tasks.ts'])).toBe(true)
    expect(needsDbMigrate(['apps/api/src/routes/tasks.ts'])).toBe(true)
    expect(needsDbMigrate(['apps/web/app/pages/index.vue'])).toBe(true)
  })

  test('runs every test for a change to the workspaces or the test setup, and none for no change', () => {
    expect(affectedCommands('abc', ['packages/core/package.json'])).toBe('all')
    expect(affectedCommands('abc', ['docs/a.md', 'bun.lock'])).toBe('all')
    expect(affectedCommands('abc', [])).toEqual([])
  })
})

/** A repository of two workspaces, `core` and `web`, whose `main` is pushed to an origin, with this one's packages. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-affected-origin-' })
  const repo = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-affected-' })

  const git = (...args: string[]) =>
    runCommand('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])

  const write = (files: Readonly<Record<string, string>>) =>
    Effect.forEach(
      Object.entries(files),
      ([file, text]) =>
        fs
          .makeDirectory(path.dirname(path.join(repo, file)), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(path.join(repo, file), text))),
      { discard: true }
    )

  const testing = (module: string) =>
    `import { expect, it } from 'vitest'\nimport { value } from '${module}'\nit('has a value', () => expect(value).toBeGreaterThan(0))\n`

  const cachingIn = (settings = '') =>
    `export default { test: { ${settings}fsModuleCachePath: \`\${import.meta.dirname}/.vitest-cache\` } }\n`

  yield* fs.symlink(path.join(root, 'node_modules'), path.join(repo, 'node_modules'))

  yield* write({
    '.gitignore': 'node_modules\n.vitest-cache\n',
    // Its own module caches: the one in the shared node_modules is cleared by any other Vitest that starts meanwhile.
    'vitest.config.js': cachingIn("projects: ['core', 'web'], "),
    'core/vitest.config.js': cachingIn(),
    'web/vitest.config.js': cachingIn(),
    'core/package.json': '{ "name": "core", "type": "module" }',
    'web/package.json': '{ "name": "web", "type": "module" }',
    'core/a.ts': 'export const value = 1\n',
    'core/b.ts': 'export const value = 2\n',
    'web/page.ts': "export { value } from '../core/a'\n",
    'core/a.test.ts': testing('./a'),
    'core/b.test.ts': testing('./b'),
    'web/page.test.ts': testing('./page'),
    'web/other.test.ts': testing('../core/b'),
    'README.md': 'read me\n'
  })

  yield* git('init', '--quiet', '--initial-branch', 'main')
  yield* git('add', '.')
  yield* git('commit', '--quiet', '-m', 'base')
  yield* git('init', '--quiet', '--bare', origin)
  yield* git('remote', 'add', 'origin', origin)
  yield* git('push', '--quiet', 'origin', 'main')
  yield* git('switch', '--quiet', '-c', 'feature')

  /** The test files Vitest runs for what changed. */
  const ran = Effect.gen(function* () {
    const base = Option.getOrThrow(yield* mergeBase(repo, Option.none()))
    const report = path.join(origin, 'report.json')

    const vitest = Bun.spawnSync(
      [
        'bun',
        '--bun',
        'vitest',
        'run',
        `--changed=${base}`,
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${report}`
      ],
      { cwd: repo }
    )

    expect(vitest.exitCode, `${vitest.stdout.toString()}${vitest.stderr.toString()}`).toBe(0)

    const { testResults } = yield* decodeReport(yield* fs.readFileString(report))

    return testResults.map(result => path.relative(repo, result.name)).toSorted()
  })

  /** How many modules the cache folder in `directory` holds, beside Vitest's own notes on it. */
  const cachedModules = (directory: string) =>
    fs
      .readDirectory(path.join(repo, directory, '.vitest-cache'))
      .pipe(Effect.map(entries => entries.filter(entry => /^[0-9a-f]{40}$/u.test(entry)).length))

  return { repo, git, write, ran, cachedModules }
})

const inFixture = <A, E>(use: (made: Effect.Success<typeof fixture>) => Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(Effect.flatMap(fixture, use).pipe(Effect.scoped, Effect.provide(BunServices.layer)))

describe('a change on a branch', () => {
  test('runs the tests that import a changed module, directly or through another workspace, and no others', () =>
    inFixture(({ git, write, ran, cachedModules }) =>
      Effect.gen(function* () {
        yield* write({ 'core/a.ts': 'export const value = 3\n' })
        expect(yield* ran).toEqual(['core/a.test.ts', 'web/page.test.ts'])
        expect(yield* cachedModules('core')).toBeGreaterThan(0)
        expect(yield* cachedModules('web')).toBeGreaterThan(0)
        expect(yield* cachedModules('.')).toBe(0)

        yield* git('commit', '--quiet', '--all', '-m', 'change a')
        expect(yield* ran).toEqual(['core/a.test.ts', 'web/page.test.ts'])
      })
    ))

  test('runs no test and passes when nothing imports what changed', () =>
    inFixture(({ write, ran }) =>
      Effect.gen(function* () {
        yield* write({ 'README.md': 'changed\n' })
        expect(yield* ran).toEqual([])
      })
    ))

  test('is read from the merge base, so commits only the target has are left out, with uncommitted files', () =>
    inFixture(({ repo, git, write }) =>
      Effect.gen(function* () {
        const forked = yield* git('rev-parse', 'main')

        yield* git('switch', '--quiet', 'main')
        yield* write({ 'core/b.ts': 'export const value = 9\n' })
        yield* git('commit', '--quiet', '--all', '-m', 'target moved')
        const target = yield* git('rev-parse', 'HEAD')
        yield* git('switch', '--quiet', 'feature')
        yield* write({ 'web/new file.ts': 'export {}\n', 'core/a.ts': 'export const value = 4\n' })

        const base = yield* mergeBase(repo, Option.some(target))

        expect(base).toEqual(Option.some(forked))
        expect(yield* changedFiles(repo, forked)).toEqual(['core/a.ts', 'web/new file.ts'])
        expect(yield* mergeBase(repo, Option.some('no-such-commit'))).toEqual(Option.none())
      })
    ))
})
