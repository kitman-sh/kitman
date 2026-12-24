import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { bunTestPlan, startedWithoutEnvFile } from './test-plan'
import { bunTestWorkspaces } from './test-workspaces'

const root = '/repo'

const parallel = (env: Record<string, string>) =>
  bunTestPlan([], env, root).args.find(arg => arg.startsWith('--parallel='))

const workspaceArgs = (args: readonly string[]) => args.filter(arg => bunTestWorkspaces.some(dir => arg.endsWith(dir)))

describe('the worker cap', () => {
  test('comes from TEST_MAX_WORKERS first', () => {
    expect(parallel({ TEST_MAX_WORKERS: '3', VITEST_MAX_WORKERS: '5', GOMAXPROCS: '7' })).toBe('--parallel=3')
  })

  test('falls back to VITEST_MAX_WORKERS when TEST_MAX_WORKERS is unset', () => {
    expect(parallel({ VITEST_MAX_WORKERS: '5', GOMAXPROCS: '7' })).toBe('--parallel=5')
    expect(parallel({ TEST_MAX_WORKERS: '', VITEST_MAX_WORKERS: '5', GOMAXPROCS: '7' })).toBe('--parallel=5')
  })

  test('falls back to GOMAXPROCS when both are unset', () => {
    expect(parallel({ GOMAXPROCS: '7' })).toBe('--parallel=7')
  })

  test('is 8 when none is set', () => {
    expect(parallel({})).toBe('--parallel=8')
  })
})

describe('what bun test runs', () => {
  test('is every migrated workspace when given no paths', () => {
    const { args } = bunTestPlan([], {}, root)

    expect(workspaceArgs(args)).toEqual(bunTestWorkspaces.map(dir => `${root}/${dir}`))
    expect(args).toEqual(
      expect.arrayContaining(['--isolate=modules', '--timeout=60000', `--preload=${root}/scripts/test-preload.ts`])
    )
  })

  test('is the package it starts in when given no paths there', () => {
    const { args } = bunTestPlan(['--bail=1'], {}, root, `${root}/packages/core`)

    expect(workspaceArgs(args)).toEqual([`${root}/packages/core`])
  })

  test('is only the paths given in a package', () => {
    const { args } = bunTestPlan(['src/deploy.test.ts'], {}, root, `${root}/packages/core`)

    expect(args.at(-1)).toBe('src/deploy.test.ts')
    expect(workspaceArgs(args)).toEqual([])
  })

  test('is the file list alone with --files-from', () => {
    const { args } = bunTestPlan(['--files-from=affected.txt'], {}, root)

    expect(args).toContain('--files-from=affected.txt')
    expect(workspaceArgs(args)).toEqual([])
  })

  test('is the paths given', () => {
    const { args } = bunTestPlan(['./packages/core/src/deploy.test.ts'], {}, root)

    expect(args.at(-1)).toBe('./packages/core/src/deploy.test.ts')
    expect(workspaceArgs(args)).toEqual([])
  })

  test('loads no .env, keeping other BUN_OPTIONS', () => {
    expect(bunTestPlan([], {}, root).env.BUN_OPTIONS).toBe('--no-env-file')
    expect(bunTestPlan([], { BUN_OPTIONS: '--smol' }, root).env.BUN_OPTIONS).toBe('--smol --no-env-file')
    expect(bunTestPlan([], { BUN_OPTIONS: '--no-env-file' }, root).env.BUN_OPTIONS).toBe('--no-env-file')
  })

  test('writes JUnit only under a Kitman check', () => {
    expect(bunTestPlan([], {}, root).args.some(arg => arg.startsWith('--reporter'))).toBe(false)
    expect(bunTestPlan([], { KITMAN_RUN_FILES_DIR: '/files' }, root).args).toEqual(
      expect.arrayContaining(['--reporter=junit', '--reporter-outfile=/files/bun-test-junit.xml'])
    )
  })
})

describe('startup without a .env', () => {
  test('holds when no file Bun reads at startup is present', () => {
    expect(startedWithoutEnvFile([], [])).toBe(true)
  })

  test('holds for a present .env when Bun was started with --no-env-file', () => {
    expect(startedWithoutEnvFile(['--no-env-file'], ['.env'])).toBe(true)
  })

  test('fails for a present .env without --no-env-file, whatever process.env says', () => {
    expect(startedWithoutEnvFile([], ['.env'])).toBe(false)
  })

  test('fails when an --env-file was named', () => {
    expect(startedWithoutEnvFile(['--env-file=db.env'], [])).toBe(false)
    expect(startedWithoutEnvFile(['--no-env-file', '--env-file', 'db.env'], [])).toBe(false)
  })
})

const scripts = ['script.ts', 'test.ts', 'test-plan.ts', 'test-preload.ts', 'test-workspaces.ts', 'thread-budget.ts']

