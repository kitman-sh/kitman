// A benchmark of the quality gate that fits in a minute. Each step runs with no network, so it calls nothing outside this
// machine. Its last output line is one JSON object of metrics. Run `--sources` once per Runner, `--prepare` once per
// checkout, then each sample with no argument. Only `--sources` uses the network. docs/agents/development.md says what it
// leaves out.
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import { anonymousKbBySession, encodeMetrics, instructionCounter, offline, stepEnvironment } from './benchmark-support'
import { runScript, ScriptError } from './script'

type Step = {
  readonly name: string
  readonly cwd: string
  readonly command: readonly string[]
  readonly memory?: true
  /** Counts towards `target_ms`: lint and typecheck are near their floor, so they are held rather than lowered. */
  readonly target?: true
  readonly env?: Readonly<Record<string, string>>
}

const forge = 'https://github.com/'

/** A stand-in for the network, which a sample cannot reach: a real fetch took 1.46 s, scaled down to fit the minute. */
const fetchDelaySeconds = 0.4

const layout = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('..', import.meta.url))
  const scratch = path.join(root, '.benchmark')
  // `nuxt build` rewrites the `.nuxt` that lint and typecheck read, so its lane runs in a copy of the tree.
  const copy = path.join(scratch, 'tree')
  // Outside the checkout, so it outlasts one and no sample needs the network.
  const home = yield* Config.String('HOME')
  const cacheHome = yield* Config.String('XDG_CACHE_HOME').pipe(Config.withDefault(path.join(home, '.cache')))
  const searchPath = yield* Config.String('PATH')
  const mirror = path.join(cacheHome, 'kitman-benchmark/kit-sources')

  const bin = path.join(scratch, 'bin')
  const config = path.join(scratch, 'config')
  const temp = path.join(scratch, 'tmp')
  const fetchLog = path.join(scratch, 'kit-source-fetches.log')
  // A retry for this sample only, not the gate: one test here fails under load, and one failed sample ends a measurement.
  const vitest = ['bun', 'run', 'test:vitest', '--shard=1/6', '--reporter=dot', '--retry=2']

  // Only this lane may see these git variables: a vitest test holds that a check keeps them out.
  const npmReleaseEnvironment = {
    PATH: `${bin}:${searchPath}`,
    TMPDIR: temp,
    // buildKit's `bun install` needs package manifests from the cache, not the registry.
    XDG_CONFIG_HOME: config,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `url.${mirror}/.insteadOf`,
    GIT_CONFIG_VALUE_0: forge,
    GIT_CONFIG_KEY_1: 'protocol.file.allow',
    GIT_CONFIG_VALUE_1: 'always',
    KIT_SOURCE_FETCH_LOG: fetchLog
  }

  const lanes: readonly (readonly Step[])[] = [
    [
      { name: 'lint', cwd: root, command: ['bun', 'run', 'lint'], memory: true },
      { name: 'typecheck', cwd: root, command: ['bun', 'run', 'typecheck'], memory: true }
    ],
    [
      {
        name: 'npm_release',
        cwd: copy,
        command: ['bun', 'run', '--filter', '@kitman/npm-release', 'test'],
        memory: true,
        target: true,
        env: npmReleaseEnvironment
      }
    ],
    [
      {
        name: 'web_build',
        cwd: copy,
        command: ['bun', '--filter', '@kitman/web', 'build'],
        memory: true,
        target: true
      },
      { name: 'web_bundle_size', cwd: copy, command: ['bun', 'run', 'check:web-bundle-size'] }
    ],
    [
      {
        name: 'image_compile',
        cwd: copy,
        target: true,
        // The API image's compile step, for this machine: another target's Bun runtime is a download.
        command: [
          'bun',
          'scripts/compile-kitman.ts',
          path.join(copy, 'apps/api/src/index.ts'),
          'bun-linux-x64',
          path.join(scratch, 'kitman-api')
        ]
      },
      { name: 'vitest', cwd: root, command: vitest, memory: true, target: true }
    ]
  ]

  /** What each sample rebuilds from nothing, as a fresh CI checkout does. */
  const outputs = [
    temp,
    fetchLog,
    path.join(copy, 'apps/web/.output'),
    path.join(copy, 'apps/web/node_modules/.cache'),
    path.join(root, 'apps/web/node_modules/.cache')
  ]

  return {
    root,
    scratch,
    copy,
    mirror,
    bin,
    config,
    temp,
    fetchLog,
    lanes,
    outputs,
    vitest,
    logs: path.join(scratch, 'logs')
  }
})

