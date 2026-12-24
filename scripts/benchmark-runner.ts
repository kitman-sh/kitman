import {
  type AgentStepWorkUnit,
  poolConcurrency,
  type VerificationWorkUnit,
  type WorkUnit,
  type WorkUnitOutcome
} from '@kitman/core'
import { totalmem } from 'node:os'
import { Compression } from '@kitman/core/compression'
import { agentStepExecutor } from '@kitman/agent-runtime/agent-step-executor'
import { dockerCheckPostgres } from '@kitman/agent-runtime/check-postgres'
import { harnessAdapter } from '@kitman/agent-runtime/harness-adapters'
import { worktreeSessionDirectory } from '@kitman/agent-runtime/harness-sessions'
import {
  makeReplicaSignals,
  superviseReplica,
  computePermits,
  type RunnerReplicaControl
} from '@kitman/agent-runtime/runner-replica'
import { computeThreadBudget, effectiveCores } from '@kitman/agent-runtime/thread-budget'
import { verificationExecutor } from '@kitman/agent-runtime/verification-executor'
import { WorkAvailable } from '@kitman/live/rpc/runner-group'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as DateTime from 'effect/DateTime'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { encodeMetrics } from './benchmark-support'
import {
  allowedCpus,
  cgroupUsageSeconds,
  consumersByCommand,
  cpuIds,
  cpuList,
  failureLines,
  layerLines,
  loadAverage,
  liveThroughout,
  loadLines,
  machineBusySeconds,
  missingScripts,
  printable,
  processKey,
  processSeconds,
  runnerFlags,
  sampleProblems,
  takeNext,
  topConsumers,
  type LoadSample,
  type StepLife
} from './benchmark-runner-measure'
import { runCommand, runScript, ScriptError } from './script'

/** Set on the run inside the systemd scope, to the CPUs it asked for, so it measures instead of starting another scope. */
const inScope = 'KITMAN_BENCHMARK_RUNNER_SCOPE'

const cgroupRoot = '/sys/fs/cgroup'

const decodePackageJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }))
)

/** Leaves the Kitman Step this may run in, and a database a check could take for its own. */
const runnerEnvironment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('KITMAN_') && name !== 'POSTGRES_URL')
  )

const flagsOrFail = Effect.suspend(() => {
  const flags = runnerFlags(process.argv.slice(2))

  return 'error' in flags ? Effect.fail(new ScriptError({ message: flags.error })) : Effect.succeed(flags)
})

const readKernel = <A>(path: string, parse: (text: string) => A | undefined) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    fs.readFileString(path).pipe(
      Effect.mapError(error => new ScriptError({ message: `Cannot read ${path}: ${error.message}` })),
      Effect.flatMap(text => {
        const read = parse(text)

        return read === undefined
          ? Effect.fail(new ScriptError({ message: `${path} does not hold what the benchmark reads` }))
          : Effect.succeed(read)
      })
    )
  )

const usageOf = (cgroup: string) => readKernel(`${cgroupRoot}${cgroup}/cpu.stat`, cgroupUsageSeconds)

const machineNow = readKernel('/proc/stat', machineBusySeconds)

const loadNow = readKernel('/proc/loadavg', loadAverage)

const onlineCpus = readKernel('/sys/devices/system/cpu/online', cpuIds)

const cgroupOf = (pid: number | 'self') => readKernel(`/proc/${pid}/cgroup`, text => /^0::(\/\S*)$/m.exec(text)?.[1])

const monotonicSeconds = Effect.sync(() => performance.now() / 1000)

