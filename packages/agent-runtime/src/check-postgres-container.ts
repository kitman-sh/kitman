import * as Data from 'effect/Data'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import type * as Scope from 'effect/Scope'

/** CI's service: pgvector on PostgreSQL 16, pinned by digest. */
export const CheckPostgresImage =
  'pgvector/pgvector:0.8.7-pg16@sha256:7b822b0aac60967beb1ea5e576b8602c94c300a157d187f385ae3e0da199b90a'

/** Postgres's own port, in its container and where a check's tunnel listens inside srt's network namespace. */
export const checkPostgresSandboxPort = 5432

/**
 * A disposable Postgres in `container`, published on `127.0.0.1:<hostPort>` where its Docker runs, removed with its scope.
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

/** `postgres://` for `host:port`, with the database CI uses. */
export const checkPostgresUrl = (postgres: CheckPostgres, host: string, port: number) =>
  `postgres://${postgres.user}:${postgres.password}@${host}:${port}/kitman`

const randomHex = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')

/** `docker port`'s answer for the container's 5432, such as `127.0.0.1:49153`. */
export const publishedPort = (output: string) => {
  const port = Number(output.trim().split('\n')[0]?.split(':').at(-1))

  return Number.isInteger(port) && port > 0 ? port : undefined
}

const superuser = 'postgres'

/**
 * What `docker` runs to ask whether the Postgres in `container` answers: over TCP, which the image's initdb server does
 * not listen on, so it does once the real server is up.
 */
export const checkPostgresReady = (container: string): readonly [string, ...string[]] => [
  'exec',
  container,
  'pg_isready',
  '--quiet',
  '--host',
  '127.0.0.1',
  '--username',
  superuser
]

/**
 * Runs the image's entrypoint until stdin closes, then ends the container. It says so on stdout once it runs, and keeps
 * stdout open, as the docker CLI lets go of stdin when stdout ends.
 */
const whileStdinIsOpen = `exec 3<&0
{
  cat <&3 >/dev/null
  # bash, as process 1 until Postgres is up, ignores the signal.
  while kill -QUIT 1; do sleep 1; done
} &
echo started
exec docker-entrypoint.sh "$@" </dev/null 3<&- >&2`

/**
 * The Postgres of one checkout `id`, as CI configures its service, in the Docker that `docker` runs its CLI for:
 * published on that Docker's 127.0.0.1 only, and removed with its scope. `runArguments` add to its `docker run`.
 *
 * `hold` runs the CLI with its stdin open until the scope closes, and succeeds at its first output. The container then
 * ends by itself when this process does, however it does. Without `hold`, a killed process leaves the container.
 */
export const checkPostgresContainer = <E extends { readonly _tag: string }, R>({
  docker,
  hold,
  id,
  runArguments = []
}: {
  readonly docker: (
    args: readonly string[],
    timeout: Duration.Input
  ) => Effect.Effect<string, CheckPostgresUnavailable | E, R>
  readonly hold?: (
    args: readonly string[],
    timeout: Duration.Input
  ) => Effect.Effect<void, CheckPostgresUnavailable | E, R | Scope.Scope>
  readonly id: string
  readonly runArguments?: readonly string[]
}) =>
  Effect.gen(function* () {
    const superuserPassword = randomHex()
    const user = 'kitman'
    const password = randomHex()
    const container = `kitman-check-pg-${id.replaceAll(/[^a-zA-Z0-9_.-]/g, '-')}-${randomHex().slice(0, 8)}`
    const whileUnavailable = Predicate.isTagged('CheckPostgresUnavailable')

    const runOptions = [
      '--rm',
      ...runArguments,
      '--name',
      container,
      '--publish',
      `127.0.0.1::${checkPostgresSandboxPort}`,
      '--tmpfs',
      '/var/lib/postgresql/data:rw,noexec,nosuid,size=2g',
      '--env',
      `POSTGRES_USER=${superuser}`,
      '--env',
      `POSTGRES_PASSWORD=${superuserPassword}`,
      '--env',
      'POSTGRES_DB=kitman',
      '--env',
      'POSTGRES_INITDB_ARGS=--locale=C --encoding=UTF8'
    ]

    const server = ['postgres', '-c', 'max_connections=400', '-c', 'fsync=off', '-c', 'full_page_writes=off']

    // The first start pulls the image.
    const startTimeout = '30 minutes'

    // Before the start, as a `docker run` that fails or is stopped can still have made its container. A busy daemon can
    // take past 10 seconds to remove it, and the scope's close must not leave it running.
    yield* Effect.addFinalizer(() =>
      Effect.ignore(
        docker(['rm', '--force', '--volumes', container], '1 minute').pipe(
          Effect.retry({ schedule: Schedule.spaced('1 second'), times: 2, while: whileUnavailable })
        )
      )
    )

    yield* hold === undefined
      ? Effect.uninterruptible(docker(['run', '--detach', ...runOptions, CheckPostgresImage, ...server], startTimeout))
      : hold(
          [
            'run',
            '--interactive',
            '--attach',
            'stdin',
            '--attach',
            'stdout',
            ...runOptions,
            '--entrypoint',
            'sh',
            CheckPostgresImage,
            '-c',
            whileStdinIsOpen,
            'sh',
            ...server
          ],
          startTimeout
        )

    const hostPort = publishedPort(yield* docker(['port', container, `${checkPostgresSandboxPort}/tcp`], '10 seconds'))

    if (hostPort === undefined) return yield* new CheckPostgresUnavailable({ reason: 'docker published no port' })

    yield* docker(checkPostgresReady(container), '10 seconds').pipe(
      Effect.retry({
        schedule: Schedule.min([Schedule.exponential('50 millis', 2), Schedule.spaced('250 millis')]),
        times: 243,
        while: whileUnavailable
      })
    )

    // A superuser could run programs or open connections from the container, past the check's network allowlist, so
    // the checks get only what CI's suite uses of one: scratch databases (made from template1, so
    // `vector`, which only a superuser can make, is there already) and `session_replication_role`.
    yield* docker(
      [
        'exec',
        container,
        'sh',
        '-ec',
        'psql --quiet --no-psqlrc --set ON_ERROR_STOP=1 --username "$1" --dbname kitman --command "$2" && psql --quiet --no-psqlrc --set ON_ERROR_STOP=1 --username "$1" --dbname template1 --command "$3"',
        'sh',
        superuser,
        `CREATE EXTENSION vector; CREATE ROLE ${user} LOGIN NOSUPERUSER CREATEDB NOCREATEROLE PASSWORD '${password}'; ALTER DATABASE kitman OWNER TO ${user}; GRANT SET ON PARAMETER session_replication_role TO ${user};`,
        'CREATE EXTENSION vector;'
      ],
      '10 seconds'
    )

    return { container, hostPort, user, password } satisfies CheckPostgres
  })
