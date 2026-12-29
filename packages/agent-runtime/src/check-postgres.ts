import { newerKitmanVersion } from '@kitman/core'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type * as Scope from 'effect/Scope'
import type { ChildProcessSpawner } from 'effect/process'
import {
  type CheckPostgres,
  checkPostgresContainer,
  checkPostgresSandboxPort,
  CheckPostgresUnavailable
} from './check-postgres-container'
import { holdCommand, runCommand } from './command'
import { loopbackSocketForwarder, srtLoopbackTunnel } from './loopback-tunnel'
import { type MachineProcess, MachineProcesses } from './machine-processes'
import { processIdentity, processState } from './process-identity'
import { cpuSharesArgs } from './resource-budget'
import { type CgroupParent, cgroupParentArgs, dockerEndpoint } from './runner-slice'

/** The name a check in docker reaches its Postgres by, on the check's own network. */
export const checkPostgresAlias = 'kitman-postgres'

const CheckPostgresLabel = 'kitman.check-postgres'

const CheckPostgresReplicaLabel = 'kitman.check-postgres-replica'

/** The process whose scope removes the container, as `processIdentity` names it. */
const CheckPostgresProcessLabel = 'kitman.check-postgres-process'

/** Owns the check Postgres of a `kitman verify run`, in place of a Runner's id. */
export const verifyRunOwner = 'kitman-verify-run'

/** The check Postgres containers of `runnerId` whose Replica is not in `live`, from `docker ps`'s `<id> <replica>` lines. */
export const orphanedCheckPostgres = (listing: string, live: ReadonlySet<string>) =>
  listing
    .split('\n')
    .map(line => line.trim().split(/\s+/))
    .flatMap(([id, replica]) => (id === undefined || id === '' || live.has(replica ?? '') ? [] : [id]))

/** How long a Replica stays live without a heartbeat: as long as its leases do. */
const replicaFreshness = 120_000

/** How often a Replica removes the check databases of Replicas no longer live. */
export const checkPostgresSweepInterval = '2 minutes'

/** The Replicas whose check databases may be in use: `self`, and those not stopped that beat within their leases. */
export const liveReplicaIds = (
  replicas: readonly { readonly id: string; readonly status: string; readonly lastHeartbeatAt?: string }[],
  self: string,
  now: number
) =>
  new Set([
    self,
    ...replicas.flatMap(replica =>
      replica.status !== 'stopped' &&
      replica.lastHeartbeatAt !== undefined &&
      now - Date.parse(replica.lastHeartbeatAt) < replicaFreshness
        ? [replica.id]
        : []
    )
  ])

const removeContainers = (ids: readonly string[]) =>
  ids.length === 0
    ? Effect.void
    : runCommand('docker', ['rm', '--force', '--volumes', ...ids], { timeout: '30 seconds' })

/** The check Postgres containers that name their process, each with that process's state. */
const checkPostgresProcesses = Effect.gen(function* () {
  const listing = yield* runCommand(
    'docker',
    [
      'ps',
      '--all',
      '--filter',
      `label=${CheckPostgresProcessLabel}`,
      '--format',
      `{{.ID}} {{.Label "${CheckPostgresProcessLabel}"}}`
    ],
    { timeout: '10 seconds' }
  )

  return yield* Effect.forEach(
    listing.split('\n').flatMap(line => {
      const [id, identity] = line.trim().split(/\s+/)

      return id === undefined || identity === undefined ? [] : [{ id, identity }]
    }),
    ({ id, identity }) => Effect.map(processState(identity), state => ({ id, state }))
  )
})

const removeCheckPostgresOfGoneProcesses = checkPostgresProcesses.pipe(
  Effect.flatMap(containers => removeContainers(containers.flatMap(({ id, state }) => (state === 'gone' ? [id] : []))))
)

/** The check Postgres containers of a `kitman verify run` of Kitman before 0.145.2, which names no process on them. */
const unnamedVerifyRunCheckPostgres = Effect.map(
  runCommand(
    'docker',
    [
      'ps',
      '--all',
      '--filter',
      `label=${CheckPostgresLabel}=${verifyRunOwner}`,
      '--format',
      `{{.ID}} {{.Label "${CheckPostgresProcessLabel}"}}`
    ],
    { timeout: '10 seconds' }
  ),
  listing =>
    listing.split('\n').flatMap(line => {
      const [id = '', owner] = line.trim().split(/\s+/)

      return id === '' || owner !== undefined ? [] : [id]
    })
)

