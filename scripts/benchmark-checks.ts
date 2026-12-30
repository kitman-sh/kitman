// A benchmark of the checks a Build runs, each alone, so no lane's contention hides a gain. Each step runs with no network.
// Its last output line is one JSON object of metrics. Run `--prepare` once per checkout, and again after changing tracked
// files, then each sample with no argument. docs/agents/development.md says what it leaves out.
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import { devDependencies } from '../package.json'
import { publicPackages } from '../packages/npm-release/src/pack'
import { anonymousKbBySession, encodeMetrics, instructionCounter, offline, stepEnvironment } from './benchmark-support'
import { realTsc } from './guard-tsc'
import { runScript, ScriptError } from './script'

type Seed = { readonly file: string; readonly text: string }

const typeError = "export const benchmarkSeed: number = 'a seeded type error'\n"

const seedFile = (directory: string, area: string) => `${directory}/benchmark-seed-${area}.ts`

const typeSeed = (directory: string, area: string): Seed => ({ file: seedFile(directory, area), text: typeError })

const workspaces = [
  'apps/api',
  'apps/cli',
  'apps/mcp',
  'apps/worker',
  'packages/agent-runtime',
  'packages/application',
  'packages/brand',
  'packages/context',
  'packages/core',
  'packages/db',
  'packages/live',
  'packages/npm-release',
  'packages/oversight',
  'packages/sdk',
  'packages/tasks'
]

/** One error in every area `bun run typecheck` covers, including both ways a `.vue` file can be wrong. */
const typecheckSeeds: readonly Seed[] = [
  ...workspaces.map(workspace => typeSeed(`${workspace}/src`, workspace.slice(workspace.indexOf('/') + 1))),
  typeSeed('scripts', 'scripts'),
  typeSeed('apps/web/app', 'web-app'),
  typeSeed('apps/web/server', 'web-server'),
  typeSeed('apps/web/shared', 'web-shared'),
  // `modules/` would register a Nuxt module; the node config also takes any `nuxt.schema.*`.
  { file: 'apps/web/nuxt.schema.benchmark-seed-web-node.ts', text: typeError },
  {
    file: 'apps/web/app/BenchmarkSeedScript.vue',
    text: `<script setup lang="ts">\nconst seeded: number = 'a seeded type error'\n</script>\n\n<template>\n  <p>{{ seeded }}</p>\n</template>\n`
  },
  {
    file: 'apps/web/app/BenchmarkSeedTemplate.vue',
    text: `<script setup lang="ts">\nconst seeded = 1\n</script>\n\n<template>\n  <p>{{ seeded.notAProperty }}</p>\n</template>\n`
  }
]

const lintRules = ['effecttsgo(floating-effect)', 'typescript(no-floating-promises)']

const lintViolations = `import * as Effect from 'effect/Effect'

export const seededEffect = Effect.gen(function* () {
  Effect.succeed(1)
  yield* Effect.void
})

export const seededPromise = () => {
  Promise.resolve(1)
}
`

/** A violation in each of `lint:code`'s shards. */
const lintSeeds: readonly Seed[] = [
  'apps/api',
  'apps/cli',
  'apps/mcp',
  'packages/agent-runtime',
  'packages/application',
  'packages/core'
].map(workspace => ({
  file: seedFile(`${workspace}/src`, 'lint'),
  text: lintViolations
}))

const focusedSeed = typeSeed('packages/core/src', 'focused')

const focusedTypecheck = ['bun', '--filter', '@kitman/core', 'typecheck']

/** What an editor's TypeScript runs, which has to agree with the gate. */
const editorTypecheck = ['bun', realTsc, '--noEmit', '-p', 'packages/core']

const layout = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('..', import.meta.url))
  const scratch = path.join(root, '.benchmark-checks')
  const searchPath = yield* Config.String('PATH')
  // Steps use the Bun running this script, the gate's, through a link: `bun run` drops Bun's real directory from PATH.
  const bin = path.join(scratch, 'bin')

  return {
    root,
    scratch,
    bun: path.join(bin, 'bun'),
    environment: { ...stepEnvironment(), AI_AGENT: 'kitman-benchmark', PATH: `${bin}:${searchPath}` },
    logs: path.join(scratch, 'logs'),
    declarations: path.join(scratch, 'declarations'),
    proved: path.join(scratch, 'seeds-caught')
  }
})