/** A tree holding the harness and packages/sample, with neither packages/db nor apps/mcp unless `files` adds them. */
const runInTree = <A>(
  files: Readonly<Record<string, string>>,
  copies: Readonly<Record<string, string>>,
  run: (tree: string) => A
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const tree = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-harness-' })

        yield* fs.makeDirectory(`${tree}/scripts`)
        yield* fs.makeDirectory(`${tree}/packages/sample`, { recursive: true })
        yield* fs.symlink(`${import.meta.dir}/../node_modules`, `${tree}/node_modules`)
        yield* Effect.forEach(scripts, script =>
          fs.copyFile(`${import.meta.dir}/${script}`, `${tree}/scripts/${script}`)
        )
        yield* Effect.forEach(Object.entries(copies), ([to, from]) =>
          fs.copyFile(`${import.meta.dir}/../${from}`, `${tree}/${to}`)
        )
        yield* Effect.forEach(Object.entries(files), ([name, content]) =>
          Effect.andThen(
            fs.makeDirectory(path.dirname(`${tree}/${name}`), { recursive: true }),
            fs.writeFileString(`${tree}/${name}`, content)
          )
        )

        const result = run(tree)
        const junitFile = `${tree}/bun-test-junit.xml`
        const junit = (yield* fs.exists(junitFile)) ? yield* fs.readFileString(junitFile) : undefined

        return { result, junit }
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

const spawn = (command: string[], cwd: string, env: Record<string, string | undefined> = {}) => {
  const ran = Bun.spawnSync(command, {
    cwd,
    env: { ...Bun.env, KITMAN_RUN_FILES_DIR: undefined, BUN_OPTIONS: undefined, ...env }
  })

  return { exitCode: ran.exitCode, output: ran.stdout.toString() + ran.stderr.toString() }
}

test(
  'scripts/test.ts and its preload run in a tree with neither packages/db nor apps/mcp',
  () =>
    runInTree(
      {
        'packages/sample/sample.test.ts': "import { expect, it } from 'vitest'\nit('runs', () => expect(1).toBe(1))\n"
      },
      {},
      tree => spawn([process.execPath, 'scripts/test.ts', './packages/sample'], tree, { KITMAN_RUN_FILES_DIR: tree })
    ).then(({ result, junit }) => {
      expect(result.output).toContain('1 pass')
      expect(result.exitCode).toBe(0)
      expect(junit).toContain('name="runs"')
    }),
  60_000
)

test(
  "a migrated package's test script runs only the file it is given",
  () =>
    runInTree(
      {
        'packages/sample/one.test.ts': "import { it } from 'vitest'\nit('one', () => {})\n",
        'packages/sample/two.test.ts': "import { it } from 'vitest'\nit('two', () => {})\n"
      },
      { 'packages/sample/package.json': 'packages/core/package.json' },
      tree => {
        const script = [process.execPath, 'run', 'test']

        return {
          whole: spawn(script, `${tree}/packages/sample`),
          focused: spawn([...script, 'one.test.ts'], `${tree}/packages/sample`)
        }
      }
    ).then(({ result: { whole, focused } }) => {
      expect(whole.output).toContain('2 pass')
      expect(focused.output).toContain('1 pass')
    }),
  60_000
)

describe("@effect/vitest's it", () => {
  const runSample = (source: string) =>
    runInTree(
      { 'packages/sample/sample.test.ts': `import { expect, it, layer } from '@effect/vitest'\n${source}` },
      {},
      // bun test refuses it.only in CI; only CI=false overrides GITLAB_CI and GITHUB_ACTIONS.
      tree => spawn([process.execPath, 'scripts/test.ts', './packages/sample'], tree, { CI: 'false' })
    ).then(({ result }) => result)

  const modifiers = (it: string) => `
    ${it}.skip('skip', () => expect(1).toBe(2))
    ${it}.skip.each([1, 2])('skip each %s', () => expect(1).toBe(2))
    ${it}.todo('todo')
    ${it}.fails('fails', () => expect(1).toBe(2))
    ${it}.concurrent('concurrent', () => expect(1).toBe(1))
    ${it}.concurrent.each([1, 2])('concurrent each %s', n => expect(n).toBeLessThan(3))
    ${it}.sequential('sequential', () => expect(1).toBe(1))
  `

  test.each([
    ['at the top level', modifiers('it')],
    [
      'in a layer block',
      `import * as Layer from 'effect/Layer'\nlayer(Layer.empty)('block', it => {${modifiers('it')}})`
    ]
  ])(
    'runs its modifiers %s',
    (_, source) =>
      runSample(source).then(({ exitCode, output }) => {
        expect(output).toContain('5 pass')
        expect(output).toContain('3 skip')
        expect(output).toContain('1 todo')
        expect(output).toContain('0 fail')
        expect(exitCode).toBe(0)
      }),
    60_000
  )

  test(
    'runs a beforeAll that returns a promise, an Effect or a cleanup',
    () =>
      runSample(`
        import { afterAll, beforeAll, describe } from '@effect/vitest'
        import * as Effect from 'effect/Effect'
        const seen: string[] = []
        const release = (name: string) => Effect.sync(() => seen.push(name))
        describe('hooks', () => {
          beforeAll(() => Promise.resolve().then(() => void seen.push('promise')))
          beforeAll(() => Effect.acquireRelease(release('effect'), () => release('released')))
          beforeAll(() => () => void seen.push('cleaned'))
          it('sees them', () => expect(seen).toEqual(['promise', 'effect']))
        })
        it('sees their cleanups', () => expect(seen.toSorted()).toEqual(['cleaned', 'effect', 'promise', 'released']))
      `).then(({ exitCode, output }) => {
        expect(output).toContain('2 pass')
        expect(output).toContain('0 fail')
        expect(exitCode).toBe(0)
      }),
    60_000
  )

  test(
    'focuses the tests given to only',
    () =>
      runSample(`
        it('unfocused', () => expect(1).toBe(2))
        it.only('only', () => expect(1).toBe(1))
        it.only.each([1, 2])('only each %s', n => expect(n).toBeLessThan(3))
      `).then(({ exitCode, output }) => {
        expect(output).toContain('3 pass')
        expect(output).toContain('0 fail')
        expect(exitCode).toBe(0)
      }),
    60_000
  )
})

describe('a .env', () => {
  const probe = 'KITMAN_TEST_HARNESS_ENV_PROBE'

  const sampleTest = {
    'packages/sample/sample.test.ts': `import { expect, it } from 'vitest'\nit('sees no .env', () => expect(process.env.${probe}).toBeUndefined())\n`
  }

  // A .env cannot vouch for itself by setting BUN_OPTIONS: Bun reads that before loading it.
  const files = {
    '.env': `${probe}=root\nBUN_OPTIONS=--no-env-file\n`,
    'packages/sample/.env': `${probe}=package\n`,
    ...sampleTest
  }

  // The repository's own scripts: the root test:bun and a migrated package's test.
  const copies = { 'package.json': 'package.json', 'packages/sample/package.json': 'packages/core/package.json' }

  test(
    'does not reach bun test from the root test:bun script',
    () =>
      runInTree(files, copies, tree => spawn([process.execPath, 'run', 'test:bun', './packages/sample'], tree)).then(
        ({ result }) => {
          expect(result.output).toContain('1 pass')
          expect(result.exitCode).toBe(0)
        }
      ),
    60_000
  )

  test(
    "does not reach bun test from a migrated package's test script",
    () =>
      runInTree(files, copies, tree => spawn([process.execPath, 'run', 'test'], `${tree}/packages/sample`)).then(
        ({ result }) => {
          expect(result.output).toContain('1 pass')
          expect(result.exitCode).toBe(0)
        }
      ),
    60_000
  )

  test(
    'does not reach bun test from `bun --no-env-file scripts/test.ts`',
    () =>
      runInTree(files, copies, tree =>
        spawn([process.execPath, '--no-env-file', 'scripts/test.ts', './packages/sample'], tree)
      ).then(({ result }) => {
        expect(result.output).toContain('1 pass')
        expect(result.exitCode).toBe(0)
      }),
    60_000
  )

  test(
    'does not reach the trash drop from `bun --no-env-file scripts/test.ts`',
    () =>
      runInTree(
        {
          ...files,
          'packages/db/src/migration-test-global-setup.ts': `import { spawnSync } from 'node:child_process'
export const setup = () => console.log('trash drop sees', String(spawnSync('bun', ['-p', 'process.env.${probe}']).stdout))\n`
        },
        copies,
        tree => spawn([process.execPath, '--no-env-file', 'scripts/test.ts', './packages/sample'], tree)
      ).then(({ result }) => {
        expect(result.output).toContain('trash drop sees undefined')
        expect(result.exitCode).toBe(0)
      }),
    60_000
  )

  test.each([
    ['.env', undefined],
    ['.env.local', undefined],
    ['.env.development', undefined],
    ['.env.development.local', undefined],
    ['.env.production', 'production'],
    ['.env.production.local', 'production'],
    ['.env.test', 'test'],
    ['.env.test.local', 'test']
  ])(
    'stops the harness when it was started loading %s',
    (envFile, nodeEnv) =>
      runInTree({ ...sampleTest, [envFile]: `${probe}=root\n` }, copies, tree => {
        const env = { NODE_ENV: nodeEnv }

        return {
          loaded: spawn([process.execPath, '-p', `process.env.${probe}`], tree, env).output.trim(),
          harness: spawn([process.execPath, 'scripts/test.ts', './packages/sample'], tree, env)
        }
      }).then(({ result: { loaded, harness } }) => {
        expect(loaded).toBe('root')
        expect(harness.output).toContain('bun --no-env-file scripts/test.ts')
        expect(harness.output).not.toContain('pass')
        expect(harness.exitCode).not.toBe(0)
      }),
    60_000
  )
})
