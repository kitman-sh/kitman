import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, test } from 'bun:test'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { lintPlan } from './lint-shards'
import { threadBudget, withThreads } from './thread-budget'

// oxlint picks a compact reporter when it sees an agent's variables, so the test runs as a CI job does.
const agentVariable =
  /^(AI_AGENT|OPENCODE|CLAUDECODE|CLAUDE_CODE|REPL_ID|GEMINI_CLI|CODEX_|COPILOT_CLI|JUNIE_|CURSOR_AGENT)/

const ciEnv = {
  ...Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !agentVariable.test(name))),
  CI: 'true'
}

const lintFixture = (source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-lint-code-' })
    const file = `${dir}/fixture.ts`

    yield* fs.writeFileString(file, source)

    const linter = yield* spawner.spawn(
      ChildProcess.make('bun', [`${import.meta.dir}/lint-code.ts`, dir], { env: ciEnv, extendEnv: false })
    )

    const [output, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(linter.all)), linter.exitCode], {
      concurrency: 2
    })

    return { dir, file, exitCode: Number(exitCode), lines: output.split('\n') }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

test(
  'prints each diagnostic of a failing run as file:line:col, rule and message, and fails',
  () =>
    lintFixture('const a = 1\nconst b = 2\nconst c = 3\n\nexport { a, b, c }\n').then(
      ({ dir, file, exitCode, lines }) => {
        expect(exitCode).toBe(1)
        expect(lines).toEqual(
          expect.arrayContaining([
            `${file}:2:1: error anti-slop(require-readable-spacing): Expected blank line before this statement.`,
            `${file}:3:1: error anti-slop(require-readable-spacing): Expected blank line before this statement.`,
            `lint:code: oxlint on ${dir} exited with 1`
          ])
        )
      }
    ),
  60_000
)

test(
  'refuses node:zlib and the compression streams outside the Compression module',
  () =>
    lintFixture(
      "import { gzip } from 'node:zlib'\n\nconst stream = new DecompressionStream('gzip')\n\nconst packed = Bun.zstdCompressSync('text')\n\nexport { gzip, packed, stream }\n"
    ).then(({ file, exitCode, lines }) => {
      expect(exitCode).toBe(1)
      expect(lines).toEqual(
        expect.arrayContaining([
          expect.stringContaining(`${file}:1:1: error eslint(no-restricted-imports)`),
          expect.stringContaining(`${file}:3:20: error eslint(no-restricted-globals)`),
          expect.stringContaining(`${file}:5:16: error eslint(no-restricted-properties)`)
        ])
      )
    }),
  60_000
)

test(
  'refuses an Atom.family inside another family, however deep, and takes innerFamily there',
  () =>
    lintFixture(
      [
        "import { Atom } from '@effect/atom-vue'",
        "import { innerFamily } from './inner-family'",
        '',
        'export const nested = Atom.family((_a: string) => Atom.family((_b: string) => Atom.make(1)))',
        '',
        'export const deep = Atom.family((_a: string) =>',
        '  innerFamily((_b: string) => Atom.family((_c: string) => Atom.make(1)))',
        ')',
        '',
        'export const held = Atom.family((_a: string) => innerFamily((_b: string) => Atom.make(1)))',
        '',
        'export const beside = Atom.family((_a: string) => Atom.make(1))',
        ''
      ].join('\n')
    ).then(({ file, exitCode, lines }) => {
      expect(exitCode).toBe(1)
      expect(
        lines.filter(line => line.includes('no-nested-atom-family')).map(line => line.slice(0, line.indexOf(' error ')))
      ).toEqual([`${file}:4:51:`, `${file}:7:31:`])
    }),
  60_000
)

test(
  'passes a clean run',
  () =>
    lintFixture('const a = 1\n\nexport { a }\n').then(({ exitCode, lines }) => {
      expect(exitCode).toBe(0)
      expect(lines.filter(line => line.includes(' error '))).toEqual([])
    }),
  60_000
)

test('reads a thread budget variable as a positive whole number, and anything else as no budget', () => {
  expect(threadBudget('3')).toBe(3)
  expect(threadBudget(undefined)).toBeUndefined()
  expect(threadBudget('')).toBeUndefined()
  expect(threadBudget('0')).toBeUndefined()
  expect(threadBudget('-2')).toBeUndefined()
  expect(threadBudget('2.5')).toBeUndefined()
  expect(threadBudget('many')).toBeUndefined()
  expect(threadBudget('1'.padEnd(22, '0'))).toBeUndefined()
  expect(threadBudget('9'.repeat(309))).toBeUndefined()
})

