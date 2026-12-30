// Says whether checks in Environments give the results they give in the Runner's sandbox today, in at most 1.3 times the
// time. docs/research/environments/checks.md has the results for Kitman's own checks.
import type { RepositoryCheck, RunnerSettings, VerificationWorkUnit, WorkUnitOutcome } from '@kitman/core'
import { computePermits, makeReplicaSignals, superviseReplica } from '@kitman/agent-runtime/runner-replica'
import { makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { type CheckHistory, makeCheckHistory } from '@kitman/agent-runtime/check-stall'
import { dockerCheckPostgres } from '@kitman/agent-runtime/check-postgres'
import { Engine, EnvironmentImage } from '@kitman/agent-runtime/environment/engine'
import type { EngineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import { type EnvironmentSize, SizeReports } from '@kitman/agent-runtime/environment/environment-sizes'
import { measuredEngine } from '@kitman/agent-runtime/environment/measured-engine'
import { verificationBudget } from '@kitman/agent-runtime/resource-budget'
import { runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import { computeThreadBudget, effectiveCores } from '@kitman/agent-runtime/thread-budget'
import { type EnvironmentSandbox, verificationExecutor } from '@kitman/agent-runtime/verification-executor'
import { poolConcurrency, type ProfileChecks } from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { WorkAvailable } from '@kitman/live/rpc/runner-group'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { ChildProcessSpawner } from 'effect/process'
import { cpus, release, totalmem } from 'node:os'
import { egressService, engineService, systemctl } from '../apps/cli/src/engine-service.test-support'
import {
  cgroupOf,
  cgroupRoot,
  lease,
  loadNow,
  monotonicSeconds,
  onlineCpus,
  repoBinding,
  requireScopes,
  runInScope,
  spawnerIn,
  usageOf
} from './benchmark-machine'
import {
  type BothSetups,
  bunMismatch,
  type ComparedCheck,
  ComparisonJson,
  comparisonJson,
  compareEach,
  compareSetups,
  type CpuUse,
  environmentsFlags,
  inUseMemoryMib,
  otherCores,
  reportLines,
  type Setup,
  type Watched
} from './benchmark-environments-compare'
import { checkLogs } from './benchmark-environments-logs'
import { runCommand, runScript, ScriptError } from './script'

/** Set on the run inside the systemd scope, so it measures instead of starting another scope. */
const inScope = 'KITMAN_BENCHMARK_ENVIRONMENTS_SCOPE'

const Repository = Schema.Struct({
  /** What the report calls it. */
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u)),
  /** An https URL, or a directory on this machine. */
  source: Schema.String.check(Schema.isMinLength(1)),
  commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
  /** Its default branch, which is made to end at `commit`. */
  branch: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][\w./-]*$/u)),
  /**
   * Builds the image of its VMs from the default one, which it gets as `ENVIRONMENT_IMAGE`, with its own directory as the
   * context; the default one without it.
   */
  dockerfile: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

type Repository = typeof Repository.Type

const flagsOrFail = Effect.suspend(() => {
  const flags = environmentsFlags(process.argv.slice(2))

  return 'error' in flags ? Effect.fail(new ScriptError({ message: flags.error })) : Effect.succeed(flags)
})

const decodeRepositories = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Repository).check(Schema.isMinLength(1)))
)

const root = `${import.meta.dir}/..`

const kitman: Repository = {
  name: 'kitman',
  source: root,
  commit: 'da4f5ced1486c5812f46cab97d68cb8625198b19',
  branch: 'master',
  dockerfile: `${root}/docker/environment/kitman-checks.Dockerfile`
}

/** Paths in the file are relative to it. */
const repositoriesIn = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const listed = yield* fs.readFileString(file).pipe(
      Effect.flatMap(decodeRepositories),
      Effect.mapError(error => new ScriptError({ message: `--repositories ${file} cannot be read: ${error.message}` }))
    )

    const from = (entry: string) => path.resolve(path.dirname(file), entry)

    return listed.map(repository => ({
      ...repository,
      source: repository.source.startsWith('https://') ? repository.source : from(repository.source),
      ...(repository.dockerfile === undefined ? undefined : { dockerfile: from(repository.dockerfile) })
    }))
  })