const requireGateBun = Effect.suspend(() =>
  Bun.version === devDependencies['bun-types']
    ? Effect.void
    : Effect.fail(
        new ScriptError({
          message: `Run this under Bun ${devDependencies['bun-types']}, the gate's, not ${Bun.version}: mise exec bun@${devDependencies['bun-types']} -- bun scripts/benchmark-checks.ts`
        })
      )
)

/** Runs the command offline in a session of its own, which `started` is told, and gives its exit code and output. */
const runLogged = (name: string, command: readonly string[], started: (session: number) => void = () => undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { root, logs, environment } = yield* layout
    const log = path.join(logs, `${name}.log`)

    const child = Bun.spawn({
      cmd: offline(['sh', '-c', 'exec "$@" >"$0" 2>&1', log, ...command]),
      cwd: root,
      env: environment,
      detached: true,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore'
    })

    started(child.pid)

    const status = yield* Effect.promise(() => child.exited).pipe(
      Effect.onInterrupt(() =>
        Effect.promise(() => {
          process.kill(-child.pid, 'SIGKILL')

          return child.exited
        })
      )
    )

    return { status, output: yield* fs.readFileString(log) }
  })

/** Runs `use` with the seeds in the tree, and takes them out again whatever happens. */
const withSeeds = <A, E, R>(seeds: readonly Seed[], use: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { root } = yield* layout

    return yield* Effect.acquireUseRelease(
      Effect.forEach(seeds, seed => fs.writeFileString(path.join(root, seed.file), seed.text), { discard: true }),
      () => use,
      () =>
        Effect.forEach(seeds, seed => Effect.ignore(fs.remove(path.join(root, seed.file), { force: true })), {
          discard: true
        })
    )
  })

const seedName = (seed: Seed) => seed.file.slice(seed.file.lastIndexOf('/') + 1)

const missed = (what: string, seeds: readonly Seed[], output: string) =>
  new ScriptError({
    message: `${what} did not report ${seeds.map(seed => seed.file).join(', ')}.\n${output.slice(-2_000)}`
  })

/**
 * Plants every seed and takes what the command reported, then plants the rest again: `bun run typecheck` stops before
 * `tsc -p scripts` on a failure, and a project build can skip what depends on a project that failed.
 */
const proveTypecheck = Effect.gen(function* () {
  let remaining = typecheckSeeds

  while (remaining.length > 0) {
    const planted = remaining
    const { status, output } = yield* withSeeds(planted, runLogged('seeded-typecheck', ['bun', 'run', 'typecheck']))

    remaining = planted.filter(seed => !output.includes(seedName(seed)))

    if (status === 0 || remaining.length === planted.length)
      return yield* missed('bun run typecheck', remaining, output)
  }
})

const proveLint = Effect.gen(function* () {
  const { status, output } = yield* withSeeds(lintSeeds, runLogged('seeded-lint', ['bun', 'run', 'lint']))
  const lines = output.split('\n')

  const unreported = lintSeeds.filter(
    seed => !lintRules.every(rule => lines.some(line => line.includes(seed.file) && line.includes(rule)))
  )

  if (status === 0 || unreported.length > 0)
    return yield* missed(`bun run lint, for ${lintRules.join(' and ')},`, unreported, output)
})

const proveFocused = (name: string, command: readonly string[]) =>
  Effect.gen(function* () {
    const { status, output } = yield* withSeeds([focusedSeed], runLogged(name, command))

    if (status === 0 || !output.includes(seedName(focusedSeed)))
      return yield* missed(command.join(' '), [focusedSeed], output)
  })

/** Beside the sources, as `pack.ts` writes them, with the options it uses. */
const declarationConfigs = Effect.gen(function* () {
  const path = yield* Path.Path
  const { root, declarations } = yield* layout

  return publicPackages.flatMap(({ name, directory, entries, types }) =>
    types === true
      ? [
          {
            config: path.join(declarations, `${path.basename(directory)}.tsconfig.json`),
            contents: JSON.stringify({
              extends: path.join(root, 'tsconfig.base.json'),
              compilerOptions: {
                noEmit: false,
                declaration: true,
                emitDeclarationOnly: true,
                outDir: path.join(declarations, 'out', name),
                rootDir: root,
                lib: ['ES2023', 'DOM']
              },
              files: Object.values(entries).map(entry => path.join(root, directory, entry))
            })
          }
        ]
      : []
  )
})