const PackageScripts = Schema.fromJsonString(
  Schema.Struct({ scripts: Schema.Struct({ format: Schema.String, 'format:check': Schema.String }) })
)

const threadsOf = (args: readonly string[]) => {
  const joined = args.find(arg => arg.startsWith('--threads='))

  return joined === undefined ? undefined : Number(joined.slice('--threads='.length))
}

test('lint:code under a budget of 3 keeps every oxlint and its type-aware helper within 3 threads at once', () => {
  for (const requested of [[], ['scripts']]) {
    const { concurrency, runs } = lintPlan(requested, 3)

    const perRun = runs.map(({ args, env }) => {
      const threads = threadsOf(args)

      expect(threads).toBeDefined()
      expect(env).toEqual({ GOMAXPROCS: String(threads), RAYON_NUM_THREADS: String(threads) })

      return threads ?? Number.POSITIVE_INFINITY
    })

    expect(Math.min(concurrency, runs.length) * Math.max(...perRun)).toBeLessThanOrEqual(3)
  }

  for (const budget of [1, 2, 4, 5, 8, 24]) {
    const { concurrency, runs } = lintPlan([], budget)

    expect(
      Math.min(concurrency, runs.length) * Math.max(...runs.map(run => threadsOf(run.args) ?? 0))
    ).toBeLessThanOrEqual(budget)
  }
})

// oxlint's JS plugin host thread runs beside its own threads, so a shard given 1 or 2 threads uses more cores.
test('lint:code gives each shard it runs at once 2 of the budget, one of them for the JS plugin host, and runs 3 at most', () => {
  const at = (budget: number) => {
    const { concurrency, runs } = lintPlan([], budget)

    const of = (values: readonly (number | string | undefined)[]) => [...new Set(values)]

    return {
      concurrency,
      threads: of(runs.map(run => threadsOf(run.args))),
      helper: of(runs.map(run => run.env.GOMAXPROCS))
    }
  }

  expect(at(1)).toEqual({ concurrency: 1, threads: [1], helper: ['1'] })
  expect(at(2)).toEqual({ concurrency: 1, threads: [1], helper: ['2'] })
  expect(at(3)).toEqual({ concurrency: 1, threads: [3], helper: ['3'] })
  expect(at(4)).toEqual({ concurrency: 2, threads: [1], helper: ['1'] })
  expect(at(5)).toEqual({ concurrency: 2, threads: [1], helper: ['1'] })
  expect(at(6)).toEqual({ concurrency: 3, threads: [1], helper: ['1'] })
  expect(at(9)).toEqual({ concurrency: 3, threads: [3], helper: ['3'] })
  expect(at(24)).toEqual({ concurrency: 3, threads: [8], helper: ['8'] })
})

test('lint:code lints all that format covers, each workspace in one shard', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = `${import.meta.dir}/..`
    const { scripts } = yield* Schema.decodeEffect(PackageScripts)(yield* fs.readFileString(`${root}/package.json`))
    const isOption = (arg: string) => arg.startsWith('--')

    const shards = lintPlan([], 24).runs.map(({ shard }) => shard)
    const rest = shards.filter(shard => shard.some(isOption))
    const named = shards.filter(shard => !rest.includes(shard)).flat()

    expect(rest).toHaveLength(1)
    expect(rest[0]?.filter(arg => !isOption(arg))).toEqual(
      scripts.format.split(' ').filter(arg => arg !== 'oxfmt' && !arg.endsWith('.json'))
    )
    expect(rest[0]?.filter(isOption).toSorted()).toEqual(named.map(dir => `--ignore-pattern=${dir}`).toSorted())
    expect(new Set(named).size).toBe(named.length)

    for (const dir of named) expect(yield* fs.exists(`${root}/${dir}/package.json`)).toBe(true)
  }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

test('lint:code under a budget of 2 leaves oxlint a thread for its JS plugin host and its helper both', () => {
  const { concurrency, runs } = lintPlan([], 2)

  expect(concurrency).toBe(1)

  for (const { args, env } of runs) {
    expect(threadsOf(args)).toBe(1)
    expect(env).toEqual({ GOMAXPROCS: '2', RAYON_NUM_THREADS: '2' })
  }
})