/** Each running container's full id, and its process as the daemon's machine numbers it. */
const containerPids = (ids: readonly string[]) =>
  Effect.map(
    runCommand('docker', ['inspect', '--format', '{{.Id}} {{.State.Pid}}', ...ids], { timeout: '10 seconds' }),
    listing =>
      listing.split('\n').flatMap(line => {
        const [id = '', pid] = line.trim().split(/\s+/)

        return id === '' || !(Number(pid) > 0) ? [] : [{ id, pid: Number(pid) }]
      })
  )

/** Where `argv` names the command `kitman <group> <action>`, however `kitman` was started; -1 for another. */
const commandIndex = ({ argv }: MachineProcess, group: string, action: string) => {
  const index = argv.indexOf(group)

  return argv.includes(action, index + 1) ? index : -1
}

/** The version of a `kitman` of the managed install, from its program's file. */
const managedVersion = ({ executable }: MachineProcess) =>
  /\/kitman\/versions\/v?(\d+\.\d+\.\d+)\/kitman(?: \(deleted\))?$/.exec(executable ?? '')?.[1]

/** Whether the process is known to be of a Kitman that names its process on the check Postgres it starts. */
const namesItself = (candidate: MachineProcess) => {
  const version = managedVersion(candidate)

  return candidate.pid === process.pid || (version !== undefined && !newerKitmanVersion('0.145.2', version))
}

/** Whether `typed`, an argument as a person gave it, can be the absolute path `resolved`. */
const resolvesTo = (typed: string, resolved: string | undefined) =>
  typed === resolved || resolved?.endsWith(`/${typed.replace(/^(?:\.{1,2}\/)+/, '')}`) === true

/**
 * Whether `parent` is the Runner supervisor that started `child`, not a wrapper such as `timeout`: it is a `kitman`
 * itself, or runs from the same checkout, where it starts `child` by absolute paths.
 */
const supervises = (parent: MachineProcess, child: MachineProcess) => {
  if (child.parent !== parent.pid) return false
  const program = parent.argv.slice(0, commandIndex(parent, 'runner', 'start'))

  return program.length === 1 || program.every((argument, index) => resolvesTo(argument, child.argv[index]))
}

/**
 * The processes that may have started a check Postgres without naming themselves on it: a `kitman verify run`, or a
 * Runner, whose queue runs checks. Supervised Runners came after 0.145.2, so neither they nor their supervisors do.
 */
const unnamedOwners = (processes: readonly MachineProcess[]) => {
  const runners = processes.filter(candidate => commandIndex(candidate, 'runner', 'start') !== -1)

  const unsupervised = runners.filter(
    runner => !runners.some(other => supervises(runner, other) || supervises(other, runner))
  )

  return [...processes.filter(candidate => commandIndex(candidate, 'verify', 'run') !== -1), ...unsupervised].filter(
    candidate => !namesItself(candidate)
  )
}

const removeUnnamedVerifyRunCheckPostgres = Effect.gen(function* () {
  const ids = yield* unnamedVerifyRunCheckPostgres

  if (ids.length === 0) return

  // Others can reach a daemon that listens elsewhere from machines whose processes this one does not see.
  if ((yield* dockerEndpoint)?.kind !== 'unix') return
  const containers = yield* containerPids(ids)

  // Read after the containers, so the owner of each one listed is already there.
  const processes = yield* yield* MachineProcesses

  if (processes === undefined) return
  const owners = unnamedOwners(processes)

  yield* removeContainers(
    containers.flatMap(({ id, pid }) => {
      // A Unix socket can lead to a VM or another machine, where the pid is not this container's process.
      const container = processes.find(candidate => candidate.pid === pid && candidate.cgroup.includes(id))

      return container === undefined || owners.some(({ startedAt }) => startedAt <= container.startedAt) ? [] : [id]
    })
  )
})

/**
 * Removes the check Postgres containers whose process is gone, whoever started them, as a killed `kitman verify run`
 * leaves its own, and those an earlier Kitman's left once nothing that could have started them runs; without docker,
 * none.
 */
export const removeAbandonedCheckPostgres = Effect.andThen(
  Effect.ignore(removeCheckPostgresOfGoneProcesses),
  Effect.ignore(removeUnnamedVerifyRunCheckPostgres)
)