const prepare = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { scratch, bun, logs, declarations, proved } = yield* layout

  yield* requireGateBun
  yield* fs.remove(scratch, { recursive: true, force: true })
  yield* fs.makeDirectory(path.dirname(bun), { recursive: true })
  yield* fs.symlink(process.execPath, bun)
  yield* fs.makeDirectory(logs, { recursive: true })
  yield* fs.makeDirectory(declarations, { recursive: true })
  yield* Effect.forEach(yield* declarationConfigs, ({ config, contents }) => fs.writeFileString(config, contents), {
    discard: true
  })

  yield* proveTypecheck
  yield* proveLint
  yield* proveFocused('seeded-focused', focusedTypecheck)
  yield* proveFocused('seeded-editor', editorTypecheck)

  yield* fs.writeFileString(proved, String(typecheckSeeds.length + lintSeeds.length * lintRules.length + 2))
})

const measure = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { declarations, proved } = yield* layout

  yield* requireGateBun

  const seedsCaught = Number(yield* fs.readFileString(proved))
  const configs = yield* declarationConfigs
  const emitted = path.join(declarations, 'out')

  yield* fs.remove(emitted, { recursive: true, force: true })

  const instructions = yield* instructionCounter
  const peaks = new Map<string, number>()
  const walls = new Map<string, number>()
  const counted = new Map<string, number>()
  let running: { readonly session: number; readonly name: string } | undefined

  const sample = Effect.map(anonymousKbBySession, sessions => {
    if (running === undefined) return

    const { session, name } = running

    peaks.set(name, Math.max(peaks.get(name) ?? 0, sessions.get(session) ?? 0))
  })

  yield* Effect.forkScoped(Effect.repeat(sample, Schedule.spaced('100 millis')))

  const step = (name: string, command: readonly string[]) =>
    Effect.gen(function* () {
      const instructionsBefore = yield* instructions.read
      const startedAt = performance.now()

      const { status, output } = yield* runLogged(name, command, session => {
        running = { session, name }
      })

      walls.set(name, Math.round(performance.now() - startedAt))
      running = undefined
      counted.set(name, (yield* instructions.read) - instructionsBefore)

      if (status !== 0) return yield* new ScriptError({ message: `${name} exited ${status}:\n${output.slice(-4_000)}` })
    })

  yield* step('typecheck', ['bun', 'run', 'typecheck'])
  yield* step('lint', ['bun', 'run', 'lint'])
  yield* step('focused_typecheck', focusedTypecheck)
  yield* step('declarations', ['sh', '-c', configs.map(({ config }) => `bun x tsc -p '${config}'`).join(' && ')])

  const files = (yield* fs.readDirectory(emitted, { recursive: true })).filter(file => file.endsWith('.d.ts'))
  const sizes = yield* Effect.forEach(files, file => fs.stat(path.join(emitted, file)))

  const wall = (name: string) => walls.get(name) ?? 0
  const peak = (name: string) => peaks.get(name) ?? 0

  yield* Console.log(
    yield* encodeMetrics({
      // Both, as a Build runs them in turn.
      checks_ms: wall('typecheck') + wall('lint'),
      typecheck_ms: wall('typecheck'),
      typecheck_peak_anon_kb: peak('typecheck'),
      typecheck_instructions: counted.get('typecheck') ?? 0,
      lint_ms: wall('lint'),
      lint_peak_anon_kb: peak('lint'),
      lint_instructions: counted.get('lint') ?? 0,
      focused_typecheck_ms: wall('focused_typecheck'),
      declarations_ms: wall('declarations'),
      declarations_peak_anon_kb: peak('declarations'),
      declaration_files: files.length,
      declaration_bytes: sizes.reduce((sum, { size }) => sum + Number(size), 0),
      seeds_caught: seedsCaught
    })
  )
}).pipe(Effect.scoped)

runScript(process.argv.includes('--prepare') ? prepare : measure)
