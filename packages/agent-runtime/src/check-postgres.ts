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
import { processIdentity, processState } from './process-identity'
import { cpuSharesArgs } from './resource-budget'
import { type CgroupParent, cgroupParentArgs } from './runner-slice'

/** The name a check in docker reaches its Postgres by, on the check's own network. */
export const checkPostgresAlias = 'kitman-postgres'

const CheckPostgresLabel = 'kitman.check-postgres'

const CheckPostgresReplicaLabel = 'kitman.check-postgres-replica'

/** The process whose scope removes the container, as `processIdentity` names it. */
const CheckPostgresProcessLabel = 'kitman.check-postgres-process'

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

/** The names of this process's check Postgres containers whose check has ended and which docker has not yet removed. */
const unremovedCheckPostgres = new Set<string>()

const removeUnremovedCheckPostgres = Effect.gen(function* () {
  if (unremovedCheckPostgres.size === 0) return

  const listing = yield* runCommand(
    'docker',
    ['ps', '--all', '--filter', `label=${CheckPostgresLabel}`, '--format', '{{.Names}}'],
    { timeout: '10 seconds' }
  )

  const left = listing
    .split('\n')
    .map(name => name.trim())
    .filter(name => unremovedCheckPostgres.has(name))

  yield* removeContainers(left)

  for (const name of left) unremovedCheckPostgres.delete(name)
})

const removeCheckPostgresOfGoneProcesses = checkPostgresProcesses.pipe(
  Effect.flatMap(containers => removeContainers(containers.flatMap(({ id, state }) => (state === 'gone' ? [id] : []))))
)

/**
 * Removes the check Postgres containers whose process is gone, whoever started them, as a killed `kitman verify run`
 * leaves its own, and those of this process whose check has ended but docker did not remove; without docker, none.
 */
export const removeAbandonedCheckPostgres = Effect.ignore(removeUnremovedCheckPostgres).pipe(
  Effect.andThen(Effect.ignore(removeCheckPostgresOfGoneProcesses))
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
 * start also removes what ended checks and killed processes left unless `sweepAbandonedOnStart` is `false` (for
 * daemons that already sweep at startup and periodically).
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
        unremoved: unremovedCheckPostgres,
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