const shell = (cmd: readonly string[], cwd: string) =>
  Effect.gen(function* () {
    const child = Bun.spawn({ cmd: [...cmd], cwd, env: stepEnvironment(), stdout: 'inherit', stderr: 'inherit' })
    const status = yield* Effect.promise(() => child.exited)

    if (status !== 0) return yield* new ScriptError({ message: `${cmd.join(' ')} exited ${status} in ${cwd}` })
  })

/** Each commit-pinned Kit source this checkout builds, by its path in the mirror. */
const kitSources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { root, mirror } = yield* layout
  const kits = path.join(root, 'kits')
  const names = yield* fs.readDirectory(kits)

  const configs = yield* Effect.forEach(
    names.map(name => path.join(kits, name, 'kitman.config.ts')),
    config => Effect.map(fs.readFileString(config), text => [...text.matchAll(sourcePin)])
  )

  const pins = new Map(configs.flat().map(([, url = '', ref = '']) => [`${url} ${ref}`, { url, ref }]))

  return [...pins.values()].map(pin => ({ ...pin, repository: path.join(mirror, pin.url.slice(forge.length)) }))
})

const sourcePin = new RegExp(`url: '(${forge}[^']+)',\\s+ref: '([0-9a-f]{40})'`, 'g')

const hasCommit = (repository: string, ref: string) =>
  Effect.promise(
    () =>
      Bun.spawn({
        cmd: ['git', '-C', repository, 'cat-file', '-e', `${ref}^{commit}`],
        env: stepEnvironment(),
        stdout: 'ignore',
        stderr: 'ignore'
      }).exited
  ).pipe(Effect.map(status => status === 0))

/** Fills the Runner's mirror of the Kit sources, the one command here that uses the network. */
const fillSources = Effect.gen(function* () {
  const { root } = yield* layout

  yield* Effect.forEach(
    yield* kitSources,
    ({ url, ref, repository }) =>
      Effect.gen(function* () {
        if (yield* hasCommit(repository, ref)) return

        yield* shell(['git', 'init', '--quiet', '--bare', repository], root)
        yield* shell(['git', '-C', repository, 'config', 'uploadpack.allowAnySHA1InWant', 'true'], root)
        yield* shell(['git', '-C', repository, 'fetch', '--quiet', '--depth', '1', url, ref], root)
        yield* shell(['git', '-C', repository, 'update-ref', `refs/pinned/${ref}`, ref], root)
      }),
    { concurrency: 4, discard: true }
  )
})

const prepare = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { root, scratch, copy, bin, config, vitest } = yield* layout

  const missing = yield* Effect.filter(yield* kitSources, ({ repository, ref }) =>
    Effect.map(hasCommit(repository, ref), held => !held)
  )

  if (missing.length > 0)
    return yield* new ScriptError({
      message: `Run \`bun scripts/benchmark-gate.ts --sources\` on this Runner first: no mirror of ${missing.map(({ url, ref }) => `${url} at ${ref}`).join(', ')}`
    })

  const git = Bun.which('git')

  if (git === null) return yield* new ScriptError({ message: 'git is not on PATH' })

  yield* fs.remove(scratch, { recursive: true, force: true })
  yield* fs.makeDirectory(bin, { recursive: true })
  yield* fs.makeDirectory(config, { recursive: true })
  yield* fs.writeFileString(path.join(config, '.bunfig.toml'), '[install]\nprefer = "offline"\n')
  yield* fs.writeFileString(
    path.join(bin, 'git'),
    [
      '#!/bin/sh',
      'case " $* " in',
      `*" fetch "*" ${forge}"*)`,
      '  echo "$*" >>"$KIT_SOURCE_FETCH_LOG"',
      `  sleep ${fetchDelaySeconds}`,
      '  ;;',
      'esac',
      `exec '${git}' "$@"`,
      ''
    ].join('\n')
  )
  yield* fs.chmod(path.join(bin, 'git'), 0o755)
  yield* fs.makeDirectory(copy, { recursive: true })
  yield* shell(['sh', '-c', `git ls-files -z | tar --null -T - -cf - | tar -x -C '${copy}'`], root)
  yield* shell(['bun', 'install', '--frozen-lockfile'], root)
  yield* shell(['bun', 'install', '--frozen-lockfile'], copy)
  // A mounted Nuxt test can pass its 10-second hook timeout on a cold `.vite`, so this run may fail: it only fills it.
  yield* Effect.ignore(shell(offline(vitest), root))
})

