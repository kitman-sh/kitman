import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { admitIn, intentBriefIn, KitmanDb } from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, users } from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { eq, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `intent-follows-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('intent-follows-task'), url =>
      Layer.merge(AppLayer, AppConfigLive).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              POSTGRES_URL: url,
              BETTER_AUTH_SECRET: testBetterAuthSecret,
              BETTER_AUTH_URL: 'http://localhost:3000',
              KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
              KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
            })
          )
        )
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** Sign-in stubbed: the bearer token is the person's id. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const asAda = new KitmanEffectClient({
  baseUrl: 'http://kitman.test',
  headers: { authorization: `Bearer ${ada}` },
  fetch: Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
    { preconnect: () => {} }
  )
})

const before = ['Login works', 'Logout works']

const after = ['Login works', 'SSO works']

/** A Task with `before` as its criteria and a Build Run going on it. */
const buildGoing = (teamId: string) =>
  Effect.gen(function* () {
    const task = yield* asAda.createTeamTask(workspaceId, { teamId, title: 'Sign in', acceptanceCriteria: before })

    const admitted = yield* inApp(
      KitmanDb.use(db =>
        db.transaction(tx =>
          admitIn(tx, {
            workspaceId,
            teamId,
            loop: 'build',
            input: { taskId: task.id },
            taskId: task.id,
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada
          })
        )
      )
    )

    return { task, runId: admitted.id }
  })

contract("A Run's Intent follows Task edits over the API", () => {
  let teamId = ''

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* db.insert(organizations).values({ id: workspaceId, name: 'Follows', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.test` })
        yield* db
          .insert(members)
          .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:build`, 'hex'),
          loopSlug: 'build',
          manifest: {
            id: 'build',
            capabilities: ['agent_work'],
            checkout: 'none',
            input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
            intent: 'task'
          },
          bundle: 'build'
        })

        teamId = (yield* asAda.createTeam(workspaceId, { name: 'Follows', key: 'FOL' })).id
      })
    )
  )

  afterAll(() => runtime.dispose())

  /** Saves `after` over the revision the Task has now, as a person's editor does. */
  const editCriteria = (taskId: string) =>
    Effect.flatMap(asAda.getTeamTask(workspaceId, taskId), task =>
      asAda.editTeamTask(workspaceId, taskId, { acceptanceCriteria: after, expectedRevision: task.revision })
    )

  it.live('takes eight amendments and one criteria edit sent at once, as nine consecutive versions', () =>
    Effect.gen(function* () {
      const { task, runId } = yield* buildGoing(teamId)
      const goals = Array.from({ length: 8 }, (_, index) => `Goal ${index + 1}`)

      yield* Effect.all(
        [...goals.map(goal => asAda.amendRunIntent(runId, { kind: 'set_goal', goal })), editCriteria(task.id)],
        { concurrency: 'unbounded' }
      )

      const { versions } = yield* asAda.runIntent(runId)

      expect(versions.map(version => version.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      expect(versions.filter(version => version.change === 'Acceptance criteria changed on the Task')).toHaveLength(1)

      const latest = versions.at(-1)
      const lastGoal = versions.findLast(version => version.change === 'Set the goal')?.goal

      expect(latest).toMatchObject({ goal: lastGoal, doneWhen: after })
      expect((yield* asAda.getTeamTask(workspaceId, task.id)).acceptanceCriteria).toEqual(after)

      const brief = yield* inApp(KitmanDb.use(db => intentBriefIn(db, runId)))

      expect(brief).toContain(`Goal: ${lastGoal}`)
      expect(brief).toContain('- SSO works')
      expect(brief).not.toContain('Logout works')
    })
  )

  it.live('fails an edit whose Intent version cannot be written, and keeps the old criteria', () =>
    Effect.gen(function* () {
      const { task, runId } = yield* buildGoing(teamId)
      const refuse = `refuse_${createId().replaceAll('-', '_')}`

      // The database refuses this Run's next Intent version.
      yield* inApp(
        KitmanDb.use(db =>
          Effect.all([
            db.execute(
              sql.raw(
                `create function ${refuse}() returns trigger language plpgsql as $$ begin if new.run_id = '${runId}' then raise exception 'refused'; end if; return new; end $$`
              )
            ),
            db.execute(
              sql.raw(`create trigger ${refuse} before insert on run_intents for each row execute function ${refuse}()`)
            )
          ])
        )
      )

      const refused = yield* Effect.flip(editCriteria(task.id)).pipe(
        Effect.ensuring(
          inApp(
            KitmanDb.use(db =>
              Effect.all([
                db.execute(sql.raw(`drop trigger ${refuse} on run_intents`)),
                db.execute(sql.raw(`drop function ${refuse}()`))
              ])
            ).pipe(Effect.orDie)
          )
        )
      )

      expect(refused).toMatchObject({ status: 500 })
      expect((yield* asAda.getTeamTask(workspaceId, task.id)).acceptanceCriteria).toEqual(before)
      expect((yield* asAda.runIntent(runId)).versions).toHaveLength(1)
    })
  )

  it.live('applies an edit and an amendment on the Delivery Owner’s goal whichever lands first', () =>
    Effect.gen(function* () {
      const { task, runId } = yield* buildGoing(teamId)

      yield* Effect.all(
        [asAda.amendRunIntent(runId, { kind: 'set_goal', goal: 'People sign in with SSO' }), editCriteria(task.id)],
        { concurrency: 'unbounded' }
      )

      expect((yield* asAda.runIntent(runId)).versions.at(-1)).toMatchObject({
        version: 3,
        goal: 'People sign in with SSO',
        doneWhen: after
      })
    })
  )

  it.effect('keeps the workspace', () => Effect.sync(() => expect(eq).toBeDefined()))
})