/** `docker build` uses the daemon's own builder, so an image may start from one that only this machine has. */
const build = (tag: string, context: string, ...args: readonly string[]) =>
  Effect.acquireRelease(runCommand('docker', ['build', '--quiet', '--tag', tag, ...args, context]), () =>
    Effect.ignore(runCommand('docker', ['image', 'rm', tag]))
  )

/** Builds the image of `repository`'s VMs, and gives the archive of it that the Engine boots. */
const environmentImage = (repository: Repository, files: EngineFiles, batch: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const base = `kitman-environment:${batch}`
    const own = `kitman-environment-${repository.name}:${batch}`
    const archive = `${files.images}/${repository.name}.tar`

    yield* build(base, `${root}/docker/environment`)

    if (repository.dockerfile !== undefined)
      yield* build(
        own,
        path.dirname(repository.dockerfile),
        '--file',
        repository.dockerfile,
        '--build-arg',
        `ENVIRONMENT_IMAGE=${base}`
      )

    yield* runCommand('docker', ['save', '--output', archive, repository.dockerfile === undefined ? base : own])

    return EnvironmentImage.make(archive)
  }).pipe(Effect.scoped)

type Executor = ReturnType<typeof verificationExecutor>

/** A Runner's replica against a control plane in memory: gives `execute` one Verification at a time. */
const runnerOf = (execute: Executor) =>
  Effect.gen(function* () {
    const offered: VerificationWorkUnit[] = []
    const outcomes = new Map<string, Deferred.Deferred<WorkUnitOutcome>>()
    const signals = yield* makeReplicaSignals
    const compute = Effect.succeed(1)

    const services = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >()

    const ended = (id: string, outcome: WorkUnitOutcome) => {
      const waiting = outcomes.get(id)

      return waiting === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(waiting, outcome))
    }

    yield* Effect.forkScoped(
      superviseReplica({
        concurrency: Effect.succeed({ io: 1, compute: 1 }),
        control: () => ({
          claim: (_idempotencyKey, options) =>
            Effect.sync(() => {
              const workUnit = options.resolveOnly === true || options.pool !== 'compute' ? undefined : offered.shift()

              return workUnit === undefined ? {} : { workUnit }
            }),
          heartbeatReplica: () => Effect.void,
          heartbeatWork: () => Effect.succeed({ settled: false }),
          complete: ({ workUnitId, outcome }) => ended(workUnitId, outcome),
          release: (id, _lease, crashed) =>
            ended(id, { status: 'failed', failureSummary: crashed?.reason ?? 'the Runner gave it back' }),
          releaseUnstarted: id => ended(id, { status: 'failed', failureSummary: 'the Runner never started it' })
        }),
        signals,
        executor: {
          execute: unit =>
            unit.kind === 'verification'
              ? execute(unit).pipe(Effect.provide(Compression.layer), Effect.provideContext(services))
              : Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: 'Not part of the benchmark' })
        },
        permits: computePermits(compute)
      })
    )

    return (work: VerificationWorkUnit) =>
      Effect.gen(function* () {
        const outcome = yield* Deferred.make<WorkUnitOutcome>()
        outcomes.set(work.id, outcome)
        offered.push(work)
        yield* signals.push(WorkAvailable.make({}))

        return yield* Deferred.await(outcome)
      })
  })

/** The benchmark's own check databases on this machine's Docker, and what each has used since it started. */
const ownContainers = (batch: string) => {
  const used = new Map<string, number>()
  const cgroups = new Map<string, string>()

  const look = Effect.gen(function* () {
    const running = (yield* runCommand('docker', [
      'ps',
      '--quiet',
      '--no-trunc',
      '--filter',
      `name=kitman-check-pg-${batch}`
    ]))
      .split('\n')
      .filter(Boolean)

    for (const id of running) {
      const cgroup =
        cgroups.get(id) ??
        (yield* Effect.flatMap(runCommand('docker', ['inspect', '--format', '{{.State.Pid}}', id]), pid =>
          cgroupOf(Number(pid))
        ))

      cgroups.set(id, cgroup)
      used.set(id, yield* usageOf(cgroup))
    }

    return running.flatMap(id => cgroups.get(id) ?? [])
    // One can end while it is looked at.
  }).pipe(Effect.orElseSucceed((): readonly string[] => []))

  return { look, usedSeconds: () => [...used.values()].reduce((sum, seconds) => sum + seconds, 0) }
}