test('lint:code passes each shard to oxlint type-aware, with its threads', () => {
  const { runs } = lintPlan([], 24)

  expect(runs).toHaveLength(6)

  for (const { shard, args } of runs)
    expect(args).toEqual([
      '--tsrs-lint',
      'oxlint',
      '--type-aware',
      ...shard,
      '--report-unused-disable-directives',
      '--format=agent',
      '--threads=8'
    ])
})

test("adds a budget as an option, keeps a caller's lower --threads, and caps a higher one", () => {
  expect(withThreads(['apps'], 3)).toEqual(['apps', '--threads=3'])
  expect(withThreads(['apps', '--', 'file'], 3)).toEqual(['apps', '--threads=3', '--', 'file'])
  expect(withThreads(['apps', '--threads=2'], 3)).toEqual(['apps', '--threads=2'])
  expect(withThreads(['apps', '--threads', '2'], 3)).toEqual(['apps', '--threads', '2'])
  expect(withThreads(['apps', '--threads=4', '--check'], 3)).toEqual(['apps', '--threads=3', '--check'])
  expect(withThreads(['apps', '--threads', '4', '--check'], 3)).toEqual(['apps', '--threads=3', '--check'])
  expect(withThreads(['apps', '--threads', '--', 'file'], 3)).toEqual(['apps', '--threads=3', '--', 'file'])
  expect(withThreads(['apps', '--threads=4'], undefined)).toEqual(['apps', '--threads=4'])
  expect(withThreads(['apps'], undefined)).toEqual(['apps'])
})

test('format:check checks the same files as format, through the thread budget wrapper', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const { scripts } = yield* Schema.decodeEffect(PackageScripts)(
      yield* fs.readFileString(`${import.meta.dir}/../package.json`)
    )

    expect(scripts['format:check']).toBe(
      `bun scripts/with-threads.ts ${scripts.format.replace(/^oxfmt /, 'oxfmt --check ')}`
    )
  }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

const withThreadsCommand = (command: readonly string[], env: Record<string, string>) => {
  const { GOMAXPROCS: _, ...inherited } = Bun.env

  // --no-env-file keeps a local .env from setting GOMAXPROCS for the wrapper.
  return ChildProcess.make('bun', ['--no-env-file', `${import.meta.dir}/with-threads.ts`, ...command], {
    env: { ...inherited, ...env },
    extendEnv: false
  })
}

const runWithThreads = (env: Record<string, string>, args: readonly string[] = []) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(withThreadsCommand(['printf', '%s\\n', '--check', 'apps', ...args], env))

    const [output, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.all)), child.exitCode], {
      concurrency: 2
    })

    return { exitCode: Number(exitCode), args: output.trim().split('\n') }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

test('with-threads passes GOMAXPROCS to the command as --threads', () =>
  runWithThreads({ GOMAXPROCS: '3' }).then(result =>
    expect(result).toEqual({ exitCode: 0, args: ['--check', 'apps', '--threads=3'] })
  ))

test("with-threads lowers a caller's --threads above GOMAXPROCS to it", () =>
  runWithThreads({ GOMAXPROCS: '3' }, ['--threads=4']).then(result =>
    expect(result).toEqual({ exitCode: 0, args: ['--check', 'apps', '--threads=3'] })
  ))

test('with-threads runs the command unchanged without GOMAXPROCS', () =>
  runWithThreads({}).then(result => expect(result).toEqual({ exitCode: 0, args: ['--check', 'apps'] })))

test(
  'killing the process group of with-threads also stops the command it runs',
  () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      // The spawner starts the wrapper in a process group of its own, as benchmark-checks does.
      const wrapper = yield* spawner.spawn(withThreadsCommand(['sh', '-c', 'echo started; exec sleep 30'], {}))
      const started = yield* Deferred.make<string>()

      const output = yield* wrapper.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach(line => Deferred.succeed(started, line)),
        Effect.forkScoped
      )

      expect(yield* Deferred.await(started)).toBe('started')

      yield* Effect.sync(() => process.kill(-Number(wrapper.pid), 'SIGKILL'))

      // The command holds the output open until it stops. Its pid would stay until its new parent reaps it.
      const closed = yield* Fiber.join(output).pipe(Effect.timeoutOption('10 seconds'))

      expect(Option.isSome(closed)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise),
  20_000
)
