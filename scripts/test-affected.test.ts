import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, test } from 'bun:test'
import * as Duration from 'effect/Duration'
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
  choiceAt,
  choiceLines,
  chooseSuites,
  commandArgv,
  endedEarly,
  isDocOnlyChange,
  mergeBase,
  needsDbMigrate,
  nothingFits,
  resultsIn,
  runWithin,
  suites,
  vitestFilesOf
} from './test-affected'
import { chooseTests, costOf, distances, endsIn, readsIn, runnerSeconds, runSeconds } from './test-distance'

const root = `${import.meta.dir}/..`

const decodePackageScripts = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }))
)

describe('affectedCommands', () => {
  test('has every suite of the whole run, and no other', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { scripts } = yield* decodePackageScripts(yield* fs.readFileString(`${root}/package.json`))

      const commandsOf = (script: string) =>
        [...(scripts[script] ?? '').matchAll(/'([^']+)'/gu)].flatMap(([, run = '']) => run.split(' && '))

      const commands = commandsOf('test:suites').flatMap(run => (run === 'bun run test:rest' ? restCommands : [run]))

      const kit = 'kits/software-engineering/package.json'
      const parts = (yield* decodePackageScripts(yield* fs.readFileString(`${root}/${kit}`))).scripts
      const whole = 'bun run --filter @kitman-sh/software-engineering test'

      const expected = commands.flatMap(run =>
        run === 'bun run test:vitest'
          ? []
          : run === whole
            ? Object.keys(parts).flatMap(name =>
                name.startsWith('test:') ? [`${whole}${name.slice('test'.length)}`] : []
              )
            : [run]
      )

      expect(suites.map(suite => suite.run).toSorted()).toEqual(expected.toSorted())
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

  test('narrows each runner to the imports of what changed, batches script tests, and runs a suite whole for a file it only reads', () => {
    const commands = affectedCommands(
      'abc',
      ['kits/software-engineering/agents/reviewer.md'],
      ['packages/core/src/a.test.ts', 'packages/core/src/b.test.ts']
    )

    expect(commands).toContain(
      'bun run test:vitest --passWithNoTests packages/core/src/a.test.ts packages/core/src/b.test.ts'
    )
    expect(commands).toContain('bun run --filter @kitman-sh/software-engineering test:unit')
    expect(commands).not.toContain('bun packages/agent-runtime/scripts/generate-kitman-skill.ts --check')

    const batched = commands.filter(command => command.startsWith('bun test --timeout=60000 '))

    expect(batched).toHaveLength(1)
    expect(batched[0]).toContain('--changed=abc')
    expect(batched[0]).toContain('./scripts/token-report.test.ts')
    expect(batched[0]).toContain('./scripts/test-affected.test.ts')
    expect(commands.filter(command => command.startsWith('bun run test:token-report'))).toEqual([])
  })

  test('batches script tests matched by reads separately from --changed script tests', () => {
    const commands = affectedCommands('abc', ['scripts/lint-code.ts'], [])

    expect(commands.filter(command => command.includes('vitest'))).toEqual([])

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
    expect(affectedCommands('abc', ['docs/adr/0001-a.md', 'docs/adr/0002-b.md'], [])).toEqual([])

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

  test('runs each other suite whole for a change to the dependencies or a manifest, which `bun test` cannot follow', () => {
    for (const file of ['bun.lock', 'package.json', 'packages/core/package.json']) {
      const commands = affectedCommands('abc', [file], [])

      expect(commands).toContain('bun run --filter @kitman-sh/software-engineering test:unit')
      expect(commands.join(' ')).toContain('./scripts/test-affected.test.ts')
      expect(commands.join(' ')).not.toContain('--changed')
    }
  })

  test('runs nothing for no change', () => {
    expect(affectedCommands('abc', [], [])).toEqual([])
  })
})

test('chooses among the files Vitest runs', () => {
  const run = [
    'apps/web/app/a.nuxt.test.ts',
    'packages/core/src/a.test.ts',
    'scripts/test-proven.test.ts',
    'scripts/vitest-shard-sequencer.test.ts'
  ]

  const others = [
    'apps/cli/src/environments-engine.test.ts',
    'apps/cli/src/environments.test-support.ts',
    'kits/software-engineering/src/plan.test.ts',
    'packages/loop-docs/src/a.test.ts',
    'packages/npm-release/src/a.test.ts',
    'scripts/test-rest.test.ts'
  ]

  expect(vitestFilesOf([...run, ...others])).toEqual(run)
})

const noSuites = { run: [], changedLeft: [], left: [], seconds: 0 }

describe('readsIn', () => {
  const site = 'apps/site/shared/kits.test.ts'
  const layers = 'packages/tasks/src/layer-boundary.test.ts'
  const everywhere = 'packages/core/src/names.test.ts'
  const long = 'apps/cli/src/runner-supervisor.test.ts'
  const kit = 'kits/software-engineering/kitman.config.ts'
  const module = 'packages/tasks/src/domain/task.ts'

  const texts = new Map([
    [
      site,
      `const read = (path: string) => readFileSync(new URL(\`../../../\${path}\`, import.meta.url)); read('${kit}')`
    ],
    [
      layers,
      "const root = dirname(fileURLToPath(import.meta.url)); readdirSync(join(root, 'domain')); f('./layers.ts')"
    ],
    [everywhere, "readdirSync(join(import.meta.dirname, '..', '..', '..'))"],
    [long, 'readFileSync(import.meta.dirname + name)'],
    ['packages/core/src/plain.test.ts', `import { a } from './a'; expect(a).toBe('${kit}')`]
  ])

  const files = [...texts.keys(), kit, module]
  const reads = readsIn(files, texts, [...texts.keys()])

  const affected = (changed: string) => {
    const distanceOf = distances(files, new Map(), [changed], reads)

    return files.filter(file => distanceOf.get(file) === 1)
  }

  test('finds a test by the file it names from the root, and one that lists files by its package', () => {
    expect(affected(kit)).toEqual([site, everywhere])
    expect(affected(module)).toEqual([layers, everywhere])
    expect(affected('packages/tasks/src/domain/added.ts')).toEqual([layers, everywhere])
    expect(affected('packages/tasks-other/src/a.ts')).toEqual([everywhere])
  })

  test('guesses what a test reads only for a short one', () => {
    expect(reads.has(long)).toBe(false)
    expect(readsIn(files, new Map([[layers, texts.get(long) ?? '']]), [layers]).get(layers)).toEqual(['packages/tasks'])
  })

  test('knows what the tests read that two merges broke unseen', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const real = new Map(
        yield* Effect.forEach([site, layers], file =>
          Effect.map(fs.readFileString(`${root}/${file}`), text => [file, text] as const)
        )
      )

      const loops = 'apps/web/content/docs/loops/index.md'
      const found = readsIn([site, layers, kit, loops], real, [site, layers])

      expect(found.get(site)).toEqual(expect.arrayContaining([kit, loops]))
      expect(found.get(layers)).toContain('packages/tasks')
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))
})

describe('chooseTests', () => {
  const chosen = (options: Partial<Parameters<typeof chooseTests>[0]>) =>
    chooseTests({ tests: [], distanceOf: new Map(), changed: [], workers: 1, weights: {}, ...options })

  test('takes the nearest first, in the packages of the change before others, while the workers have time', () => {
    const { run, left } = chosen({
      tests: [
        'packages/b/far.test.ts',
        'packages/b/near.test.ts',
        'packages/a/near.test.ts',
        'packages/a/none.test.ts'
      ],
      distanceOf: new Map([
        ['packages/b/far.test.ts', 2],
        ['packages/b/near.test.ts', 1],
        ['packages/a/near.test.ts', 1]
      ]),
      changed: ['packages/a/a.ts'],
      weights: { 'packages/b/far.test.ts': 30, 'packages/b/near.test.ts': 30, 'packages/a/near.test.ts': 30 }
    })

    expect(run).toEqual(['packages/a/near.test.ts', 'packages/b/near.test.ts'])
    expect(left).toEqual(['packages/b/far.test.ts'])
  })

  const changedTests = (seconds: Readonly<Record<string, number>>, workers: number) => {
    const files = Object.keys(seconds)

    const choice = chosen({
      tests: files,
      distanceOf: new Map(files.map(file => [file, 0])),
      changed: files,
      workers,
      weights: seconds
    })

    return { choice, lines: choiceLines(files, choice, noSuites).join('\n') }
  }

  test('takes the shortest changed tests that end in time, and names the others before the run', () => {
    const { choice, lines } = changedTests({ 'a/long.test.ts': 75, 'a/mid.test.ts': 30, 'a/short.test.ts': 8 }, 1)

    // The longest of those that run starts first.
    expect(choice.run).toEqual(['a/mid.test.ts', 'a/short.test.ts'])
    expect(choice.changedLeft).toEqual(['a/long.test.ts'])
    expect(choice.left).toEqual([])
    expect(lines).toContain("Of Vitest's test files, 3 may be affected")
    expect(lines).toMatch(/CHANGED TEST FILES LEFT TO CI.*: a\/long\.test\.ts\. .*`bun run test:vitest <path>`/u)
  })

  test('counts the start of each file, so many short changed tests do not all run', () => {
    const files = Object.fromEntries(Array.from({ length: 100 }, (_, at) => [`a/${at}.test.ts`, 1]))
    const { choice } = changedTests(files, 2)

    expect(choice.run.length).toBeGreaterThan(40)
    expect(choice.run.length + choice.changedLeft.length).toBe(100)
    expect(choice.changedLeft.length).toBeGreaterThan(0)
  })

  test.each([2, 5])('leaves a changed test longer than the run to CI, and fills the time of %i workers', workers => {
    const own = 'packages/agent-runtime/src/verification-executor.checks.test.ts'
    const near = 'packages/agent-runtime/src/near.test.ts'

    const distanceOf = new Map([
      [own, 0],
      [near, 1]
    ])

    const choice = chooseTests({ tests: [own, near], distanceOf, changed: [own], workers })

    expect(choice).toEqual({ run: [near], changedLeft: [own], left: [] })
    expect(choiceLines([own], choice, noSuites).join('\n')).toContain(own)
    expect(nothingFits(choice, noSuites)).toBe(false)
  })

  test('says plainly that no test runs when nothing affected ends in time', () => {
    const { choice, lines } = changedTests({ 'a/long.test.ts': 900 }, 8)

    expect(choice).toEqual({ run: [], changedLeft: ['a/long.test.ts'], left: [] })
    expect(nothingFits(choice, noSuites)).toBe(true)
    expect(lines).toContain('NO TEST RUNS HERE')
    expect(lines).toContain('CHANGED TEST FILES LEFT TO CI')
    expect(nothingFits({ run: [], changedLeft: [], left: [] }, noSuites)).toBe(false)
  })

  test('names no changed test as left when all run', () =>
    expect(changedTests({ 'a/short.test.ts': 5 }, 1).lines).not.toContain('CHANGED'))

  test('takes a changed test, and leaves out another that one worker cannot finish', () => {
    const own = 'packages/a/own.test.ts'
    const long = 'packages/a/long.test.ts'

    const distanceOf = new Map([
      [own, 0],
      [long, 1]
    ])

    const choice = chosen({
      tests: [own, long],
      distanceOf,
      changed: [own],
      workers: 8,
      weights: { [own]: 40, [long]: 90 }
    })

    expect(choice).toEqual({ run: [own], changedLeft: [], left: [long] })
  })

  test('takes a short test that reads a changed file before the changed ones, which may fill the time', () => {
    const own = 'packages/a/own.test.ts'
    const reader = 'packages/b/reader.test.ts'

    const options = {
      tests: [own, reader],
      distanceOf: new Map([
        [own, 0],
        [reader, 1]
      ]),
      changed: [own],
      weights: { [own]: 87 }
    }

    expect(chosen(options)).toEqual({ run: [own], changedLeft: [], left: [reader] })
    expect(chosen({ ...options, readers: new Map([[reader, []]]) }).run).toEqual([reader])
  })

  test('takes a file by what it took on a busy Runner where that is known', () => {
    const file = 'packages/agent-runtime/src/command-repositories.test.ts'

    expect(costOf(file)).toBeGreaterThan(70)
    expect(costOf(file, { [file]: 9.9 })).toBeLessThan(20)
  })

  test('knows only test files that exist by what they took on the Runner', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const gone = yield* Effect.filter([...runnerSeconds.keys()], file =>
        Effect.map(fs.exists(`${root}/${file}`), exists => !exists)
      )

      expect(gone).toEqual([])
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

  test('takes no more than ends in the seconds it is given', () => {
    const tests = ['packages/a/a.test.ts', 'packages/a/b.test.ts']
    const distanceOf = new Map(tests.map(file => [file, 1]))
    const weights = Object.fromEntries(tests.map(file => [file, 30]))

    expect(chosen({ tests, distanceOf, weights }).run).toEqual(tests)
    expect(chosen({ tests, distanceOf, weights, seconds: 45 }).run).toEqual(['packages/a/a.test.ts'])
  })

  test('chooses among all tests, some of each package, for a change to the dependencies', () => {
    const tests = ['a1', 'a2', 'b1', 'b2'].map(name => `packages/${name[0]}/${name}.test.ts`)
    const weights = Object.fromEntries(tests.map(file => [file, 30]))
    const { run } = chosen({ tests, changed: ['bun.lock'], weights })

    expect(run).toEqual(['packages/a/a1.test.ts', 'packages/b/b1.test.ts'])
    expect(chosen({ tests: tests.toReversed(), changed: ['bun.lock'], weights }).run).toEqual(run)
  })
})

describe('chooseSuites', () => {
  const kit = 'bun run --filter @kitman-sh/software-engineering'
  const runs = (some: readonly { readonly run: string }[]) => some.map(({ run }) => run)

  test('takes the shortest that a change affects and that end in time, and leaves the others to CI', () => {
    const { run, changedLeft, left, seconds } = chooseSuites(['bun.lock'], new Map(), 2)

    expect([...run, ...left].toSorted((one, other) => one.run.localeCompare(other.run))).toEqual(
      suites.toSorted((one, other) => one.run.localeCompare(other.run))
    )
    expect(changedLeft).toEqual([])
    expect(seconds).toBeLessThanOrEqual(runSeconds)
    expect(run.map(suite => suite.seconds)).toEqual(run.map(suite => suite.seconds).toSorted((a, b) => a - b))
    expect(runs(left)).toContain(`${kit} test:unit`)
    expect(affectedCommands('abc', ['bun.lock'], [], { run, changedLeft, left }).join(' ')).not.toContain('test:unit')
  })

  test('takes those whose own test file changed first, and names the others before the run', () => {
    const changed = ['kits/software-engineering/src/plan.test.ts', 'packages/npm-release/src/a.test.ts', 'bun.lock']
    const choice = chooseSuites(changed, new Map(), 1)

    expect(runs(choice.run)[0]).toBe(`${kit} test:unit`)
    expect(runs(choice.changedLeft)).toEqual(['bun run --filter @kitman/npm-release test'])
    expect(affectedCommands('abc', changed, [], choice).join(' ')).not.toContain('npm-release')

    const lines = choiceLines(changed, { run: [], changedLeft: [], left: [] }, choice).join('\n')

    expect(lines).toMatch(/CHANGED SUITES LEFT TO CI.*: `bun run --filter @kitman\/npm-release test`/u)
  })

  test.each([1, 2, 5])('leaves a changed one longer than the run to CI, and takes others, on %i workers', workers => {
    const unit = `${kit} test:unit`
    const among = suites.map(suite => (suite.run === unit ? { ...suite, seconds: runSeconds + 1 } : suite))
    const changed = ['kits/software-engineering/src/plan.test.ts']
    const { run, changedLeft } = chooseSuites(changed, new Map(), workers, among)

    expect(runs(changedLeft)).toEqual([unit])
    expect(runs(run)).toEqual(['bun run --filter @kitman/loop-docs test'])
  })

  test('counts how many run side by side', () => {
    expect(endsIn([50, 30, 20], 2)).toBe(50)
    expect(endsIn([50, 30, 20], 1)).toBe(100)
  })

  test('starts a changed script test before the longer suites', () => {
    const changed = ['scripts/lint-code.test.ts', 'kits/software-engineering/kitman.config.ts']
    const commands = affectedCommands('abc', changed, ['packages/a/a.test.ts'], chooseSuites(changed, new Map(), 2))

    expect(commands[0]).toContain('test:vitest')
    expect(commands[1]).toContain('./scripts/lint-code.test.ts')
    expect(commands.at(-1)).not.toContain('./scripts/')
  })

  test('takes one whose tests import what changed, and no other', () => {
    const reached = new Map([['kits/software-engineering/src/kit.contract.test.ts', 2]])

    expect(runs(chooseSuites(['packages/sdk/src/a.ts'], reached, 2).run)).toEqual([
      'bun apps/api/scripts/generate-code-mode-contracts.ts --check',
      `${kit} test:kit-contract`
    ])
  })
})

describe('a run its time limit ended', () => {
  const results = resultsIn(
    '<testsuite name="packages/a/a.test.ts" timestamp="t" tests="2" failures="0" errors="0" skipped="0" time="12.4">'
  )

  test('passes with the results so far, and says what is left to CI and what was slow', () => {
    const { passed, lines } = endedEarly({
      files: ['packages/a/a.test.ts', 'packages/a/b.test.ts'],
      changed: ['packages/a/a.ts'],
      results,
      failed: [],
      suites: [],
      chosen: []
    })

    expect(passed).toBe(true)
    expect(lines.join('\n')).toContain('packages/a/a.test.ts (12 s)')
    expect(lines.join('\n')).toContain('left to CI, as they did not finish: packages/a/b.test.ts')
    expect(lines.join('\n')).not.toContain('CHANGED')
  })

  test('fails when no test file finished', () => {
    const { passed, lines } = endedEarly({
      files: ['packages/a/a.test.ts'],
      changed: ['packages/a/a.ts'],
      results: [],
      failed: [],
      suites: [],
      chosen: []
    })

    expect(passed).toBe(false)
    expect(lines.join('\n')).toContain('no test file finished')
  })

  test('ends with all it started, and says which commands had not ended', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-affected-' })
      const script = `${directory}/long.sh`
      yield* fs.writeFileString(
        script,
        `echo $$ >>"${directory}/pids"\nsleep 60 &\necho $! >>"${directory}/pids"\nwait\n`
      )

      const running = yield* runWithin(['true', `sh ${script}`], {
        limit: Duration.seconds(2),
        runFiles: directory,
        budget: undefined
      })

      expect(running).toEqual([`sh ${script}`])

      const pids = (yield* fs.readFileString(`${directory}/pids`)).trim().split('\n')
      expect(pids).toHaveLength(2)

      // One killed may stay a zombie until its new parent collects it.
      for (const pid of pids)
        expect(Bun.spawnSync(['ps', '-o', 'stat=', '-p', pid]).stdout.toString()).not.toMatch(/^[^Z\s]/u)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

  test('passes, and names it as left to CI, when a changed test file did not finish', () => {
    const { passed, lines } = endedEarly({
      files: ['packages/a/a.test.ts', 'packages/a/own.test.ts', 'packages/a/b.test.ts'],
      changed: ['packages/a/own.test.ts'],
      results,
      failed: [],
      suites: [],
      chosen: []
    })

    expect(passed).toBe(true)
    expect(lines).toContainEqual(
      expect.stringMatching(/^CHANGED TEST FILES LEFT TO CI, .*: packages\/a\/own\.test\.ts\. That is no failure/u)
    )
    expect(lines).toContain('Also left to CI, as they did not finish: packages/a/b.test.ts')
  })

  test('fails when no file finished or a test failed, also in a file that did not finish', () => {
    const given = {
      files: ['packages/a/a.test.ts', 'packages/a/own.test.ts'],
      changed: ['packages/a/own.test.ts'],
      results,
      failed: [],
      suites: [],
      chosen: []
    }

    expect(endedEarly(given).passed).toBe(true)
    expect(endedEarly({ ...given, results: [] }).passed).toBe(false)

    const failed = resultsIn('<testsuite name="packages/a/a.test.ts" tests="2" failures="1" errors="0" time="1">')

    expect(endedEarly({ ...given, results: failed }).passed).toBe(false)

    const inside = endedEarly({ ...given, failed: ['packages/a/own.test.ts > breaks'] })

    expect(inside.passed).toBe(false)
    expect(inside.lines).toContain('This fails, because these tests failed: packages/a/own.test.ts > breaks')
  })
})

describe('another suite that did not finish', () => {
  /** A run without Vitest's tests that was stopped while the commands that `left` picks still ran. */
  const ended = (changed: readonly string[], reached: readonly string[], left: (command: string) => boolean) => {
    const choice = chooseSuites(changed, new Map(reached.map(file => [file, 1])), 4)
    const commands = affectedCommands('abc', changed, [], choice)

    return endedEarly({
      files: [],
      changed,
      results: [],
      failed: [],
      suites: commands.filter(left),
      chosen: choice.run
    })
  }

  const kitTests = ['kits/software-engineering/src/kit.contract.test.ts', 'kits/software-engineering/src/plan.test.ts']

  test('is left to CI and named', () => {
    const { passed, lines } = ended(['kits/software-engineering/src/build.ts'], kitTests, run => run.includes(':unit'))

    expect(passed).toBe(true)
    expect(lines.at(-1)).toBe(
      'Other suites left to CI, as they did not finish: bun run --filter @kitman-sh/software-engineering test:unit'
    )
  })

  test('fails the run when a test file of its own changed', () => {
    const { passed, lines } = ended(['scripts/lint-code.test.ts'], kitTests, run => run.includes('lint-code'))

    expect(passed).toBe(false)
    expect(lines.at(-1)).toMatch(/^This fails, because these did not finish .*lint-code\.test\.ts/u)
  })

  test('fails the run when no other affected one finished, though the commands without a test to run did', () => {
    const { passed, lines } = ended(['kits/software-engineering/src/build.ts'], kitTests, run =>
      /software-engineering|loop-docs/u.test(run)
    )

    expect(passed).toBe(false)
    expect(lines.at(-1)).toBe('This fails, because no test file finished.')
  })
})

/** A repository of two workspaces, `packages/core` and `apps/web`, whose `main` is pushed to an origin. */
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

  yield* write({
    'packages/core/package.json': '{ "name": "core", "type": "module" }',
    'packages/core/a.ts': 'export const value = 1\n',
    'packages/core/b.ts': 'export const value = 2\n',
    'packages/core/start.fixture.ts': 'export {}\n',
    'packages/core/a.test.ts': testing('./a'),
    'packages/core/b.test.ts': testing('./b'),
    'packages/core/start.test.ts': "import 'vitest'\nBun.spawn(['bun', `${import.meta.dirname}/start.fixture.ts`])\n",
    'apps/web/page.ts': "export { value } from '../../packages/core/a'\n",
    'apps/web/page.test.ts': testing('./page'),
    'apps/web/other.test.ts': testing('../../packages/core/b'),
    'apps/web/app/components/tasks/TaskPage.vue':
      '<script setup lang="ts">\nimport { value } from \'~/value\'\n</script>\n',
    'apps/web/app/value.ts': 'export const value = 5\n',
    'apps/web/app/pages/task.vue': '<template><TasksTaskPage /></template>\n',
    'apps/web/app/pages/task.nuxt.test.ts': testing('./task.vue'),
    'README.md': 'read me\n'
  })

  yield* git('init', '--quiet', '--initial-branch', 'main')
  yield* git('add', '.')
  yield* git('commit', '--quiet', '-m', 'base')
  yield* git('init', '--quiet', '--bare', origin)
  yield* git('remote', 'add', 'origin', origin)
  yield* git('push', '--quiet', 'origin', 'main')
  yield* git('switch', '--quiet', '-c', 'feature')

  /** The Vitest test files chosen for what changed. */
  const ran = Effect.gen(function* () {
    const base = Option.getOrThrow(yield* mergeBase(repo, Option.none()))
    const { vitest } = yield* choiceAt(repo, yield* changedFiles(repo, base), 1)

    return vitest.run
  })

  return { repo, git, write, ran }
})

const inFixture = <A, E>(use: (made: Effect.Success<typeof fixture>) => Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(Effect.flatMap(fixture, use).pipe(Effect.scoped, Effect.provide(BunServices.layer)))

describe('a change on a branch', () => {
  test('runs the tests that import a changed module, directly or through another workspace, and no others', () =>
    inFixture(({ git, write, ran }) =>
      Effect.gen(function* () {
        yield* write({ 'packages/core/a.ts': 'export const value = 3\n' })
        expect(yield* ran).toEqual(['packages/core/a.test.ts', 'apps/web/page.test.ts'])

        yield* git('commit', '--quiet', '--all', '-m', 'change a')
        expect(yield* ran).toEqual(['packages/core/a.test.ts', 'apps/web/page.test.ts'])
      })
    ))

  test('runs the tests of a program they start, and of a component Nuxt imports by its name', () =>
    inFixture(({ write, ran }) =>
      Effect.gen(function* () {
        yield* write({ 'packages/core/start.fixture.ts': 'export const other = 1\n' })
        expect(yield* ran).toEqual(['packages/core/start.test.ts'])

        yield* write({ 'apps/web/app/value.ts': 'export const value = 6\n' })
        expect(yield* ran).toEqual(['packages/core/start.test.ts', 'apps/web/app/pages/task.nuxt.test.ts'])
      })
    ))

  test('runs, for a workspace manifest, the tests of that workspace and those that depend on it, and no others', () =>
    inFixture(({ write, ran }) =>
      Effect.gen(function* () {
        yield* write({ 'packages/core/package.json': '{ "name": "core", "type": "module", "version": "2.0.0" }' })

        expect(yield* ran).toEqual([
          'packages/core/a.test.ts',
          'packages/core/b.test.ts',
          'packages/core/start.test.ts',
          'apps/web/other.test.ts',
          'apps/web/page.test.ts'
        ])
      })
    ))

  test('leaves out a test deleted since the last commit', () =>
    inFixture(({ repo, write, ran }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* write({ 'packages/core/a.ts': 'export const value = 3\n' })
        yield* fs.remove(`${repo}/packages/core/a.test.ts`)
        expect(yield* ran).toEqual(['apps/web/page.test.ts'])
      })
    ))

  test('runs no test when nothing imports what changed', () =>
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
        yield* write({ 'packages/core/b.ts': 'export const value = 9\n' })
        yield* git('commit', '--quiet', '--all', '-m', 'target moved')
        const target = yield* git('rev-parse', 'HEAD')
        yield* git('switch', '--quiet', 'feature')
        yield* write({ 'apps/web/new file.ts': 'export {}\n', 'packages/core/a.ts': 'export const value = 4\n' })

        const base = yield* mergeBase(repo, Option.some(target))

        expect(base).toEqual(Option.some(forked))
        expect(yield* changedFiles(repo, forked)).toEqual(['packages/core/a.ts', 'apps/web/new file.ts'])
        expect(yield* mergeBase(repo, Option.some('no-such-commit'))).toEqual(Option.none())
      })
    ))
})