const measure = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { lanes, outputs, logs, temp, fetchLog } = yield* layout

  yield* Effect.forEach(outputs, output => fs.remove(output, { recursive: true, force: true }), { discard: true })
  yield* fs.makeDirectory(logs, { recursive: true })
  yield* fs.makeDirectory(temp, { recursive: true })
  yield* fs.writeFileString(fetchLog, '')

  const instructions = yield* instructionCounter
  const running = new Map<number, string>()
  const stepPeaks = new Map<string, number>()
  const walls = new Map<string, number>()

  const sample = Effect.map(anonymousKbBySession, sessions => {
    for (const [session, name] of running)
      stepPeaks.set(name, Math.max(stepPeaks.get(name) ?? 0, sessions.get(session) ?? 0))
  })

  yield* Effect.forkScoped(Effect.repeat(sample, Schedule.spaced('200 millis')))

  const run = (step: Step) =>
    Effect.gen(function* () {
      const log = path.join(logs, `${step.name}.log`)
      const startedAt = performance.now()

      const child = Bun.spawn({
        // One descriptor for both streams: two writers of a path overwrite each other, and an earlier sample's tail stays.
        cmd: offline(['sh', '-c', 'exec "$@" >"$0" 2>&1', log, ...step.command]),
        cwd: step.cwd,
        env: { ...stepEnvironment(), ...step.env },
        detached: true,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore'
      })

      running.set(child.pid, step.name)

      // A step left running after another fails would run into the next sample.
      const status = yield* Effect.promise(() => child.exited).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(() => {
            process.kill(-child.pid, 'SIGKILL')

            return child.exited
          })
        )
      )

      running.delete(child.pid)
      walls.set(step.name, Math.round(performance.now() - startedAt))

      if (status !== 0) {
        const written = yield* fs.readFileString(log)

        return yield* new ScriptError({ message: `${step.name} exited ${status}:\n${written.slice(-4_000)}` })
      }
    })

  yield* Effect.forEach(lanes, lane => Effect.forEach(lane, run, { discard: true }), {
    concurrency: 'unbounded',
    discard: true
  })

  const steps = lanes.flat()
  const stepWalls = steps.map(step => [`${step.name}_ms`, walls.get(step.name) ?? 0] as const)

  const stepMemory = steps.flatMap(step =>
    step.memory === true ? [[`${step.name}_peak_anon_kb`, stepPeaks.get(step.name) ?? 0] as const] : []
  )

  const fetches = (yield* fs.readFileString(fetchLog)).split('\n').filter(line => line !== '')

  const metrics = yield* encodeMetrics({
    // The sum, not the lanes' wall time: a gain on the shorter lane counts, as it would in the serial gate.
    gate_ms: stepWalls.reduce((sum, [, wall]) => sum + wall, 0),
    target_ms: steps.reduce((sum, step) => sum + (step.target === true ? (walls.get(step.name) ?? 0) : 0), 0),
    ...Object.fromEntries(stepWalls),
    // The largest step, not the lanes together: the gate runs these one after another.
    peak_anon_kb: Math.max(...stepMemory.map(([, memory]) => memory)),
    ...Object.fromEntries(stepMemory),
    kit_source_fetches: fetches.length,
    instructions: yield* instructions.read
  })

  yield* Console.log(metrics)
}).pipe(Effect.scoped)

runScript(process.argv.includes('--sources') ? fillSources : process.argv.includes('--prepare') ? prepare : measure)