/** Starts this script again in a systemd scope of its own, whose cgroup it splits by layer, limited to `--cpus`. */
const inSystemdScope = Effect.gen(function* () {
  const flags = yield* flagsOrFail
  const fs = yield* FileSystem.FileSystem
  const online = yield* onlineCpus
  const cpus = flags.cpus === undefined ? undefined : allowedCpus(flags.cpus, online)

  if (flags.cpus !== undefined && cpus === undefined)
    return yield* new ScriptError({
      message: `--cpus ${flags.cpus} is not a count or list of this machine's online CPUs, ${cpuList(online)}`
    })

  if (Bun.which('systemd-run') === null || !(yield* fs.exists(`${cgroupRoot}/cgroup.controllers`)))
    return yield* new ScriptError({ message: 'The benchmark runs on Linux with systemd and cgroup v2 only' })

  // The user manager delegates cpuset on some hosts only; elsewhere the scope's processes are pinned instead.
  const userControllers = yield* fs
    .readFileString(
      `${cgroupRoot}/user.slice/user-${process.getuid?.()}.slice/user@${process.getuid?.()}.service/cgroup.controllers`
    )
    .pipe(Effect.orElseSucceed(() => ''))

  const cpuset = cpus !== undefined && userControllers.split(/\s+/).includes('cpuset')
  const unit = `kitman-benchmark-runner-${process.pid}`

  const command = [
    'systemd-run',
    '--user',
    '--scope',
    '--quiet',
    '--collect',
    `--unit=${unit}`,
    '--property=Delegate=yes',
    ...(cpus !== undefined && cpuset ? [`--property=AllowedCPUs=${cpuList(cpus)}`] : []),
    '--',
    ...(cpus !== undefined && !cpuset ? ['taskset', '--cpu-list', cpuList(cpus)] : []),
    process.execPath,
    // The checkout's .env would put back the KITMAN_ variables the environment below leaves out.
    '--no-env-file',
    import.meta.path,
    ...process.argv.slice(2)
  ]

  const status = yield* Effect.acquireUseRelease(
    Effect.sync(() =>
      Bun.spawn(command, {
        stdio: ['inherit', 'inherit', 'inherit'],
        env: {
          ...runnerEnvironment(),
          [inScope]: cpus === undefined ? 'all' : `${cpuList(cpus)} ${cpuset ? 'AllowedCPUs' : 'taskset'}`
        }
      })
    ),
    child => Effect.promise(() => child.exited),
    (child, exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : Effect.gen(function* () {
            // The benchmark cleans up after itself on SIGTERM; stopping the scope ends whatever it left.
            child.kill('SIGTERM')
            yield* Effect.promise(() => child.exited).pipe(Effect.timeout('2 minutes'), Effect.ignore)
            yield* Effect.promise(
              () =>
                Bun.spawn(['systemctl', '--user', 'stop', `${unit}.scope`], { stdout: 'ignore', stderr: 'ignore' })
                  .exited
            )
          })
  )

  if (status !== 0) return yield* new ScriptError({ message: `The benchmark exited with ${status}` })
})

/** Every process's `comm` and CPU seconds, by pid and start time; one that ends while it reads is left out. */
const processesNow = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const pids = (yield* fs.readDirectory('/proc')).filter(entry => /^\d+$/.test(entry))
  const read = new Map<string, { pid: number; command: string; seconds: number }>()

  yield* Effect.forEach(
    pids,
    pid =>
      fs.readFileString(`/proc/${pid}/stat`).pipe(
        Effect.tap(stat =>
          Effect.sync(() => {
            const { command, seconds, started } = processSeconds(stat)

            read.set(processKey(Number(pid), started), { pid: Number(pid), command, seconds })
          })
        ),
        Effect.ignore
      ),
    { concurrency: 32, discard: true }
  )

  return read
})

/** Spawns each command in `cgroup`: the shell moves itself there before it execs the command, so its children follow. */
const spawnerIn = (base: ChildProcessSpawner.ChildProcessSpawner['Service'], cgroup: string) =>
  ChildProcessSpawner.make(command =>
    base.spawn(ChildProcess.prefix('/bin/sh', ['-c', `echo 0 > '${cgroup}/cgroup.procs' && exec "$@"`, 'sh'])(command))
  )

const lease = (index: number, now: number) => ({
  leaseOwnerId: 'benchmark-runner',
  runnerReplicaId: 'benchmark-replica',
  leaseId: `benchmark-lease-${index}`,
  attempt: 1,
  fencingToken: '1',
  capacitySlot: `slot-${index + 1}`,
  // A Runner renews its lease at half its length, as against Kitman's 60 s leases.
  leaseExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
  lastHeartbeatAt: DateTime.formatIso(DateTime.makeUnsafe(now))
})

