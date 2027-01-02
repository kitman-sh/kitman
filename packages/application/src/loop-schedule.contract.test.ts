import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, repoBindings, runs, teamMembers, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { seedTeam } from '@kitman/db/test-tasks'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TeamReader } from '@kitman/db/team-reader'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { EventServiceLive } from './event.service'
import { KitStore, KitStoreLive } from './kit.store'
import { programLoopDetail, programLoops } from './loop-catalog'
import { offeredScheduleId, setOfferedSchedule } from './loop-schedule'
import { ProgramEventsLive } from './program-events'
import { ScheduleDispatcherLive } from './schedule-dispatcher'
import { ScheduleHost, ScheduleHostLive } from './schedule-host'
import { publishScheduleVersion } from './schedule-version.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `loop-schedule-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const otherWorkspaceId = `${id}-elsewhere`

/** The Team the Schedule is turned on in, with two repositories. */
const webTeam = `${id}-web`

const apiTeam = `${id}-api`

const outsideTeam = `${id}-outside`

/** Private to `turner`. */
const privateTeam = `${id}-private`

const webApp = `${id}-web-app`

const webDocs = `${id}-web-docs`

const apiRepo = `${id}-api-repo`

const privateRepo = `${id}-private-repo`

/** Installed the Kit. */
const installer = `${id}-installer`

/** Turns the Schedule on; its Runs act for them. */
const turner = `${id}-turner`

const loopId = `${id}-patrol`

const offer = {
  rule: { frequency: 'weekly' as const, daysOfWeek: [1], hour: 9, minute: 0 },
  timezone: 'UTC',
  scope: 'team-repository' as const
}

const patrol = {
  id: loopId,
  title: 'Patrol',
  input: { type: 'object' },
  output: {},
  agents: {},
  checkout: 'read',
  when: [],
  offers: [],
  capabilities: [],
  schedule: offer
}

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  for (const workspace of [workspaceId, otherWorkspaceId])
    yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: now })

  yield* seedTeam(db, { workspaceId, teamId: webTeam, key: 'WEB', name: 'Web' })
  yield* seedTeam(db, { workspaceId, teamId: apiTeam, key: 'API', name: 'Api' })
  yield* seedTeam(db, { workspaceId: otherWorkspaceId, teamId: outsideTeam, key: 'OUT', name: 'Outside' })
  yield* seedTeam(db, { workspaceId, teamId: privateTeam, key: 'SEC', name: 'Secret' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))

  for (const [binding, teamId] of [
    [webApp, webTeam],
    [webDocs, webTeam],
    [apiRepo, apiTeam],
    [privateRepo, privateTeam]
  ] as const)
    yield* db.insert(repoBindings).values({
      id: binding,
      workspaceId,
      teamId,
      provider: 'gitlab',
      host: 'gitlab.example.com',
      owner: 'acme',
      name: binding,
      defaultTargetBranch: 'main'
    })

  for (const userId of [installer, turner]) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
    yield* db.insert(members).values({ id: `${userId}-member`, organizationId: workspaceId, userId, createdAt: now })
  }

  yield* db.insert(teamMembers).values({ id: `${turner}-private`, teamId: privateTeam, userId: turner, createdAt: now })
})

