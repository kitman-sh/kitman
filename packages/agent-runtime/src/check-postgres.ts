import * as Clock from 'effect/Clock'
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
import { runCommand } from './command'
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

/** `docker ps`'s `.CreatedAt`, such as `2026-12-21 18:06:39 +0100 CET`, in milliseconds; NaN for anything else. */
const createdAtMillis = (createdAt: string) => {
  const [date, time, zone = ''] = createdAt.split(' ')

  return Date.parse(`${date}T${time}${zone.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')}`)
}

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
      `{{.ID}}\t{{.CreatedAt}}\t{{.Label "${CheckPostgresProcessLabel}"}}`
    ],
    { timeout: '10 seconds' }
  ),
  listing =>
    listing.split('\n').flatMap(line => {
      const [id = '', createdAt = '', owner = ''] = line.split('\t').map(field => field.trim())

      return id === '' || owner !== '' ? [] : [{ id, createdAt: createdAtMillis(createdAt) }]
    })
)

/** A command line that may start a `kitman verify run`'s Postgres: that command, or a Runner, whose queue runs it. */
const startsVerifyRuns = /(?:^|\s)(?:verify(?:\s+-\S+(?:\s+[^-\s]\S*)?)*?\s+run|runner\s+start)(?:\s|$)/

/** How far a correction of the machine's clock may put a container's creation before its process's start. */
const clockCorrection = 5 * 60_000

const mayOwn = (containerAge: number) => (candidate: MachineProcess) =>
  candidate.pid !== process.pid &&
  startsVerifyRuns.test(candidate.command) &&
  candidate.ageMillis + clockCorrection >= containerAge

const removeUnnamedVerifyRunCheckPostgres = Effect.gen(function* () {
  const containers = yield* unnamedVerifyRunCheckPostgres

  if (containers.length === 0) return

  // On another machine's daemon, the run may go on there.
  if ((yield* dockerEndpoint)?.kind !== 'unix') return

  // Then this process's own containers could be among them.
  if ((yield* processIdentity(process.pid)) === undefined) return

  // Read after the containers, so the process of each one listed is already there.
  const processes = yield* yield* MachineProcesses

  if (processes === undefined) return
  const now = yield* Clock.currentTimeMillis

  yield* removeContainers(
    containers.flatMap(({ id, createdAt }) =>
      Number.isNaN(createdAt) || processes.some(mayOwn(now - createdAt)) ? [] : [id]
    )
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
 * The docker CLI's Postgres, published on 127.0.0.1 only, as CI configures its service, run in `cgroupParent`. Each
 * start also removes what killed processes left unless `sweepAbandonedOnStart` is `false` (for daemons that already
 * sweep at startup and periodically).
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

      const docker = (args: readonly string[], timeout: Duration.Input) =>
        runCommand('docker', args, { timeout }).pipe(
          Effect.mapError(error => new CheckPostgresUnavailable({ reason: error.message }))
        )

      if (options.sweepAbandonedOnStart !== false) yield* removeAbandonedCheckPostgres

      return yield* checkPostgresContainer({
        docker,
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