const repoBinding = (origin: string) => ({
  id: 'benchmark-repository',
  provider: 'gitlab' as const,
  host: 'gitlab.invalid',
  owner: 'kitman',
  name: 'platform',
  repositoryUrl: origin,
  defaultTargetBranch: 'master'
})

const measure = (scope: string) =>
  Effect.gen(function* () {
    const flags = yield* flagsOrFail
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const base = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = path.dirname(path.dirname(import.meta.path))
    const [requestedCpus = 'all', cpuMethod = ''] = scope.split(' ')
    const online = yield* onlineCpus

    const effective = yield* readKernel('/proc/self/status', status => {
      const list = /^Cpus_allowed_list:\s*(\S+)$/m.exec(status)?.[1]

      return list === undefined ? undefined : cpuIds(list)
    })

    if (requestedCpus !== 'all' && cpuList(effective) !== requestedCpus)
      return yield* new ScriptError({
        message: `The benchmark may run on CPUs ${cpuList(effective)}, not the ${requestedCpus} it asked for: a parent cpuset limits it`
      })

    const cpus = `${cpuList(effective)}, ${effective.length} of ${online.length} online${requestedCpus === 'all' ? '' : ` by ${cpuMethod}`}`

    const commit = yield* runCommand('git', [
      '-C',
      root,
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${flags.commit}^{commit}`
    ]).pipe(
      Effect.mapError(() => new ScriptError({ message: `--commit ${flags.commit} is not a commit of this checkout` }))
    )

    const packageJson = yield* runCommand('git', ['-C', root, 'show', `${commit}:package.json`]).pipe(
      Effect.flatMap(decodePackageJson),
      Effect.mapError(() => new ScriptError({ message: `Cannot read the scripts of package.json at ${commit}` }))
    )

    const unknownChecks = missingScripts(Object.keys(packageJson.scripts), flags.checks)

    if (unknownChecks.length > 0)
      return yield* new ScriptError({
        message: `--checks names ${unknownChecks.join(', ')}, which package.json at ${commit.slice(0, 12)} has no script for`
      })

    yield* runCommand('docker', ['info', '--format', '{{.ServerVersion}}']).pipe(
      Effect.mapError(() => new ScriptError({ message: 'The benchmark needs a Docker daemon the docker CLI reaches' }))
    )

    const own = yield* cgroupOf('self')
    const home = yield* Config.String('HOME')
    const cacheHome = yield* Config.String('XDG_CACHE_HOME').pipe(Config.withDefault(path.join(home, '.cache')))
    const batch = `benchmark-${(yield* Clock.currentTimeMillis).toString(36)}`
    const work = path.join(cacheHome, 'kitman-benchmark', 'runner', batch)

    // Removed last, once the workers using it have stopped, however the batch ends.
    yield* Effect.acquireRelease(fs.makeDirectory(work, { recursive: true }), () =>
      fs.remove(work, { recursive: true }).pipe(Effect.ignore)
    )

    // The batch's own origin, so nothing reaches this checkout's remotes or another batch's refs.
    const origin = path.join(work, 'origin.git')
    const objects = yield* runCommand('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'])

    yield* runCommand('git', ['init', '--quiet', '--bare', origin])
    yield* runCommand('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/master'])
    yield* fs.writeFileString(path.join(origin, 'objects', 'info', 'alternates'), `${path.join(objects, 'objects')}\n`)
    yield* runCommand('git', ['-C', origin, 'fetch', '--quiet', root, `+${commit}:refs/heads/master`])

    const layers = { runner: `${own}/runner`, checks: `${own}/checks`, agents: `${own}/agents` }

    yield* Effect.forEach(Object.values(layers), layer => fs.makeDirectory(`${cgroupRoot}${layer}`), { discard: true })
    yield* fs.writeFileString(`${cgroupRoot}${layers.runner}/cgroup.procs`, '0')

    yield* Console.log(
      `Runner benchmark: ${flags.verifications} Verifications of ${commit.slice(0, 12)} (${flags.checks.join(', ')}) and ${flags.steps} StepAttempts on a fake Harness, CPUs ${cpus}`
    )

    // The machine before the batch: a busy one shows here, and in what the batch's numbers call other.
    const beforeAt = yield* monotonicSeconds
    const before = { machine: yield* machineNow, processes: yield* processesNow }
    yield* Effect.sleep(`${flags.beforeSeconds} seconds`)
    const settledAt = yield* monotonicSeconds
    const settled = { load: yield* loadNow, machine: yield* machineNow, processes: yield* processesNow }
    const beforeSeconds = settledAt - beforeAt
    const beforeBusy = beforeSeconds > 0 ? (settled.machine - before.machine) / beforeSeconds : 0

    yield* Console.log(
      [
        `Before the batch (${beforeSeconds.toFixed(1)} s): load ${settled.load.one.toFixed(2)} ${settled.load.five.toFixed(2)} ${settled.load.fifteen.toFixed(2)}, ${beforeBusy.toFixed(2)} cores busy of ${online.length}`,
        ...topConsumers(before.processes, settled.processes, 5).map(
          consumer => `  ${printable(consumer.command, 16)} (${consumer.pid}): ${consumer.seconds.toFixed(1)} cpu_s`
        )
      ].join('\n')
    )

    const layerUsage = Effect.all({
      runner: usageOf(layers.runner),
      checks: usageOf(layers.checks),
      agents: usageOf(layers.agents),
      machine: machineNow
    })

    const atStart = yield* processesNow
    const seen = new Map<string, { command: string; from: number; to: number }>()

    const noteProcesses = Effect.gen(function* () {
      for (const [key, { command, seconds }] of yield* processesNow) {
        const known = seen.get(key)

        if (known !== undefined) known.to = seconds
        // Its comm only: a command line can carry a credential.
        else seen.set(key, { command: printable(command, 16), from: atStart.get(key)?.seconds ?? 0, to: seconds })
      }
    })

    const startedAt = yield* monotonicSeconds
    const start = yield* layerUsage
    const samples: LoadSample[] = []
    let lastBusy = settled.machine
    let lastAt = settledAt

    const takeSample = Effect.gen(function* () {
      const at = yield* monotonicSeconds
      const busy = yield* machineNow

      const sample = {
        atSeconds: at - startedAt,
        load: yield* loadNow,
        busyCores: at > lastAt ? (busy - lastBusy) / (at - lastAt) : 0
      }

      samples.push(sample)
      lastBusy = busy
      lastAt = at

      return sample
    })

    yield* takeSample

    const sampling = yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          yield* Effect.sleep(`${flags.sampleEverySeconds} seconds`)
          const sample = yield* takeSample
          yield* noteProcesses
          yield* Console.error(loadLines([sample])[1])
        })
      )
    )

    const now = yield* Clock.currentTimeMillis

    const verifications = Array.from({ length: flags.verifications }, (_, index): VerificationWorkUnit => ({
      kind: 'verification',
      id: `${batch}-verification-${index + 1}`,
      workspaceId: 'benchmark-workspace',
      teamId: 'benchmark-team',
      runId: `${batch}-run-${index + 1}`,
      stepKey: 'verify',
      resourceClass: 'compute',
      lease: lease(index, now),
      repoBinding: repoBinding(origin),
      revision: commit,
      // The baseline is the head, so each Verification runs its checks once, as one whose baseline evidence is kept does.
      baseline: commit,
      checks: flags.checks.map(name => ({ name, command: `bun run ${name}` }))
    }))

    const steps = Array.from({ length: flags.steps }, (_, index): AgentStepWorkUnit => ({
      kind: 'agent_step',
      id: `${batch}-step-${index + 1}`,
      workspaceId: 'benchmark-workspace',
      teamId: 'benchmark-team',
      runId: `${batch}-step-run-${index + 1}`,
      stepKey: 'implement',
      resourceClass: 'io',
      attempt: 1,
      lease: lease(flags.verifications + index, now),
      brief: {
        stepAttemptId: `${batch}-step-${index + 1}`,
        harness: 'claude',
        prompt: 'Wait for the benchmark',
        outputSchema: { type: 'object' }
      },
      stepCredential: 'benchmark',
      checkout: 'write',
      repoBinding: repoBinding(origin),
      branch: `kitman/benchmark/${batch}-${index + 1}`,
      baseRevision: commit
    }))

    const queue: WorkUnit[] = verifications.flatMap((verification, index) => {
      const step = steps[index]

      return step === undefined ? [verification] : [verification, step]
    })

    queue.push(...steps.slice(verifications.length))

    const pools = poolConcurrency(
      { ioConcurrency: flags.ioConcurrency ?? Math.max(steps.length, 1), computeConcurrency: flags.computeConcurrency },
      effectiveCores(),
      yield* Effect.sync(totalmem)
    )

    const threadBudget = computeThreadBudget(pools.compute)

    yield* Console.log(
      `${pools.io} io slots (${flags.ioConcurrency === undefined ? 'one per StepAttempt' : 'as asked'}), ${pools.compute} compute slots, each check's thread budget ${threadBudget}`
    )

    let verificationsRunning = 0
    let verificationsPeak = 0
    const verified = yield* Deferred.make<void>()
    const allDone = yield* Deferred.make<void>()
    const outcomes = new Map<string, WorkUnitOutcome>()
    const ended = new Set<string>()

    const lives = new Map<string, { -readonly [Key in keyof StepLife]: StepLife[Key] }>(
      steps.map(step => [step.id, { id: step.id.slice(batch.length + 1) }])
    )

    let verificationsLeft = verifications.length
    let transcriptEntries = 0
    let checkpointsSaved = 0

    const stepEnded = (id: string, because: string) =>
      Effect.gen(function* () {
        const life = lives.get(id)

        if (life === undefined || life.endedAt !== undefined) return
        life.endedAt = (yield* monotonicSeconds) - startedAt
        life.endedBecause = because
      })

    /** Once its slot is done with it, after the supervisor has recorded its outcome, if it had one. */
    const unitEnded = (unit: WorkUnit) =>
      Effect.gen(function* () {
        if (ended.has(unit.id)) return
        ended.add(unit.id)

        const outcome = outcomes.get(unit.id)
        yield* stepEnded(unit.id, outcome === undefined ? 'it ended without an outcome' : `it ${outcome.status}`)

        if (unit.kind === 'verification') {
          verificationsLeft -= 1

          if (verificationsLeft === 0) yield* Deferred.succeed(verified, undefined)
        }

        if (ended.size === verifications.length + steps.length) yield* Deferred.succeed(allDone, undefined)
      })

    const control = (): RunnerReplicaControl => {
      let claimed: WorkUnit | undefined

      return {
        claim: (_idempotencyKey, options) =>
          Effect.sync(() => {
            claimed = options.resolveOnly === true ? undefined : takeNext(queue, options.pool)

            return claimed === undefined ? {} : { workUnit: claimed }
          }),
        heartbeatReplica: () => Effect.void,
        heartbeatWork: () => Effect.succeed({ settled: false }),
        complete: completion => Effect.sync(() => void outcomes.set(completion.workUnitId, completion.outcome)),
        release: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        finished: () => (claimed === undefined ? Effect.void : unitEnded(claimed))
      }
    }

    const adapter = harnessAdapter('claude')
    const harnessHome = path.join(work, 'home')
    const harness = path.join(root, 'scripts', 'benchmark-runner-harness.ts')
    const agentsSpawner = spawnerIn(base, `${cgroupRoot}${layers.agents}`)
    const done = Deferred.isDone(verified)
    const seedBytes = flags.sessionMib * 1024 * 1024

    const runStep = agentStepExecutor({
      rootDir: path.join(work, 'steps'),
      home: harnessHome,
      sandbox: 'host',
      runnerScope: yield* Effect.scope,
      heartbeat: () => Effect.map(done, finished => ({ settled: finished, outputSubmitted: finished })),
      transcripts: (_work, entries) => Effect.sync(() => void (transcriptEntries += entries.length)),
      checkpoints: {
        resume: () => Effect.undefined,
        save: () => Effect.sync(() => void (checkpointsSaved += 1)),
        sessionUpdated: () => Effect.never
      },
      runAgent: (work, worktree, session, _steered, _refused, launched) =>
        Effect.gen(function* () {
          const directory = adapter === undefined ? undefined : worktreeSessionDirectory(adapter, harnessHome, worktree)

          if (directory === undefined)
            return yield* new ScriptError({ message: 'The claude adapter keeps no sessions' })

          const sessionFile = path.join(directory, `${session.id}.jsonl`)

          const child = yield* agentsSpawner.spawn(
            ChildProcess.make(
              process.execPath,
              [harness, sessionFile, String(flags.sessionMib), String(flags.harnessEverySeconds), session.id],
              { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' }
            )
          )

          const exited = child.exitCode.pipe(
            Effect.map(code => `its Harness exited with ${code}`),
            Effect.orElseSucceed(() => 'its Harness could not be watched')
          )

          const seeded = Effect.gen(function* () {
            while (
              !(yield* fs.stat(sessionFile).pipe(
                Effect.map(info => Number(info.size) >= seedBytes),
                Effect.orElseSucceed(() => false)
              ))
            )
              yield* Effect.sleep('200 millis')
          })

          const failed = (summary: string) =>
            Effect.as(stepEnded(work.id, summary), { status: 'failed' as const, summary })

          const startup = yield* Effect.raceFirst(Effect.as(seeded, undefined), exited).pipe(
            Effect.timeoutOption('2 minutes')
          )

          if (Option.isNone(startup)) return yield* failed('its Harness wrote no session in 2 minutes')

          if (startup.value !== undefined) return yield* failed(startup.value)

          const life = lives.get(work.id)

          if (life !== undefined) life.readyAt = (yield* monotonicSeconds) - startedAt
          yield* launched

          // The Harness's backend asks Kitman every 10 s whether the Output is in.
          const answered = Effect.gen(function* () {
            while (!(yield* done)) yield* Effect.sleep('10 seconds')
          })

          const lost = yield* Effect.raceFirst(Effect.as(answered, undefined), exited)

          return lost === undefined ? { status: 'finished' as const } : yield* failed(lost)
        }).pipe(Effect.scoped)
    })

    const runVerification = verificationExecutor({
      rootDir: path.join(work, 'verifications'),
      known: () => Effect.succeed([]),
      postgres: dockerCheckPostgres('benchmark-runner', batch),
      threadBudget
    })

    const checksSpawner = spawnerIn(base, `${cgroupRoot}${layers.checks}`)

    const platform = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >()

    const execute = (unit: WorkUnit) => {
      switch (unit.kind) {
        case 'verification':
          return Effect.sync(() => {
            verificationsRunning += 1
            verificationsPeak = Math.max(verificationsPeak, verificationsRunning)
          }).pipe(
            Effect.andThen(runVerification(unit)),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, checksSpawner),
            Effect.ensuring(
              Effect.sync(() => {
                verificationsRunning -= 1
              })
            )
          )
        case 'agent_step':
          return runStep(unit)
        case 'orchestration':
        case 'capture':
          return Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: 'Not part of the benchmark' })
      }
    }

    const supervised = yield* Effect.forkScoped(
      superviseReplica({
        concurrency: Effect.succeed(pools),
        control,
        signals: yield* Effect.tap(makeReplicaSignals, signals => signals.push(WorkAvailable.make({}))),
        executor: {
          execute: unit => execute(unit).pipe(Effect.provide(Compression.layer), Effect.provideContext(platform))
        },
        permits: computePermits(Effect.succeed(pools.compute))
      })
    )

    // The window every number covers: from the batch's start until the last Verification's outcome is recorded.
    yield* Deferred.await(verified)
    const windowSeconds = (yield* monotonicSeconds) - startedAt
    const end = yield* layerUsage

    yield* Fiber.interrupt(sampling)
    yield* takeSample
    yield* noteProcesses

    const wound = yield* Deferred.await(allDone).pipe(Effect.timeoutOption('2 minutes'))
    yield* Fiber.interrupt(supervised)

    const spent = {
      checks: end.checks - start.checks,
      runner: end.runner - start.runner,
      agents: end.agents - start.agents,
      machine: end.machine - start.machine
    }

    const problems = [
      ...sampleProblems({
        checks: flags.checks,
        verifications: verifications.map(verification => {
          const id = verification.id.slice(batch.length + 1)
          const outcome = outcomes.get(verification.id)

          if (outcome === undefined) return { id }

          return {
            id,
            outcome: {
              status: outcome.status,
              failureSummary: outcome.failureSummary,
              checks: (outcome.evidence?.head.checks ?? []).map(check => check.name)
            }
          }
        }),
        steps: [...lives.values()],
        windowSeconds
      }),
      ...(Option.isNone(wound)
        ? [
            `${verifications.length + steps.length - ended.size} Work Units had not wound down 2 minutes after the last Verification`
          ]
        : [])
    ]

    const verificationLines = verifications.flatMap(verification => {
      const outcome = outcomes.get(verification.id)
      const checks = outcome?.status === 'completed' ? (outcome.evidence?.head.checks ?? []) : []

      return [
        `  ${verification.id.slice(batch.length + 1)}: ${outcome?.status ?? 'no outcome'}${checks.length === 0 ? '' : `: ${checks.map(check => `${check.name} ${check.status} in ${Math.round(check.durationMs / 1000)} s`).join(', ')}`}`,
        ...checks.flatMap(check =>
          check.status === 'failed'
            ? [`    ${check.name} failed:`, ...failureLines(check).map(line => `      ${line}`)]
            : []
        )
      ]
    })

    const live = [...lives.values()].filter(life => liveThroughout(life, windowSeconds))

    const lastReady = Math.max(0, ...live.map(life => life.readyAt ?? 0))

    const passed = (name: string) =>
      verifications.filter(verification =>
        outcomes
          .get(verification.id)
          ?.evidence?.head.checks.some(check => check.name === name && check.status === 'passed')
      ).length

    yield* Console.log(
      [
        '',
        `Wall-clock: ${windowSeconds.toFixed(1)} s from the batch's start until the last Verification finished; the load and CPU below cover the same window`,
        '',
        `Load averages, at the start, every ${flags.sampleEverySeconds} s, and at the end:`,
        ...loadLines(samples),
        '',
        `CPU seconds by layer over ${windowSeconds.toFixed(1)} s:`,
        ...layerLines(spent, windowSeconds),
        '',
        `The biggest CPU consumers, as seen every ${flags.sampleEverySeconds} s (processes that ended between two looks are missed):`,
        ...consumersByCommand([...seen.values()], 12).map(
          consumer =>
            `  ${consumer.seconds.toFixed(1).padStart(8)} cpu_s  ${String(consumer.processes).padStart(4)} processes  ${consumer.command}`
        ),
        '',
        `Verifications: ${flags.checks.map(name => `${name} passed in ${passed(name)} of ${verifications.length}`).join(', ')}`,
        ...verificationLines,
        `StepAttempts: ${live.length} of ${flags.steps} live from ${lastReady.toFixed(0)} s until the last Verification finished, ${transcriptEntries} transcript entries relayed, ${checkpointsSaved} checkpoints saved`,
        ...(problems.length === 0
          ? []
          : [
              '',
              'Not a valid sample: the batch did not run the workload it asked for.',
              ...problems.map(problem => `  ${problem}`)
            ])
      ].join('\n')
    )

    const peak = (key: 'one' | 'five' | 'fifteen') => Math.max(...samples.map(sample => sample.load[key]))

    const metrics = {
      valid: problems.length === 0 ? 1 : 0,
      wall_s: windowSeconds,
      before_s: beforeSeconds,
      load_before_1: settled.load.one,
      busy_cores_before: beforeBusy,
      cpus: effective.length,
      io_slots: pools.io,
      compute_slots: pools.compute,
      thread_budget: threadBudget,
      verifications_peak: verificationsPeak,
      load_samples: samples.length,
      peak_load_1: peak('one'),
      peak_load_5: peak('five'),
      peak_load_15: peak('fifteen'),
      checks_cpu_s: spent.checks,
      runner_cpu_s: spent.runner,
      harness_cpu_s: spent.agents,
      machine_cpu_s: spent.machine,
      verifications_completed: verifications.filter(
        verification => outcomes.get(verification.id)?.status === 'completed'
      ).length,
      steps_live: live.length
    }

    yield* Console.log(yield* encodeMetrics(metrics))

    if (problems.length > 0)
      return yield* new ScriptError({ message: `Not a valid sample: ${problems.length} problems, listed above` })
  }).pipe(Effect.scoped)

runScript(
  Effect.flatMap(Config.option(Config.String(inScope)), scope =>
    Option.isNone(scope) ? inSystemdScope : measure(scope.value)
  )
)
