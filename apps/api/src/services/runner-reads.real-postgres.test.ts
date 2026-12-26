import { createId } from '@kitman/core'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import { organizations, runs, taskTemplates, teamMembers, teams, users, workUnits } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { readableRun, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { Db, DbLive } from '../infra/db'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `rr-${wallClockMillis().toString(36)}-${createId().slice(0, 8)}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-private-team`

const runId = `${id}-run`

const owner = `${id}-owner`

const outsider = `${id}-outsider`

const agent = (runner: string, ownerUserId?: string): ActorContext => ({
  actorType: 'agent',
  actorId: `${runner}-agent`,
  agentId: `${runner}-agent`,
  runnerId: runner,
  ...(ownerUserId === undefined ? undefined : { ownerUserId })
})

const runtime = ManagedRuntime.make(
  DbLive.pipe(Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })))
)

const run = <A, E>(effect: Effect.Effect<A, E, Db>) => runtime.runPromise(effect)

/** What `reader` sees of the private Team, its Run and its template. */
const sees = (reader: TeamReaderValue) =>
  Effect.gen(function* () {
    const db = yield* Db

    const found = yield* Effect.all([
      db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.id, teamId), readableTeam(teams.id, reader))),
      db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.id, runId), readableRun(reader))),
      db
        .select({ id: taskTemplates.id })
        .from(taskTemplates)
        .where(and(eq(taskTemplates.workspaceId, workspaceId), readableTeam(taskTemplates.teamId, reader)))
    ])

    return found.map(rows => rows.length)
  })

contract('what a Runner reads of a private Team', () => {
  beforeAll(() =>
    run(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* db.insert(organizations).values({ id: workspaceId, name: id, slug: id, createdAt: now })
        yield* db.insert(users).values(
          [owner, outsider].map(user => ({
            id: user,
            name: user,
            email: `${user}@example.test`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now
          }))
        )
        yield* seedTeam(db, { teamId, workspaceId, key: 'PRV', name: 'Private' })
        yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamId))
        yield* db.insert(teamMembers).values({ id: `${id}-membership`, teamId, userId: owner, createdAt: now })
        yield* db.insert(taskTemplates).values({
          id: `${id}-template`,
          workspaceId,
          teamId,
          name: 'Template',
          body: '',
          acceptanceCriteriaJson: [],
          labelIdsJson: []
        })
        // SAFETY: only the columns these reads and the table's constraints need.
        yield* db.insert(runs).values({
          id: runId,
          workspaceId,
          teamId,
          loopId: 'build',
          resourceVersion: 1,
          status: 'running',
          claimable: false,
          stateJson: {},
          triggerJson: { event: 'manual.requested', eventId: `${id}-event`, occurredAt: now.toISOString() },
          createdAt: now,
          updatedAt: now
        } as typeof runs.$inferInsert)
        yield* db.insert(workUnits).values({
          id: `${id}-work`,
          workspaceId,
          teamId,
          runId,
          kind: 'orchestration',
          leaseOwnerId: `${id}-holding`
        })
      })
    )
  )

  afterAll(() => runtime.dispose())

  const seen = (actor: ActorContext) => Effect.promise(() => run(sees(teamReaderOf(actor))))

  it.live('reads as its owner when personal', () =>
    Effect.gen(function* () {
      expect(yield* seen(agent(`${id}-personal`, owner))).toEqual([1, 1, 1])
      expect(yield* seen(agent(`${id}-personal`, outsider))).toEqual([0, 0, 0])
    })
  )

  it.live('reads a private Team only while a shared Runner holds its work', () =>
    Effect.gen(function* () {
      expect(yield* seen(agent(`${id}-idle`))).toEqual([0, 0, 0])
      expect(yield* seen(agent(`${id}-holding`))).toEqual([1, 1, 1])

      yield* Effect.promise(() =>
        run(
          Effect.gen(function* () {
            const db = yield* Db

            yield* db
              .update(workUnits)
              .set({ status: 'completed' })
              .where(eq(workUnits.id, `${id}-work`))
          })
        )
      )

      expect(yield* seen(agent(`${id}-holding`))).toEqual([0, 0, 0])
    })
  )
})