export const removeAbandonedCheckPostgresEvery = (interval: Duration.Input) =>
  removeAbandonedCheckPostgres.pipe(Effect.andThen(Effect.sleep(interval)), Effect.forever)

/**
 * Removes the check Postgres containers this Runner's stopped Replicas left behind, except one whose process still runs
 * here; without docker, none.
 */
export const removeCheckPostgres = (runnerId: string, liveReplicas: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const ids = orphanedCheckPostgres(
      yield* runCommand(
        'docker',
        [
          'ps',
          '--all',
          '--filter',
          `label=${CheckPostgresLabel}=${runnerId}`,
          '--format',
          `{{.ID}} {{.Label "${CheckPostgresReplicaLabel}"}}`
        ],
        { timeout: '10 seconds' }
      ),
      liveReplicas
    )

    if (ids.length === 0) return

    const running = new Set(
      (yield* checkPostgresProcesses).flatMap(({ id, state }) => (state === 'running' ? [id] : []))
    )

    yield* removeContainers(ids.filter(id => !running.has(id)))
  }).pipe(Effect.ignore)

/** Starts the Postgres one checkout's checks share; tests substitute one. */
export type StartCheckPostgres = (
  id: string
) => Effect.Effect<CheckPostgres, CheckPostgresUnavailable, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner>

/** `postgres://` for the server whose socket is in `dir`, as libpq and node-postgres read `host`. */
export const checkPostgresSocketUrl = (postgres: CheckPostgres, dir: string) =>
  `postgres://${postgres.user}:${postgres.password}@localhost/kitman?host=${encodeURIComponent(dir)}`

/**
 * The docker CLI's Postgres, published on 127.0.0.1 only, as CI configures its service, run in `cgroupParent`. It ends
 * with this process, however this process ends. Each start also removes what killed processes left unless
 * `sweepAbandonedOnStart` is `false` (for daemons that already sweep at startup and periodically).
 */
export const dockerCheckPostgres =
  (
    runnerId: string,
    replicaId: string,
    options: { readonly cgroupParent?: CgroupParent; readonly sweepAbandonedOnStart?: boolean } = {}
  ): StartCheckPostgres =>
  id =>
    Effect.gen(function* () {
      const cgroupParent = options.cgroupParent === undefined ? undefined : yield* options.cgroupParent
      const owner = yield* processIdentity(process.pid)

      const unavailable = (error: Error) => new CheckPostgresUnavailable({ reason: error.message })

      if (options.sweepAbandonedOnStart !== false) yield* removeAbandonedCheckPostgres

      return yield* checkPostgresContainer({
        docker: (args, timeout) => runCommand('docker', args, { timeout }).pipe(Effect.mapError(unavailable)),
        hold: (args, timeout) => holdCommand('docker', args, { timeout }).pipe(Effect.mapError(unavailable)),
        id,
        runArguments: [
          ...cgroupParentArgs(cgroupParent),
          ...cpuSharesArgs('compute'),
          '--label',
          `${CheckPostgresLabel}=${runnerId}`,
          '--label',
          `${CheckPostgresReplicaLabel}=${replicaId}`,
          ...(owner === undefined ? [] : ['--label', `${CheckPostgresProcessLabel}=${owner}`])
        ]
      })
    })

/** Postgres's SSLRequest: a server answers it with one byte, `N` or `S`, before any credential is sent. */
const sslRequestOctal = String.raw`\000\000\000\010\004\322\026\057`

/** {@link srtLoopbackTunnel} to the check's Postgres, which answers an SSLRequest with one byte, `N` or `S`. */
export const srtPostgresTunnel = (hostPort: number, listenPort: number = checkPostgresSandboxPort) =>
  srtLoopbackTunnel({
    service: 'Postgres',
    hostPort,
    listenPort,
    probe: `printf '${sslRequestOctal}'`,
    read: 'head -c 1',
    answers: 'N|S'
  })

/** Serves `<dir>/.s.PGSQL.5432`, where a Postgres client given `host=<dir>` looks. */
export const postgresSocketForwarder = (hostPort: number) =>
  loopbackSocketForwarder(hostPort, `.s.PGSQL.${checkPostgresSandboxPort}`).pipe(
    Effect.mapError(error => new CheckPostgresUnavailable({ reason: error.reason }))
  )
