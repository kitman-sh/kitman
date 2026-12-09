import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { events, members, organizations, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient, type TeamDetail } from '@kitman-sh/sdk/effect'
import { and, eq, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-completion-api-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const repoBindingId = `${id}-repo`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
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

const stateOf = (team: TeamDetail, category: string) => {
  const state = team.states.find(candidate => candidate.category === category)

  if (state === undefined) throw new Error(`${team.key} has no ${category} state`)

  return state
}

const completions = (missionId: string) =>
  inApp(
    KitmanDb.use(db =>
      db
        .select({ data: events.payloadJson })
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), eq(events.dedupeScope, `mission_completed:${missionId}`)))
    )
  )

let merges = 0

/** A merged ChangeRequest of the Task, at `revision`. */
const merged = (teamId: string, taskId: string, revision: string) =>
  inApp(
    KitmanDb.use(db =>
      Effect.gen(function* () {
        const changeRequestId = `${id}-cr-${++merges}`

        yield* db.execute(sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner,
            repository_name, provider_repository_id, url, external_id, title, source_branch, target_branch, status,
            merge_revision, merged_after, last_observed_at, created_by_actor_type, created_by_actor_id)
          VALUES (${changeRequestId}, ${workspaceId}, ${teamId}, ${repoBindingId}, 'gitlab', 'gitlab.com', 'acme', 'platform',
            ${repoBindingId}, ${`https://gitlab.com/acme/-/merge_requests/${merges}`}, ${String(merges)}, 'Build it',
            ${`feature/${merges}`}, 'main', 'merged', ${revision}, now() - interval '1 hour', now(), 'agent', 'run:build')`)
        yield* db.execute(sql`INSERT INTO change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type,
            linked_by_actor_id)
          VALUES (${changeRequestId}, ${taskId}, ${workspaceId}, 'agent', 'run:build')`)
      })
    )
  )

/** A full Release whose contents Kitman read, holding `revision`. */
const released = (teamId: string, tag: string, revision: string) =>
  inApp(
    KitmanDb.use(db =>
      Effect.gen(function* () {
        const releaseId = `${id}-${tag}`

        yield* db.execute(sql`INSERT INTO releases (id, workspace_id, team_id, repo_binding_id, tag, version, prerelease,
            revision, branch, source, state, published_at, created_at, updated_at)
          VALUES (${releaseId}, ${workspaceId}, ${teamId}, ${repoBindingId}, ${tag}, ${tag.replace(/^v/, '')}, false,
            ${`${revision}-tag`}, 'main', 'forge', 'read', now(), now(), now())`)
        yield* db.execute(sql`INSERT INTO release_commits (release_id, revision) VALUES (${releaseId}, ${revision})`)
      })
    )
  )

contract('missions.update completes a Mission by hand only once its done-when holds', () => {
  let team: TeamDetail

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* db.insert(organizations).values({ id: workspaceId, name: 'By hand', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.test` })
        yield* db
          .insert(members)
          .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })

        team = yield* asAda.createTeam(workspaceId, { name: 'By hand', key: 'HND' })

        yield* db.execute(sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name,
            default_target_branch)
          VALUES (${repoBindingId}, ${workspaceId}, ${team.id}, 'gitlab', 'gitlab.com', 'acme', ${repoBindingId}, 'main')`)
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live('refuses a gated Mission with MissionNotDone while a Task is unreleased, then completes it once', () =>
    Effect.gen(function* () {
      const completed = stateOf(team, 'completed')
      const mission = yield* asAda.createMission(workspaceId, { name: 'Launch', promise: 'Launch holds' })

      const task = (title: string) =>
        asAda.createTeamTask(workspaceId, { teamId: team.id, title, stateId: completed.id, projectId: mission.id })

      const gate = yield* task('Prove it')
      const work = yield* task('Build it')

      yield* merged(team.id, work.id, `${id}-m1`)
      yield* asAda.updateMission(workspaceId, mission.id, { gateTaskId: gate.id, status: 'active' })

      const refused = yield* Effect.flip(asAda.updateMission(workspaceId, mission.id, { status: 'completed' }))

      expect(refused).toMatchObject({
        status: 409,
        code: 'MissionNotDone',
        responseMessage: `The Mission is not done: its gate Task is ${completed.name}, and 1 Task is not yet closed`
      })
      expect(yield* completions(mission.id)).toEqual([])

      yield* released(team.id, 'v1.0.0', `${id}-m1`)

      expect(yield* asAda.updateMission(workspaceId, mission.id, { status: 'completed' })).toMatchObject({
        status: 'completed'
      })
      expect(yield* completions(mission.id)).toEqual([{ data: { missionId: mission.id, by: 'person', personId: ada } }])
    })
  )

  it.live('completes a gate-less Mission by hand, recording one mission.completed', () =>
    Effect.gen(function* () {
      const mission = yield* asAda.createMission(workspaceId, { name: 'Gate-less' })

      yield* asAda.createTeamTask(workspaceId, {
        teamId: team.id,
        title: 'Still open',
        stateId: stateOf(team, 'started').id,
        projectId: mission.id
      })

      expect(yield* asAda.updateMission(workspaceId, mission.id, { status: 'completed' })).toMatchObject({
        status: 'completed'
      })
      expect(yield* completions(mission.id)).toEqual([{ data: { missionId: mission.id, by: 'person', personId: ada } }])
    })
  )
})