/** What all processes in the machine's cgroups used. The kernel's own threads, such as those that encrypt a disk, are in none. */
const allCgroupsUsage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  const used = yield* Effect.forEach(yield* fs.readDirectory(cgroupRoot), entry =>
    usageOf(`/${entry}`).pipe(Effect.orElseSucceed(() => 0))
  )

  return used.reduce((sum, seconds) => sum + seconds, 0)
})

/** The part of this machine that other work may keep busy on average during a valid sample. */
const allowedOtherShare = 0.1

const watchEvery = '1 second'

/** Watches the machine while a sample is taken: what other work used, and the memory the check itself needed. */
const machineWatch = (options: {
  readonly batch: string
  /** The cgroups that are the benchmark's own. */
  readonly own: readonly string[]
  readonly checksCgroup: string
  readonly quietWithinMinutes: number
  /** Whether a check runs now, not its setup. */
  readonly checking: () => boolean
  /** The peak the Engine saw of a check in a VM. */
  readonly peakInVm: (work: VerificationWorkUnit) => Effect.Effect<number | undefined>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const services = yield* Effect.context<FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>()
    const containers = ownContainers(options.batch)
    const allowed = (yield* onlineCpus).length * allowedOtherShare

    const cpuUse = Effect.gen(function* () {
      yield* containers.look
      const own = yield* Effect.forEach(options.own, usageOf)

      const used: CpuUse = {
        all: yield* allCgroupsUsage,
        own: own.reduce((sum, seconds) => sum + seconds, containers.usedSeconds())
      }

      return { used, at: yield* monotonicSeconds }
    }).pipe(Effect.orDie)

    /** The cores other work keeps busy while `run` runs. */
    const beside = <A, E, R>(run: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const from = yield* cpuUse
        const value = yield* run
        const to = yield* cpuUse

        return { value, other: otherCores(from.used, to.used, to.at - from.at) }
      })

    const waitUntilQuiet = Effect.gen(function* () {
      const from = yield* monotonicSeconds
      let said = false

      while (true) {
        const { other } = yield* beside(Effect.sleep('10 seconds'))

        if (other <= allowed || (yield* monotonicSeconds) - from > options.quietWithinMinutes * 60) return

        if (!said)
          yield* Console.error(
            `Other work keeps ${other.toFixed(1)} cores busy; waiting up to ${options.quietWithinMinutes} minutes for it to end`
          )
        said = true
      }
    })

    const memoryOf = (cgroup: string) =>
      fs.readFileString(`${cgroupRoot}${cgroup}/memory.stat`).pipe(
        Effect.map(stat => inUseMemoryMib(stat) ?? 0),
        Effect.orElseSucceed(() => 0)
      )

    const watched: Watched = (setup, run, work) =>
      Effect.gen(function* () {
        yield* waitUntilQuiet
        let peak: number | undefined

        const watching = Effect.gen(function* () {
          const databases = yield* containers.look

          if (setup === 'vm' || !options.checking()) return
          const used = yield* Effect.forEach([options.checksCgroup, ...databases], memoryOf)
          const together = used.reduce((sum, mib) => sum + mib, 0)

          if (options.checking()) peak = Math.max(peak ?? 0, together)
        }).pipe(Effect.andThen(Effect.sleep(watchEvery)), Effect.forever)

        const { value, other } = yield* Effect.scoped(Effect.andThen(Effect.forkScoped(watching), beside(run)))

        return {
          value,
          peakMemoryMib: setup === 'vm' ? yield* options.peakInVm(work) : peak,
          problems:
            other <= allowed
              ? []
              : [
                  `other work kept ${other.toFixed(1)} cores of this machine busy, and a valid sample allows ${allowed.toFixed(1)}`
                ]
        }
      }).pipe(Effect.provideContext(services))

    return watched
  })

