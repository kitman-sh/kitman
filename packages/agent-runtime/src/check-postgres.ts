import * as Data from 'effect/Data'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import type * as Scope from 'effect/Scope'
import type { ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'
import { loopbackSocketForwarder, srtLoopbackTunnel } from './loopback-tunnel'
import { processIdentity, processState } from './process-identity'
import { cpuSharesArgs } from './resource-budget'
import { type CgroupParent, cgroupParentArgs } from './runner-slice'

/** CI's service: pgvector on PostgreSQL 16, pinned by digest. */
export const CheckPostgresImage =
  'pgvector/pgvector:0.8.7-pg16@sha256:7b822b0aac60967beb1ea5e576b8602c94c300a157d187f385ae3e0da199b90a'

/** Postgres's own port, in its container and where a check's tunnel listens inside srt's network namespace. */
export const checkPostgresSandboxPort = 5432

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

/**
 * Removes the check Postgres containers whose process is gone, whoever started them, as a killed `kitman verify run`
 * leaves its own; without docker, none.
 */
export const removeAbandonedCheckPostgres = checkPostgresProcesses.pipe(
  Effect.flatMap(containers => removeContainers(containers.flatMap(({ id, state }) => (state === 'gone' ? [id] : [])))),
  Effect.ignore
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

/**
 * A disposable Postgres in `container`, published on the Runner's `127.0.0.1:<hostPort>`, removed with its scope.
 * `user` is the role the checks get: not a superuser, but it may create databases.
 */
export type CheckPostgres = {
  readonly container: string
  readonly hostPort: number
  readonly user: string
  readonly password: string
}

export class CheckPostgresUnavailable extends Data.TaggedError('CheckPostgresUnavailable')<{
  readonly reason: string
}> {
  override get message() {
    return `The checks need a Postgres, which this Runner could not start: ${this.reason}`
  }
}

/** Starts the Postgres one checkout's checks share; tests substitute one. */
export type StartCheckPostgres = (
  id: string
) => Effect.Effect<CheckPostgres, CheckPostgresUnavailable, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner>

/** `postgres://` for `host:port`, with the database CI uses. */
export const checkPostgresUrl = (postgres: CheckPostgres, host: string, port: number) =>
  `postgres://${postgres.user}:${postgres.password}@${host}:${port}/kitman`

/** `postgres://` for the server whose socket is in `dir`, as libpq and node-postgres read `host`. */
export const checkPostgresSocketUrl = (postgres: CheckPostgres, dir: string) =>
  `postgres://${postgres.user}:${postgres.password}@localhost/kitman?host=${encodeURIComponent(dir)}`

const randomHex = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')

/** `docker port`'s answer for the container's 5432, such as `127.0.0.1:49153`. */
export const publishedPort = (output: string) => {
  const port = Number(output.trim().split('\n')[0]?.split(':').at(-1))

  return Number.isInteger(port) && port > 0 ? port : undefined
}

/**
 * The docker CLI's Postgres, published on 127.0.0.1 only, as CI configures its service, run in `cgroupParent`. Each
 * start also removes what killed processes left.
 */
export const dockerCheckPostgres =
  (runnerId: string, replicaId: string, options: { readonly cgroupParent?: CgroupParent } = {}): StartCheckPostgres =>
  id =>
    Effect.gen(function* () {
      const cgroupParent = options.cgroupParent === undefined ? undefined : yield* options.cgroupParent
      const owner = yield* processIdentity(process.pid)
      const superuser = 'postgres'
      const superuserPassword = randomHex()
      const user = 'kitman'
      const password = randomHex()
      const container = `kitman-check-pg-${id.replaceAll(/[^a-zA-Z0-9_.-]/g, '-')}-${randomHex().slice(0, 8)}`

      const docker = (args: readonly string[], timeout: '30 minutes' | '1 minute' | '10 seconds' = '10 seconds') =>
        runCommand('docker', args, { timeout }).pipe(
          Effect.mapError(error => new CheckPostgresUnavailable({ reason: error.message }))
        )

      yield* Effect.acquireRelease(
        docker(
          [
            'run',
            '--detach',
            '--rm',
            ...cgroupParentArgs(cgroupParent),
            ...cpuSharesArgs('compute'),
            '--name',
            container,
            '--label',
            `${CheckPostgresLabel}=${runnerId}`,
            '--label',
            `${CheckPostgresReplicaLabel}=${replicaId}`,
            ...(owner === undefined ? [] : ['--label', `${CheckPostgresProcessLabel}=${owner}`]),
            '--publish',
            `127.0.0.1::${checkPostgresSandboxPort}`,
            '--env',
            `POSTGRES_USER=${superuser}`,
            '--env',
            `POSTGRES_PASSWORD=${superuserPassword}`,
            '--env',
            'POSTGRES_DB=kitman',
            '--env',
            'POSTGRES_INITDB_ARGS=--locale=C --encoding=UTF8',
            CheckPostgresImage,
            'postgres',
            '-c',
            'max_connections=400',
            '-c',
            'fsync=off',
            '-c',
            'full_page_writes=off'
          ],
          // The first start pulls the image.
          '30 minutes'
        ),
        // A busy daemon can take past 10 seconds to remove it, and the scope's close must not leave it running.
        () =>
          Effect.ignore(
            docker(['rm', '--force', '--volumes', container], '1 minute').pipe(
              Effect.retry({ schedule: Schedule.spaced('1 second'), times: 2 })
            )
          )
      )

      yield* removeAbandonedCheckPostgres

      const hostPort = publishedPort(yield* docker(['port', container, `${checkPostgresSandboxPort}/tcp`]))

      if (hostPort === undefined) return yield* new CheckPostgresUnavailable({ reason: 'docker published no port' })

      // Over TCP, which the image's initdb server does not listen on, so this answers once the real server is up.
      yield* docker(['exec', container, 'pg_isready', '--quiet', '--host', '127.0.0.1', '--username', superuser]).pipe(
        Effect.retry({ schedule: Schedule.spaced('250 millis'), times: 240 })
      )

      const asSuperuser = (database: string, command: string) =>
        docker([
          'exec',
          container,
          'psql',
          '--quiet',
          '--no-psqlrc',
          '--set',
          'ON_ERROR_STOP=1',
          '--username',
          superuser,
          '--dbname',
          database,
          '--command',
          command
        ])

      // A superuser could run programs or open connections from the container, past the check's network allowlist, so
      // the checks get only what CI's suite uses of one: scratch databases (made from template1, so
      // `vector`, which only a superuser can make, is there already) and `session_replication_role`.
      yield* asSuperuser(
        'kitman',
        `CREATE EXTENSION vector; CREATE ROLE ${user} LOGIN NOSUPERUSER CREATEDB NOCREATEROLE PASSWORD '${password}'; ALTER DATABASE kitman OWNER TO ${user}; GRANT SET ON PARAMETER session_replication_role TO ${user};`
      )
      yield* asSuperuser('template1', 'CREATE EXTENSION vector;')

      return { container, hostPort, user, password }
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
