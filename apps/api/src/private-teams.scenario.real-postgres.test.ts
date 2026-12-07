import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, GlobalSearchPage } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, notifications, organizations, repoBindings, runs, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const scenario = testPostgresUrl === undefined ? describe.skip : describe

const id = `private-teams-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const cy = `${id}-cy`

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

const as = (userId: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${userId}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

/** What the search box finds for `query` from inside `teamId`. */
const globalSearch = (userId: string, teamId: string, query: string) =>
  Effect.promise(() =>
    Effect.runPromise(started)
      .then(api =>
        api.handle(
          new Request(`http://kitman.test/v1/teams/${teamId}/global-search?query=${encodeURIComponent(query)}`, {
            headers: { authorization: `Bearer ${userId}` }
          })
        )
      )
      .then(response => response.json())
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(GlobalSearchPage)), Effect.orDie)

const statusOf = <A, E extends { readonly status?: number }>(read: Effect.Effect<A, E>) =>
  Effect.match(read, { onFailure: error => error.status, onSuccess: () => 200 })

/** What Cy can see of the Team, its Task, repository, Run and View, by id, in search and in the Inbox. */
const seenBy = (
  userId: string,
  ids: {
    readonly team: string
    readonly openTeam: string
    readonly task: string
    readonly run: string
    readonly view: string
  }
) =>
  Effect.gen(function* () {
    const client = as(userId)
    const repository = `${id}-repo`

    return {
      team: yield* statusOf(client.getTeam(workspaceId, ids.team)),
      task: yield* statusOf(client.getTeamTask(workspaceId, ids.task)),
      repository: yield* statusOf(client.listApprovedVerifications(workspaceId, repository)),
      run: yield* statusOf(client.listStepAttempts(ids.run)),
      view: yield* statusOf(client.getSavedView(workspaceId, ids.view)),
      teams: (yield* client.listTeams(workspaceId)).items.some(team => team.id === ids.team),
      repositories: (yield* client.listRepoBindings(workspaceId)).items.some(binding => binding.id === repository),
      views: (yield* client.listSavedViews(workspaceId)).items.some(view => view.id === ids.view),
      search: (yield* client.searchTeamTasks(workspaceId, 'Quiet launch')).items.length,
      globalSearch: (yield* globalSearch(userId, ids.openTeam, 'Quiet launch')).items.length,
      inbox: (yield* client.listInbox(workspaceId, { filter: 'inbox' })).items.some(
        item => item.subject.id === ids.task
      )
    }
  })

