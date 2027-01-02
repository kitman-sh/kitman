import { describe, expect, it } from '@effect/vitest'
import { RunDisplayStates, type RunDisplay, type RunDisplayState } from '@kitman/core'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import pg from 'pg'
import * as BunServices from '@effect/platform-bun/BunServices'
import type { PlatformError } from 'effect/PlatformError'
import * as Schedule from 'effect/Schedule'
import { appFor, keepAlive, login, root, scratchAssets, seed, seeded, signIn } from './qa-seed.test-support'

type TableSnapshot = { name: string; count: number; ids: (string | null)[]; digest: string }

const database = Effect.gen(function* () {
  const url = yield* scratchDatabaseUrl('qa')
  const client = new pg.Client({ connectionString: url })
  yield* Effect.acquireRelease(
    Effect.promise(() => client.connect()),
    () => Effect.promise(() => client.end())
  )

  const tables = yield* Effect.promise(() =>
    client.query<{ statement: string }>(`
select format($query$
select %L as name, count(*)::int as count,
array_agg(to_jsonb(t)->>'id' order by to_jsonb(t)->>'id') as ids,
md5(string_agg(to_jsonb(t)::text, '' order by to_jsonb(t)::text)) as digest
from public.%I t having count(*) > 0
$query$, tablename, tablename) as statement from pg_tables where schemaname='public'`)
  )

  const sql = tables.rows.map(row => row.statement).join(' union all ') + ' order by name'
  const snapshot = Effect.promise(() => client.query<TableSnapshot>(sql).then(result => result.rows))

  return { url, client, snapshot }
})

const contract = testPostgresUrl === undefined ? describe.skip : describe

