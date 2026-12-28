// What the benchmarks of a Runner share: a scope of their own, what the kernel says of the machine, and a Runner's work.
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  cgroupUsageSeconds,
  cpuIds,
  loadAverage,
  machineBusySeconds,
  processKey,
  processSeconds
} from './benchmark-runner-measure'
import { ScriptError } from './script'

export const cgroupRoot = '/sys/fs/cgroup'

/** Leaves the Kitman Step this may run in, and a database a check could take for its own. */
const runnerEnvironment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('KITMAN_') && name !== 'POSTGRES_URL')
  )

export const readKernel = <A>(path: string, parse: (text: string) => A | undefined) =>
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

export const usageOf = (cgroup: string) => readKernel(`${cgroupRoot}${cgroup}/cpu.stat`, cgroupUsageSeconds)

export const machineNow = readKernel('/proc/stat', machineBusySeconds)

export const loadNow = readKernel('/proc/loadavg', loadAverage)

export const onlineCpus = readKernel('/sys/devices/system/cpu/online', cpuIds)

export const cgroupOf = (pid: number | 'self') =>
  readKernel(`/proc/${pid}/cgroup`, text => /^0::(\/\S*)$/m.exec(text)?.[1])

export const monotonicSeconds = Effect.sync(() => performance.now() / 1000)

/**
 * Starts `script` again in a systemd scope of its own, whose cgroup it may split, with `marker` set. Stopping this
 * process stops it too, and gives it two minutes to clean up. Gives the code the script exited with.
 */
export const runInScope = ({
  unit,
  script,
  marker: [name, value],
  properties = [],
  prefix = []
}: {
  readonly unit: string
  readonly script: string
  /** The variable that tells the script it is in its scope. */
  readonly marker: readonly [string, string]
  readonly properties?: readonly string[]
  /** Runs before the script's own command. */
  readonly prefix?: readonly string[]
}) =>
  Effect.gen(function* () {
    const command = [
      'systemd-run',
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      `--unit=${unit}`,
      '--property=Delegate=yes',
      ...properties.map(property => `--property=${property}`),
      '--',
      ...prefix,
      process.execPath,
      // The checkout's .env would put back the KITMAN_ variables the environment below leaves out.
      '--no-env-file',
      script,
      ...process.argv.slice(2)
    ]

    return yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        Bun.spawn(command, {
          stdio: ['inherit', 'inherit', 'inherit'],
          env: { ...runnerEnvironment(), [name]: value }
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
  })

/** Fails where `runInScope` cannot start a scope. */
export const requireScopes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  if (Bun.which('systemd-run') === null || !(yield* fs.exists(`${cgroupRoot}/cgroup.controllers`)))
    return yield* new ScriptError({ message: 'The benchmark runs on Linux with systemd and cgroup v2 only' })
})

/** Every process's `comm` and CPU seconds, by pid and start time; one that ends while it reads is left out. */
export const processesNow = Effect.gen(function* () {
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
export const spawnerIn = (base: ChildProcessSpawner.ChildProcessSpawner['Service'], cgroup: string) =>
  ChildProcessSpawner.make(command =>
    base.spawn(ChildProcess.prefix('/bin/sh', ['-c', `echo 0 > '${cgroup}/cgroup.procs' && exec "$@"`, 'sh'])(command))
  )

export const lease = (index: number, now: number) => ({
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

export const repoBinding = (origin: string) => ({
  id: 'benchmark-repository',
  provider: 'gitlab' as const,
  host: 'gitlab.invalid',
  owner: 'kitman',
  name: 'platform',
  repositoryUrl: origin,
  defaultTargetBranch: 'master'
})