/** The checks of `profile` that run in both setups. */
const comparableChecks = (profile: ProfileChecks | undefined, only: readonly string[] | undefined) => {
  const named = (profile?.checks ?? []).filter(({ name }) => only === undefined || only.includes(name))
  // A pipeline check needs a Docker of its own beside srt, and one with Secrets never runs in `vm`.
  const runsInBoth = (check: RepositoryCheck) => check.pipeline !== true && (check.secrets ?? []).length === 0

  return {
    checks: named.filter(runsInBoth).map(Struct.omit(['tier', 'affected', 'changedCommand', 'paths'])),
    leftOut: named.filter(check => !runsInBoth(check)).map(({ name }) => name),
    unknown: (only ?? []).filter(name => !named.some(check => check.name === name))
  }
}

const bunVersionCheck = {
  name: 'bun-version',
  command: 'if command -v bun >/dev/null; then bun --version; else echo none; fi'
}

const measure = Effect.gen(function* () {
  const flags = yield* flagsOrFail
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const repositories = flags.repositories === undefined ? [kitman] : yield* repositoriesIn(flags.repositories)
  const own = yield* cgroupOf('self')
  const layers = { runner: `${own}/runner`, checks: `${own}/checks` }

  yield* Effect.forEach(Object.values(layers), layer => fs.makeDirectory(`${cgroupRoot}${layer}`), { discard: true })
  yield* fs.writeFileString(`${cgroupRoot}${layers.runner}/cgroup.procs`, '0')
  // Without it the kernel counts no memory of the layers; it takes no process in the scope's own cgroup.
  yield* fs
    .writeFileString(`${cgroupRoot}${own}/cgroup.subtree_control`, '+memory')
    .pipe(
      Effect.mapError(
        ({ message }) => new ScriptError({ message: `systemd's user manager does not delegate memory: ${message}` })
      )
    )

  const home = yield* Config.String('HOME')
  const cacheHome = yield* Config.String('XDG_CACHE_HOME').pipe(Config.withDefault(path.join(home, '.cache')))
  const batch = `be-${(yield* Clock.currentTimeMillis).toString(36)}`
  const work = path.join(cacheHome, 'kitman-benchmark', batch)

  yield* Effect.acquireRelease(fs.makeDirectory(work, { recursive: true }), () =>
    fs.remove(work, { recursive: true }).pipe(Effect.ignore)
  )

  const computeConcurrency = poolConcurrency(
    { ioConcurrency: 1, computeConcurrency: flags.computeConcurrency satisfies RunnerSettings['computeConcurrency'] },
    effectiveCores(),
    totalmem()
  ).compute

  const budget = verificationBudget({ computeConcurrency })
  const { files, unit, runnerId } = yield* engineService({ within: work })

  const egress = yield* egressService(runnerId, {
    program: [process.execPath, `${root}/apps/cli/src/index.ts`],
    within: work
  })

  const serviceCgroups = yield* Effect.forEach([unit, egress.unit], service =>
    Effect.map(systemctl('show', service, '--property=ControlGroup', '--value'), cgroup => cgroup.trim())
  )

  const load = yield* loadNow

  yield* Console.log(
    [
      `smolvm ${pinnedEngine.version}, Linux ${release()} ${process.arch}, ${cpus()[0]?.model.trim() ?? 'unknown processor'}, ${cpus().length} threads, ${Math.round(totalmem() / 1024 ** 3)} GiB`,
      `Each Verification has what 1 of ${computeConcurrency} on a Runner gets: ${budget.workers} workers, and in a VM ${Math.ceil(budget.cpuCores)} processors and ${Math.ceil(budget.memoryMaxBytes / 1024 ** 3)} GiB`,
      `Load averages at the start: ${load.one.toFixed(2)} ${load.five.toFixed(2)} ${load.fifteen.toFixed(2)}`
    ].join('\n')
  )

  const sizes: EnvironmentSize[] = []

  const engine = Context.get(
    yield* Layer.build(
      measuredEngine({ runnerId: batch, file: path.join(work, 'sizes.json') }).pipe(
        Layer.provide(engineLayer(files.socket, egress.control)),
        Layer.provide(Layer.succeed(SizeReports, { report: size => Effect.sync(() => void sizes.push(size)) }))
      )
    ),
    Engine
  )

  const environments = makeCheckEnvironments({ engine, runnerId: batch, noteKey: SecureRandom.uuidV4Unsafe() })

  /** A finished size is reported within about a second. */
  const peakInVm = ({ id, checks }: VerificationWorkUnit) =>
    Effect.gen(function* () {
      for (let look = 0; look < 20; look += 1) {
        const size = sizes.find(({ name, work }) => work.workUnitId === id && name === checks[0]?.name)

        if (size !== undefined) return size.partial ? undefined : size.peakMemoryMib
        yield* Effect.sleep('500 millis')
      }

      return undefined
    })

  let checking = false
  const seen = makeCheckHistory()

  /** The Runner asks it right before a check starts and tells it right after, and at no setup. */
  const checkHistory: CheckHistory = {
    stallBound: check => Effect.tap(seen.stallBound(check), () => Effect.sync(() => void (checking = true))),
    ran: (check, took) =>
      Effect.andThen(
        Effect.sync(() => void (checking = false)),
        seen.ran(check, took)
      )
  }

  const watched = yield* machineWatch({
    batch,
    own: [own, ...serviceCgroups],
    checksCgroup: layers.checks,
    quietWithinMinutes: flags.quietWithinMinutes,
    checking: () => checking,
    peakInVm
  })

  const compareRepository = (repository: Repository) =>
    Effect.gen(function* () {
      const origin = path.join(work, `${repository.name}.git`)
      yield* runCommand('git', ['init', '--quiet', '--bare', origin])
      yield* runCommand('git', ['-C', origin, 'symbolic-ref', 'HEAD', `refs/heads/${repository.branch}`])
      yield* runCommand('git', [
        '-C',
        origin,
        'fetch',
        '--quiet',
        repository.source,
        `+${repository.commit}:refs/heads/${repository.branch}`
      ])

      yield* Console.log(`${repository.name} at ${repository.commit}: building the image of its VMs`)
      const image = yield* environmentImage(repository, files, batch)
      const rootDir = path.join(work, 'verifications')
      const kitmanConfigDir = path.join(work, 'config')
      const apiUrl = 'https://kitman.invalid'
      let profile: ProfileChecks | undefined

      const srt = {
        backend: 'srt',
        apiUrl,
        runner: {
          workRoot: rootDir,
          bundleCache: path.join(kitmanConfigDir, 'bundles'),
          kitmanConfigDir,
          authStore: path.join(kitmanConfigDir, 'auth.json')
        }
      } as const

      const vm: EnvironmentSandbox = {
        backend: 'vm',
        apiUrl,
        engine,
        files,
        image,
        runnerId: batch,
        environments,
        certificate: Effect.map(runnerAuthority(path.join(work, 'authority')), ({ certificate }) => certificate),
        otherwise: srt
      }

      const logs = checkLogs()

      const executorIn = (sandbox: typeof srt | typeof vm): Executor => {
        const execute = verificationExecutor({
          rootDir,
          packageCacheDir: path.join(work, 'packages'),
          known: () => Effect.succeed([]),
          resolveChecks: ({ checks }, atBase) => {
            profile = atBase

            // Its log is kept beside these.
            return Effect.succeed({ checks, checkFiles: 0 })
          },
          postgres: dockerCheckPostgres('benchmark-environments', batch),
          threadBudget: computeThreadBudget(computeConcurrency),
          budget,
          checkHistory,
          runFiles: logs.runFiles,
          sandbox
        })

        return unit =>
          execute(unit).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              spawnerIn(spawner, `${cgroupRoot}${layers.checks}`)
            ),
            Effect.ensuring(Effect.sync(() => void (checking = false)))
          )
      }

      const executors: BothSetups<(unit: VerificationWorkUnit) => Effect.Effect<WorkUnitOutcome>> = {
        sandbox: yield* runnerOf(executorIn(srt)),
        vm: yield* runnerOf(executorIn(vm))
      }

      const now = yield* Clock.currentTimeMillis

      const workOf = (check: VerificationWorkUnit['checks'][number], id: string): VerificationWorkUnit => ({
        kind: 'verification',
        id: `${batch}-${id}`,
        workspaceId: 'benchmark-workspace',
        teamId: 'benchmark-team',
        runId: `${batch}-${id}`,
        stepKey: 'verify',
        resourceClass: 'compute',
        lease: lease(0, now),
        repoBinding: {
          ...repoBinding(origin),
          id: `benchmark-${repository.name}`,
          name: repository.name,
          defaultTargetBranch: repository.branch
        },
        revision: repository.commit,
        // The baseline is the head, so a Verification runs its check once.
        baseline: repository.commit,
        checks: [check]
      })

      /** What `bun --version` says where the checks run; it also warms what a Runner has warm, as the image. */
      const bunIn = (setup: Setup) =>
        Effect.gen(function* () {
          const outcome = yield* executors[setup](workOf(bunVersionCheck, `${repository.name}-bun-${setup}`))
          const said = outcome.evidence?.head.checks[0]

          return said?.status === 'passed'
            ? said.outputTail
            : yield* new ScriptError({
                message: `${repository.name} cannot be checked in the ${setup}: ${outcome.failureSummary ?? said?.outputTail ?? outcome.status}`
              })
        })

      const bun = { sandbox: yield* bunIn('sandbox'), vm: yield* bunIn('vm') }
      const mismatch = bunMismatch(bun)

      if (mismatch !== undefined) return yield* new ScriptError({ message: mismatch })
      const { checks, leftOut, unknown } = comparableChecks(profile, flags.checks)

      if (unknown.length > 0)
        return yield* new ScriptError({ message: `${repository.name} has no check ${unknown.join(', ')}` })

      if (checks.length === 0) return yield* new ScriptError({ message: `${repository.name} has no check to compare` })

      yield* Console.log(
        [
          `${repository.name}: Bun ${bun.vm.trim()} in both setups, checks ${checks.map(({ name }) => name).join(', ')}`,
          ...(leftOut.length === 0 ? [] : [`Left out, as a pipeline or for its Secrets: ${leftOut.join(', ')}`])
        ].join('\n')
      )

      return yield* compareSetups({
        checks: checks.map((check): ComparedCheck => ({ ...check, repository: repository.name })),
        rounds: flags.rounds,
        retakes: flags.retakes,
        executors,
        workOf,
        watched,
        outputOf: logs.outputOf,
        said: Console.log
      })
    }).pipe(Effect.scoped)

  const comparison = yield* compareEach(repositories, flags.rounds, compareRepository)

  yield* Console.log(['', ...reportLines(comparison)].join('\n'))
  yield* Console.log(yield* Schema.encodeEffect(Schema.fromJsonString(ComparisonJson))(comparisonJson(comparison)))

  if (comparison.verdict !== 'pass') yield* Effect.sync(() => (process.exitCode = 1))
}).pipe(Effect.scoped)

const inSystemdScope = Effect.gen(function* () {
  yield* flagsOrFail
  yield* requireScopes
  const obstacle = yield* environmentObstacle()

  if (obstacle !== undefined) return yield* new ScriptError({ message: `Nothing can be compared: ${obstacle}` })

  yield* runCommand('docker', ['info', '--format', '{{.ServerVersion}}']).pipe(
    Effect.mapError(() => new ScriptError({ message: 'The benchmark needs a Docker daemon the docker CLI reaches' }))
  )

  const status = yield* runInScope({
    unit: `kitman-benchmark-environments-${process.pid}`,
    script: import.meta.path,
    marker: [inScope, '1']
  })

  // The run in the scope has said why; its JSON stays the last line.
  if (status !== 0) yield* Effect.sync(() => (process.exitCode = status))
})

if (import.meta.main)
  runScript(
    Effect.flatMap(Config.option(Config.String(inScope)), scope => (Option.isNone(scope) ? inSystemdScope : measure))
  )