contract('A Loop’s offered Schedule turned on for a Team and repository, against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const programEvents = ProgramEventsLive.pipe(Layer.provide(database))
  const events = EventServiceLive.pipe(Layer.provide(Layer.mergeAll(programEvents, database)))

  const schedules = ScheduleHostLive.pipe(
    Layer.provide(Layer.mergeAll(database, ScheduleDispatcherLive.pipe(Layer.provide(database)), events))
  )

  const runtime = ManagedRuntime.make(Layer.mergeAll(database, KitStoreLive.pipe(Layer.provide(database)), schedules))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | KitStore | ScheduleHost>) =>
    Effect.promise(() => runtime.runPromise(effect))

  /** Installs a Kit declaring the Loop in the Workspace, as a deploy does. */
  const install = Effect.gen(function* () {
    const store = yield* KitStore
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    const digest = digestSha256(bytes, 'hex')
    yield* store.uploadBundle({ bundle: bytes, digest })

    const request = {
      workspaceId,
      name: `@acme/patrol-${id}`,
      digest,
      declarations: { loops: [patrol], agents: {}, schedules: {} },
      protocolVersion: 1,
      provenance: { clean: true }
    }

    const plan = yield* store.plan(request)
    yield* store.deploy({
      ...request,
      expectedVersion: plan.currentVersion,
      actor: { actorType: 'human', actorId: installer, userId: installer, workspaceRole: 'owner' }
    })
  })

  const turn = (on: boolean, place: { readonly teamId?: string; readonly repoBindingId?: string }) =>
    KitmanDb.use(db =>
      db.transaction(tx => setOfferedSchedule(tx, { workspaceId, loopId, offer, on, userId: turner, ...place }))
    )

  const refusal = (place: { readonly teamId?: string; readonly repoBindingId?: string }) =>
    run(Effect.flip(turn(true, place)))

  const detail = () => run(KitmanDb.use(db => programLoopDetail(db, { workspaceId, teamId: undefined, loop: loopId })))

  const detailFor = (person: string) =>
    run(
      KitmanDb.use(db => programLoopDetail(db, { workspaceId, teamId: undefined, loop: loopId })).pipe(
        Effect.provideService(TeamReader, { person })
      )
    )

  const listedFor = (person: string) =>
    run(
      KitmanDb.use(db => programLoops(db, { workspaceId, teamId: undefined })).pipe(
        Effect.provideService(TeamReader, { person })
      )
    )

  const loopRuns = () =>
    run(
      KitmanDb.use(db =>
        db
          .select()
          .from(runs)
          .where(and(eq(runs.workspaceId, workspaceId), eq(runs.loopId, loopId)))
      )
    )

  /** A tick a minute after `at`. */
  const tickAfter = (at: string) => {
    const now = toDate(Date.parse(at) + 60_000).toISOString()

    return run(ScheduleHost.use(host => host.tick({ now, receivedAt: now, workspaceId })))
  }

  beforeAll(() => runtime.runPromise(Effect.andThen(seed, install)))

  afterAll(() => runtime.dispose())

  it.live('installing the Kit turns its offered Schedule on nowhere', () =>
    Effect.gen(function* () {
      const inAMonth = toDate(wallClockMillis() + 31 * 24 * 60 * 60_000).toISOString()

      expect(yield* tickAfter(inAMonth)).toMatchObject({ admitted: 0 })
      expect(yield* loopRuns()).toEqual([])
      expect((yield* detail())?.schedule).toMatchObject({ ...offer, on: false, optIns: [] })
    })
  )

  it.live(
    'refuses a team-repository Schedule without a Team, in another Workspace’s Team, or on a repository the Team lacks',
    () =>
      Effect.gen(function* () {
        expect(yield* refusal({ repoBindingId: webApp })).toMatchObject({ code: 'schedule_team_required' })
        expect(yield* refusal({ teamId: webTeam })).toMatchObject({ code: 'schedule_repository_required' })
        expect(yield* refusal({ teamId: outsideTeam, repoBindingId: webApp })).toMatchObject({
          code: 'team_not_in_workspace'
        })
        expect(yield* refusal({ teamId: webTeam, repoBindingId: apiRepo })).toMatchObject({
          code: 'repo_binding_not_in_team'
        })
        expect(yield* run(Effect.flip(turn(false, { teamId: webTeam, repoBindingId: `${id}-missing` })))).toMatchObject(
          {
            code: 'repo_binding_not_in_workspace'
          }
        )
        expect((yield* detail())?.schedule?.optIns).toEqual([])
      })
  )

  it.live('turned on for a Team and repository, its scheduled Run starts there for whoever turned it on', () =>
    Effect.gen(function* () {
      // webApp is the Team's usual repository, so a Run started on webDocs proves the opt-in chose it.
      yield* run(turn(true, { teamId: webTeam, repoBindingId: webApp }))
      yield* run(turn(true, { teamId: webTeam, repoBindingId: webDocs }))
      yield* run(turn(false, { teamId: webTeam, repoBindingId: webApp }))

      // A rename from the Team's Schedules page names no repository and keeps the opt-in's.
      yield* run(
        KitmanDb.use(db =>
          db.transaction(tx =>
            publishScheduleVersion(tx, {
              scheduleId: offeredScheduleId(workspaceId, loopId, { teamId: webTeam, repoBindingId: webDocs }),
              workspaceId,
              teamId: webTeam,
              loopId,
              name: 'Weekly docs patrol',
              timezone: offer.timezone,
              rule: offer.rule,
              misfirePolicy: 'fire_once',
              overlapPolicy: 'skip',
              maxCatchUp: 1,
              misfireGraceSeconds: 300,
              actor: { actorType: 'human', actorId: turner }
            })
          )
        )
      )

      const schedule = (yield* detail())?.schedule

      expect(schedule).toMatchObject({ ...offer, on: true, nextRunAt: expect.any(String) })
      expect(schedule?.optIns).toEqual([
        {
          team: { id: webTeam, name: 'Web' },
          repository: { id: webDocs, name: `acme/${webDocs}` },
          by: turner,
          nextRunAt: schedule?.nextRunAt
        }
      ])

      const listed = yield* run(KitmanDb.use(db => programLoops(db, { workspaceId, teamId: undefined })))

      expect(listed.find(loop => loop.id === loopId)?.schedule?.optIns).toEqual(schedule?.optIns)

      expect(yield* tickAfter(schedule?.nextRunAt ?? '')).toMatchObject({ admitted: 1 })

      const started = yield* loopRuns()

      expect(started).toHaveLength(1)
      expect(started[0]).toMatchObject({ teamId: webTeam, repoBindingId: webDocs })
      expect(started[0]?.triggerJson.metadata?.requestedByUserId).toBe(turner)
    })
  )
  it.live('an opt-in in a private Team shows only to its members', () =>
    Effect.gen(function* () {
      yield* run(turn(false, { teamId: webTeam, repoBindingId: webDocs }))
      yield* run(turn(true, { teamId: privateTeam, repoBindingId: privateRepo }))

      const privateOptIn = {
        team: { id: privateTeam, name: 'Secret' },
        repository: { id: privateRepo, name: `acme/${privateRepo}` },
        by: turner
      }

      const asMember = (yield* detailFor(turner))?.schedule

      expect(asMember).toMatchObject({ on: true, nextRunAt: expect.any(String) })
      expect(asMember?.optIns).toEqual([expect.objectContaining(privateOptIn)])

      const asOutsider = (yield* detailFor(installer))?.schedule

      expect(asOutsider).toMatchObject({ on: false, optIns: [] })
      expect(asOutsider).not.toHaveProperty('nextRunAt')

      expect((yield* listedFor(installer)).find(loop => loop.id === loopId)?.schedule).toMatchObject({
        on: false,
        optIns: []
      })
      expect((yield* listedFor(turner)).find(loop => loop.id === loopId)?.schedule?.optIns).toEqual(asMember?.optIns)
    })
  )
})