contract('QA seed', () => {
  it.effect(
    'keeps every table stable on retry and gives two fresh databases the same IDs',
    () =>
      Effect.gen(function* () {
        const a = yield* database
        const b = yield* database

        for (const db of [a, b]) yield* seeded(db.url)

        const initial = yield* a.snapshot
        const identities = (rows: TableSnapshot[]) => rows.map(({ name, count, ids }) => ({ name, count, ids }))
        expect(identities(yield* b.snapshot)).toEqual(identities(initial))
        expect((yield* seed(a.url)).status).toBe(0)
        expect(yield* a.snapshot).toEqual(initial)
      }),
    300000
  )
  it.effect(
    'refuses another Workspace without changing any row, as its keep-alive does',
    () =>
      Effect.gen(function* () {
        const db = yield* database
        yield* Effect.promise(() =>
          db.client.query(
            "insert into organizations(id,name,slug,created_at) values ('other','QA Workspace','other',now())"
          )
        )
        const before = yield* db.snapshot
        const result = yield* seed(db.url)
        expect(result.status).toBe(1)
        expect(result.stdout + result.stderr).toContain('another Workspace')
        expect(yield* db.snapshot).toEqual(before)
        const alive = yield* keepAlive(db.url, 1000)
        expect(yield* alive.exitCode).toBe(1)
        expect(yield* db.snapshot).toEqual(before)
      }).pipe(Effect.provide(BunServices.layer)),
    300000
  )
  it.effect(
    'signs in both people and serves the QA matrix through the web API',
    () =>
      Effect.gen(function* () {
        const url = yield* scratchDatabaseUrl('qa')
        yield* seeded(url)
        const app = yield* appFor(url)

        const owner = yield* login(app, 'qa@kitman.test')
        const { items } = yield* owner.listWorkspaces()
        expect(items).toMatchObject([{ name: 'QA Workspace' }])
        const workspace = items[0]?.id

        if (!workspace) return yield* Effect.die('Missing QA Workspace')
        const member = yield* login(app, 'qa-member@kitman.test')
        expect((yield* member.listSavedViews(workspace)).items).toEqual([])
        expect((yield* owner.listSavedViews(workspace)).items).toMatchObject([{ name: 'Platform priorities' }])
        const teams = (yield* member.listTeams(workspace)).items
        const platform = teams.find(team => team.name === 'Platform' && team.isMember)

        if (!platform) return yield* Effect.die('Missing Platform membership')
        expect(platform.openTaskCount).toBeGreaterThan(0)
        expect(teams.find(team => team.name === 'Quiet' && team.isMember)?.openTaskCount).toBe(0)
        const tasks = (yield* owner.listTeamTasks(workspace, platform.id)).items
        expect(tasks.some(task => task.title.length > 120)).toBe(true)
        expect((yield* owner.getTeamTask(workspace, 'PLAT-1005')).waitingOn?.keys).toEqual(['PLAT-1000'])
        const runners = (yield* owner.listRunners(workspace)).items
        const state = (name: string) => runners.find(r => r.name === name)?.state
        expect(state('online')).toEqual({ kind: 'online' })
        expect(state('offline')?.kind).toBe('offline')
        expect(state('slowed')).toMatchObject({
          online: true,
          problems: [
            {
              code: 'host_overloaded',
              reading: expect.any(String),
              measurement: {
                cpu: { otherProcessesPercent: 62 },
                memory: { availablePercent: 48 },
                psi: { cpuSomeAvg10: 31, memorySomeAvg10: 0 }
              }
            }
          ]
        })
        expect(state('needs-attention')).toMatchObject({ online: true, problems: [{ code: 'credential_refused' }] })
        expect(state('offline-with-problem')).toMatchObject({
          online: false,
          problems: [{ code: 'credential_refused' }]
        })
        const repos = (yield* owner.listRepoBindings(workspace)).items
        expect(repos.map(row => row.name).sort()).toEqual(['docs', 'empty', 'imports', 'search', 'storefront'])
        const releases = (yield* owner.listReleases(workspace)).items

        for (const [name, tagCount, mergeCount] of [
          ['search', 2, 2],
          ['docs', 1, 0],
          ['imports', 0, 1],
          ['empty', 0, 0]
        ] as const) {
          const repo = repos.find(row => row.name === name)

          if (!repo) return yield* Effect.die('Missing repository ' + name)
          const branches = (yield* owner.listUnreleased(workspace, repo.id)).branches
          expect(releases.filter(r => r.repoBindingId === repo.id)).toHaveLength(tagCount)
          expect(branches.find(b => b.default)?.changeRequests).toHaveLength(mergeCount)

          if (name === 'search')
            expect(branches.find(b => b.branch === 'feature/compact')?.changeRequests).toHaveLength(1)
        }

        expect((yield* owner.listMemories(workspace, { status: 'accepted' })).items).toHaveLength(2)

        for (const [loop, on] of [
          ['qa-summary', true],
          ['qa-patrol', false]
        ] as const)
          expect((yield* owner.showProgramLoop(workspace, loop)).resolved?.schedule?.on).toBe(on)
        const missions = (yield* owner.listMissions(workspace)).items
        const mission = (name: string) => missions.find(m => m.name === name)
        expect(mission('Explore caching')?.status).toBe('planned')
        expect(mission('Speed up search')).toMatchObject({
          status: 'active',
          leadId: expect.any(String),
          description: expect.any(String),
          targetDate: expect.any(String),
          milestones: [{ name: 'Search preview' }]
        })
        expect(mission('Finish indexing')).toMatchObject({ status: 'active', progress: { completed: 1, total: 1 } })
        expect(mission('Release search')).toMatchObject({
          status: 'active',
          gateTaskId: expect.any(String),
          progress: { completed: 2, total: 2 }
        })
        expect(mission('Start dashboard')).toMatchObject({ status: 'active', progress: { total: 0 } })
        expect(mission('Pause imports')).toMatchObject({ status: 'paused', progress: { completed: 1, total: 1 } })
        expect(mission('Retire reports')?.status).toBe('canceled')
        expect(mission('Reopen exports')).toMatchObject({ status: 'completed', progress: { completed: 0, total: 1 } })
        expect(mission('Study latency')?.status).toBe('active')
        expect(mission('Study latency')?.leadId).toBeUndefined()
        expect(mission('Study latency')?.targetDate).toBeUndefined()

        for (const name of ['Release search', 'Finish indexing']) {
          const detail = yield* owner.getMission(workspace, mission(name)?.id ?? '')
          expect(detail.repositories[0]?.unreleased).toHaveLength(1)
          expect(detail.repositories[0]?.inputDefaults).toHaveLength(1)
        }

        const storefront = repos.find(row => row.name === 'storefront')

        if (!storefront) return yield* Effect.die('Missing storefront repository')

        const storefrontReadiness = yield* owner.getRepositoryReadiness(workspace, storefront.id)

        expect(storefrontReadiness).toEqual({
          checks: 'resolved',
          sources: ['kitman.config.ts'],
          frontends: [{ directory: 'apps/storefront', kind: 'nuxt' }],
          hasSurface: false,
          offerSurface: true,
          readAt: expect.any(String)
        })
      }),
    300000
  )
  it.effect(
    'serves Runs in every display state, the Mission, the Inbox, the Review queue, evidence and the catalog',
    () =>
      Effect.gen(function* () {
        const url = yield* scratchDatabaseUrl('qa')
        const assets = yield* scratchAssets
        yield* seeded(url, assets)
        const app = yield* appFor(url, assets)
        const owner = yield* login(app, 'qa@kitman.test')
        const workspace = (yield* owner.listWorkspaces()).items[0]?.id ?? ''

        const rows = (yield* owner.listRuns(workspace)).items
        expect(new Set(rows.map(row => row.display.state))).toEqual(new Set(RunDisplayStates))

        const build = (state: RunDisplayState) =>
          rows.find(row => row.loop.id === 'build' && row.display.state === state)

        for (const state of RunDisplayStates) expect([state, build(state)?.loop.title]).toEqual([state, 'Build'])
        expect(build('queued')?.display.summary).toContain('held by 2 Runs')
        expect(build('succeeded')?.display.retried).toBe(true)
        expect(rows.map(row => row.display.summary)).toContainEqual(
          expect.stringMatching(/^In rallied\/reviewed\/review; #1 in the queue/)
        )

        for (const row of rows)
          expect([row.run.id, (yield* owner.showProgramLoop(workspace, row.loop.id)).resolved?.id]).toEqual([
            row.run.id,
            row.loop.id
          ])

        for (const row of rows) {
          expect((yield* owner.showRun(row.run.id)).display.state).toBe(row.display.state)

          if (row.loop.id === 'build' && row.display.state !== 'queued')
            expect([row.display.state, row.steps.length > 0]).toEqual([row.display.state, true])
        }

        const reviewing = rows.find(row => row.task?.key === 'PLAT-1011')
        expect(reviewing?.stepTitle).toBe('Review')

        const working = (yield* owner.listRunnerActivity(workspace)).items.flatMap(entry => entry.working)
        expect(working.find(({ runId }) => runId === reviewing?.run.id)).toMatchObject({ stepTitle: 'Review' })
        expect(working.find(({ stepKey }) => stepKey === 'implemented/implement')).toMatchObject({
          stepTitle: 'Implement'
        })

        const mission = (yield* owner.listMissions(workspace)).items.find(item => item.name === 'Speed up search')
        const pm = yield* owner.showMissionPm(workspace, mission?.id ?? '', { limit: 100 })
        const kinds = pm.actions.items.map(action => action.kind)
        expect(pm.state).toBe('running')
        expect(kinds).toEqual(expect.arrayContaining(['released', 'loop_moved', 'asked']))
        // The Events an older PM journaled as read are seeded too, and are no actions of its.
        expect(pm.actions.items.filter(action => action.fact?.kind === 'read')).toEqual([])

        const inbox = (yield* owner.listInbox(workspace)).items
        const notifications = inbox.flatMap(item => item.notifications)
        expect(new Set(notifications.map(notification => notification.kind))).toEqual(
          new Set(['question_waiting', 'runner_problem', 'run_failed', 'run_finished'])
        )
        expect(
          new Set(notifications.flatMap(({ kind, payload }) => (kind === 'runner_problem' ? [payload.runnerName] : [])))
        ).toEqual(new Set(['needs-attention']))
        expect(
          notifications.some(
            ({ payload }) => /^[A-Z]+-\d{4}$/.test(payload.taskKey ?? '') && (payload.taskTitle ?? '').length > 120
          )
        ).toBe(true)
        const conductor = rows.find(row => row.loop.id === 'conductor')
        expect(conductor?.run.attempt).toBe(2)
        expect(conductor?.display.state).toBe('succeeded')
        expect(
          inbox
            .find(item => item.subject.id === conductor?.run.id)
            ?.notifications.map(notification => notification.kind)
            .sort()
        ).toEqual(['run_failed', 'run_finished'])

        const review = (yield* owner.showReviewQueue(workspace)).items
        expect(review.map(item => item.kind).sort()).toEqual(['change_request', 'change_request', 'question'])
        expect(
          review.filter(({ title, task }) => title === `${task?.key} ${task?.title}` && title.length < 60)
        ).toHaveLength(1)
        expect(review.some(item => (item.task?.title ?? '').length > 120)).toBe(true)

        const task = yield* owner.getTeamTask(workspace, 'PLAT-1049')
        const evidence = yield* owner.getTaskEvidence(task.id)

        if (!('files' in evidence)) return yield* Effect.die('The evidence is hidden')
        expect(evidence.files.map(({ name, status }) => ({ name, status }))).toEqual([
          { name: 'search-phone.png', status: 'available' },
          { name: 'search-desktop.png', status: 'available' }
        ])

        const fs = yield* FileSystem.FileSystem
        const cookie = yield* signIn(app, 'qa@kitman.test')

        for (const file of evidence.files) {
          const { urls } = yield* owner.runFileUrls(file.runId, { ids: [file.id], use: 'download' })

          const response = yield* Effect.promise(() =>
            app.handle(new Request(urls[0]?.url ?? '', { headers: { cookie } }))
          )

          expect(response.status).toBe(200)
          expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(
            new Uint8Array(yield* fs.readFile(root + 'packages/db/src/qa-assets/' + file.name))
          )
        }

        const loop = (yield* owner.showProgramLoop(workspace, 'build')).resolved
        expect(loop?.title).toBe('Build')
        expect(loop?.outline).toBeDefined()
        const agents = (yield* owner.listProgramAgents(workspace)).items.map(agent => agent.id)
        expect(agents).toEqual(expect.arrayContaining(['implementer', 'planned-implementer']))
      }).pipe(Effect.provide(BunServices.layer)),
    300000
  )
  it.live(
    'keeps the running and queued Runs live, and the offline Runners offline',
    () =>
      Effect.gen(function* () {
        const { url, client } = yield* database

        const heartbeats = Effect.promise(() =>
          client
            .query<{ name: string; at: Date }>(
              'select r.name, least(r.last_heartbeat_at, p.last_heartbeat_at) as at from runners r join runner_replicas p on p.runner_id = r.id'
            )
            .then(result => new Map(result.rows.map(row => [row.name, row.at.getTime()])))
        )

        /** Lets the keep-alive tick until every live Runner heartbeats again. */
        const renewed = (interval: number, before: Effect.Effect<Map<string, number>, PlatformError>) =>
          Effect.gen(function* () {
            yield* keepAlive(url, interval)
            const old = yield* before
            yield* heartbeats.pipe(
              Effect.repeat({
                schedule: Schedule.spaced('100 millis'),
                until: now =>
                  ['online', 'slowed', 'needs-attention'].every(name => (now.get(name) ?? 0) > (old.get(name) ?? 0))
              })
            )

            return [old, yield* heartbeats] as const
          }).pipe(Effect.scoped)

        // Started before the seed, as the web Surface starts it.
        yield* renewed(100, Effect.andThen(seeded(url), heartbeats))

        yield* Effect.promise(() =>
          client.query(`
update runners set last_heartbeat_at = last_heartbeat_at - interval '10 minutes';
update runner_replicas set last_heartbeat_at = last_heartbeat_at - interval '10 minutes';
update work_units set lease_expires_at = lease_expires_at - interval '10 minutes' where lease_expires_at is not null`)
        )
        const app = yield* appFor(url)
        const owner = yield* login(app, 'qa@kitman.test')
        const workspace = (yield* owner.listWorkspaces()).items[0]?.id ?? ''

        const displays = Effect.map(
          owner.listRuns(workspace),
          list => new Map(list.items.map(row => [row.task?.key ?? '', row.display]))
        )

        const states = (shown: Map<string, RunDisplay>) =>
          ['PLAT-1011', 'PLAT-1018', 'PLAT-1019'].map(key => shown.get(key)?.state)

        expect(states(yield* displays)).toEqual(['blocked', 'blocked', 'blocked'])

        // An interval no second tick fits in.
        const [old, now] = yield* renewed(100_000, heartbeats)
        const live = yield* displays
        expect(states(live)).toEqual(['running', 'running', 'queued'])
        expect(live.get('PLAT-1019')?.summary).toContain('held by 2 Runs')

        const runners = (yield* owner.listRunners(workspace)).items

        for (const name of ['offline', 'offline-with-problem']) {
          expect(runners.find(runner => runner.name === name)?.state).not.toMatchObject({ kind: 'online' })
          expect(now.get(name)).toBe(old.get(name))
        }

        expect(runners.find(runner => runner.name === 'offline')?.state.kind).toBe('offline')
      }).pipe(Effect.provide(BunServices.layer)),
    300000
  )
})
