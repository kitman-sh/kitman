import { PgClient } from '@effect/sql-pg'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'

export const admissionsUsage = 'Usage: bun run ops:admissions hold "<reason>" | release | status'

export class AdmissionsUsage extends Data.TaggedError('AdmissionsUsage')<{ readonly message: string }> {}

/** The application's admission gate lock: every admission holds it shared until commit. */
const admissionGateLock = 'kitman:admission-gate'

type State = {
  readonly reason: string | null
  readonly held_by: string | null
  readonly held_at: string | null
  readonly undispatched: number
}

const stateOf = (client: PgClient.PgClient) =>
  Effect.map(
    client.unsafe<State>(
      `SELECT hold.reason, hold.held_by, hold.held_at::text AS held_at,
         (SELECT count(*)::int FROM event_dispatches WHERE queued_at IS NOT NULL AND dispatched_at IS NULL) AS undispatched
       FROM (SELECT 1) AS one LEFT JOIN admission_holds AS hold ON true`
    ),
    ([state]) => state ?? { reason: null, held_by: null, held_at: null, undispatched: 0 }
  )

const drainingNote = 'Runs already admitted keep running to settlement, and may still start their Child Runs.'

const describe = (state: State) =>
  state.reason === null ? 'open' : `held: ${state.reason} (by ${state.held_by} since ${state.held_at})`

const undispatched = (state: State) => `undispatched Events: ${state.undispatched}`

/** Waits for every transaction admitting a Run or recording an Event to commit, and makes later ones wait for this one. */
const exclusively = <A, E, R>(client: PgClient.PgClient, effect: Effect.Effect<A, E, R>) =>
  client.withTransaction(
    Effect.andThen(client.unsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [admissionGateLock]), effect)
  )

const hold = (client: PgClient.PgClient, reason: string, operator: string) =>
  exclusively(
    client,
    Effect.gen(function* () {
      const inserted = yield* client.unsafe(
        'INSERT INTO admission_holds (reason, held_by) VALUES ($1, $2) ON CONFLICT (scope) DO NOTHING RETURNING reason',
        [reason, operator]
      )

      const state = yield* stateOf(client)

      return inserted.length === 0
        ? ['Admissions were already held.', describe(state)]
        : [describe(state), drainingNote]
    })
  )

const release = (client: PgClient.PgClient) =>
  exclusively(
    client,
    Effect.gen(function* () {
      const released = yield* client.unsafe('DELETE FROM admission_holds RETURNING reason')
      const state = yield* stateOf(client)

      return [
        released.length === 0 ? 'Admissions were not held.' : 'open: admissions released',
        `${undispatched(state)}, which the worker dispatches in recording order before admitting new Runs`
      ]
    })
  )

const status = (client: PgClient.PgClient) =>
  Effect.map(stateOf(client), state => [describe(state), undispatched(state)])

/** A release leaves the held Events to the worker. */
export const admissionsCommand = (args: readonly string[], operator: string) =>
  Effect.gen(function* () {
    const client = yield* PgClient.PgClient
    const [command, ...rest] = args
    const reason = rest.length === 1 ? rest[0]?.trim() : undefined

    if (command === 'hold' && reason !== undefined && reason !== '') return yield* hold(client, reason, operator)

    if (command === 'release' && rest.length === 0) return yield* release(client)

    if (command === 'status' && rest.length === 0) return yield* status(client)

    return yield* new AdmissionsUsage({ message: admissionsUsage })
  })