scenario('A private Team on Postgres', () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* db.insert(organizations).values({ id: workspaceId, name: 'Private', slug: workspaceId, createdAt: now })

        for (const person of [ada, cy]) {
          yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
          yield* db.insert(members).values({
            id: `${person}-member`,
            organizationId: workspaceId,
            userId: person,
            role: 'owner',
            createdAt: now
          })
        }
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live(
    'hides the Team, its Task, repository, Run and View from a Workspace owner outside it, until they are invited',
    () =>
      Effect.gen(function* () {
        const team = yield* as(ada).createTeam(workspaceId, { name: 'Stealth', key: 'STL' })
        const openTeam = yield* as(ada).createTeam(workspaceId, { name: 'Open', key: 'OPN' })

        yield* as(ada).updateTeam(workspaceId, team.id, { visibility: 'private' })

        const task = yield* as(ada).createTeamTask(workspaceId, { teamId: team.id, title: 'Quiet launch' })
        const run = `${id}-run`

        const view = yield* as(ada).createSavedView(workspaceId, {
          name: 'Stealth board',
          scope: 'team',
          teamId: team.id,
          query: {
            filter: { match: 'all', conditions: [] },
            grouping: 'none',
            ordering: 'created',
            layout: 'list',
            includeTriage: false
          }
        })

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())

            yield* db.insert(repoBindings).values({
              id: `${id}-repo`,
              workspaceId,
              teamId: team.id,
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              name: 'stealth',
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(runs).values({
              id: run,
              workspaceId,
              teamId: team.id,
              taskId: task.id,
              loopId: 'build',
              resourceVersion: 1,
              claimable: false,
              status: 'running',
              // SAFETY: nothing here reads the Run's trigger.
              triggerJson: {} as never,
              // SAFETY: nor its state.
              stateJson: {} as never,
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(notifications).values({
              id: createId(),
              recipientUserId: cy,
              workspaceId,
              kind: 'mentioned',
              subjectKind: 'task',
              subjectId: task.id,
              cause: `${task.id}:mention`,
              payloadJson: { taskKey: task.key, taskTitle: task.title }
            })
          })
        )

        const ids = { team: team.id, openTeam: openTeam.id, task: task.id, run, view: view.id }

        expect(yield* seenBy(cy, ids)).toEqual({
          team: 404,
          task: 404,
          repository: 404,
          run: 404,
          view: 404,
          teams: false,
          repositories: false,
          views: false,
          search: 0,
          globalSearch: 0,
          inbox: false
        })

        yield* as(ada).addTeamMember(workspaceId, team.id, { userId: cy })

        expect(yield* seenBy(cy, ids)).toEqual({
          team: 200,
          task: 200,
          repository: 200,
          run: 200,
          view: 200,
          teams: true,
          repositories: true,
          views: true,
          search: 1,
          globalSearch: 1,
          inbox: true
        })
      })
  )

  it.live("keeps a private Team's release trigger from a Project's reader outside the Team", () =>
    Effect.gen(function* () {
      const team = yield* as(ada).createTeam(workspaceId, { name: 'Hidden releases', key: 'HRL' })

      yield* as(ada).updateTeam(workspaceId, team.id, { visibility: 'private' })
      yield* as(ada).setTeamReleaseTrigger(team.id, { trigger: 'mission' })

      const project = yield* as(ada).createMission(workspaceId, { name: `${id}-0.11.0` })
      const readAsCy = statusOf(as(cy).getMissionReleaseTrigger(workspaceId, project.id, { teamId: team.id }))

      expect(yield* readAsCy).toBe(404)
      expect(yield* statusOf(as(cy).getMissionReleaseTrigger(workspaceId, project.id))).toBe(200)

      yield* as(ada).addTeamMember(workspaceId, team.id, { userId: cy })

      expect(yield* readAsCy).toBe(200)
    })
  )

  it.live("sets, reads and clears a Project's target branch, and refuses a name git does not take", () =>
    Effect.gen(function* () {
      const project = yield* as(ada).createMission(workspaceId, { name: `${id}-0.14.0` })

      expect(yield* as(ada).getMissionTargetBranch(workspaceId, project.id)).toEqual({ targetBranch: null })
      expect(yield* as(ada).setMissionTargetBranch(workspaceId, project.id, { targetBranch: 'release/next' })).toEqual({
        targetBranch: 'release/next'
      })
      expect(yield* as(cy).getMissionTargetBranch(workspaceId, project.id)).toEqual({ targetBranch: 'release/next' })
      expect(
        yield* statusOf(as(ada).setMissionTargetBranch(workspaceId, project.id, { targetBranch: 'two words' }))
      ).toBe(400)
      expect(yield* as(ada).setMissionTargetBranch(workspaceId, project.id, { targetBranch: null })).toEqual({
        targetBranch: null
      })
    })
  )

  it.live("sets, reads and clears a Milestone's and a private Team's Task's target branch, and hides the Task's", () =>
    Effect.gen(function* () {
      const project = yield* as(ada).createMission(workspaceId, { name: `${id}-0.15.0` })
      const { milestones } = yield* as(ada).createMilestone(workspaceId, project.id, { name: 'First cut' })
      const milestoneId = milestones[0]?.id ?? ''

      expect(yield* as(ada).getMilestoneTargetBranch(workspaceId, project.id, milestoneId)).toEqual({
        targetBranch: null
      })
      expect(
        yield* as(ada).setMilestoneTargetBranch(workspaceId, project.id, milestoneId, {
          targetBranch: 'release/0.15-m1'
        })
      ).toEqual({ targetBranch: 'release/0.15-m1' })
      expect(
        yield* statusOf(
          as(ada).setMilestoneTargetBranch(workspaceId, project.id, milestoneId, { targetBranch: 'two words' })
        )
      ).toBe(400)
      expect(yield* statusOf(as(ada).getMilestoneTargetBranch(workspaceId, project.id, 'no-such-milestone'))).toBe(404)
      expect(
        yield* as(ada).setMilestoneTargetBranch(workspaceId, project.id, milestoneId, { targetBranch: null })
      ).toEqual({ targetBranch: null })

      const team = yield* as(ada).createTeam(workspaceId, { name: 'Maintenance', key: 'MNT' })

      yield* as(ada).updateTeam(workspaceId, team.id, { visibility: 'private' })

      const task = yield* as(ada).createTeamTask(workspaceId, { teamId: team.id, title: 'Backport the fix' })

      expect(yield* as(ada).setTaskTargetBranch(task.id, { targetBranch: 'release/1.x' })).toEqual({
        targetBranch: 'release/1.x'
      })
      expect(yield* as(ada).getTaskTargetBranch(task.id)).toEqual({ targetBranch: 'release/1.x' })
      expect(yield* statusOf(as(cy).getTaskTargetBranch(task.id))).toBe(404)
      expect(yield* statusOf(as(cy).setTaskTargetBranch(task.id, { targetBranch: null }))).toBe(404)
      expect(yield* as(ada).setTaskTargetBranch(task.id, { targetBranch: null })).toEqual({ targetBranch: null })
    })
  )
})
