import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  KitmanDb,
  offeredScheduleId,
  ScheduleVersionStore,
  setOfferedSchedule,
  type PublishScheduleVersionInput
} from '@kitman/application'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  kitBundles,
  kits,
  kitVersions,
  members,
  organizations,
  repoBindings,
  scheduleVersions,
  teamMembers,
  teams,
  users,
  visionMeasures,
  visions
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { asc, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `loop-schedules-${createId()}`

const workspaceId = `${id}-workspace`

/** In the Workspace and the private Team. */
const ada = `${id}-ada`

/** In the Workspace only. */
const cy = `${id}-cy`

/** In no Workspace. */
const outsider = `${id}-outsider`

const web = { id: `${id}-web`, name: 'Web' }

const crew = { id: `${id}-crew`, name: 'Crew' }

const secret = { id: `${id}-secret`, name: 'Secret' }

const app = { id: `${id}-app`, name: 'acme/app' }

const docs = { id: `${id}-docs`, name: 'acme/docs' }

const tools = { id: `${id}-tools`, name: 'acme/tools' }

const mondays = { rule: { frequency: 'weekly' as const, daysOfWeek: [1], hour: 9, minute: 0 }, timezone: 'UTC' }

const mondaysRead = { ...mondays, ruleText: 'Every Monday at 09:00' }

const fridays = { rule: { ...mondays.rule, daysOfWeek: [5] }, timezone: 'UTC' }

const fridaysRead = { ...fridays, ruleText: 'Every Friday at 09:00' }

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

/** Sign-in stubbed: `Bearer <user id>` is that person, `Bearer tool:<user id>` their agent and `Bearer agent:<id>` an autonomous one. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: ({ headers }: { readonly headers: Headers }) => {
      const [, kind, name] = headers.get('authorization')?.match(/^Bearer (tool|agent):(.+)$/) ?? []

      return Promise.resolve(
        kind === undefined
          ? null
          : {
              agent: {
                id: `${kind}-${name}`,
                name: 'Tool',
                mode: kind === 'tool' ? 'delegated' : 'autonomous',
                capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
              },
              user: kind === 'tool' ? { id: name } : null
            }
      )
    }
  }
}

const started = Effect.runSync(
  Effect.cached(
    inApp(
      Effect.gen(function* () {
        const context = yield* Effect.context<never>()

        // SAFETY: the stub covers the auth calls the routes under test make.
        return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
      })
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

const statusOf = <A, E extends { readonly status?: number }>(call: Effect.Effect<A, E>) =>
  Effect.match(call, { onFailure: error => error.status, onSuccess: () => 200 })

/** The Loop's Schedules as its detail reads them, which must be what the Loops list reads. */
const schedulesOf = (loopId: string, reader = ada) =>
  Effect.gen(function* () {
    const detail = (yield* as(reader).showProgramLoop(workspaceId, loopId)).resolved?.schedules
    const listed = (yield* as(reader).listProgramLoops(workspaceId)).items.find(loop => loop.id === loopId)?.schedules

    expect(listed).toEqual(detail)

    return detail
  })

const publish = (
  input: Partial<PublishScheduleVersionInput> & Pick<PublishScheduleVersionInput, 'scheduleId' | 'loopId'>
) =>
  inApp(
    ScheduleVersionStore.use(store =>
      store.publish({
        workspaceId,
        teamId: web.id,
        ...mondays,
        misfirePolicy: 'fire_once',
        overlapPolicy: 'coalesce',
        maxCatchUp: 3,
        misfireGraceSeconds: 60,
        actor: { actorType: 'human', actorId: ada },
        ...input
      })
    )
  )

const versionsOf = (scheduleId: string) =>
  inApp(
    KitmanDb.use(db =>
      db
        .select()
        .from(scheduleVersions)
        .where(eq(scheduleVersions.scheduleId, scheduleId))
        .orderBy(asc(scheduleVersions.version))
    )
  )

/** A version no store writes any more: bound to no Loop, for a Team or for a measure. */
const publishUnbound = (scheduleId: string, unbound: { readonly teamId?: string; readonly name?: string }) =>
  inApp(
    KitmanDb.use(db =>
      db.insert(scheduleVersions).values({
        id: createId(),
        scheduleId,
        workspaceId,
        ...unbound,
        version: 1,
        status: 'published',
        timezone: mondays.timezone,
        ruleJson: mondays.rule,
        misfirePolicy: 'skip',
        overlapPolicy: 'skip',
        maxCatchUp: 0,
        definitionDigest: digestSha256(scheduleId, 'hex'),
        createdByActorType: 'human',
        createdByActorId: ada,
        createdAt: toDate(wallClockMillis()),
        publishedAt: toDate(wallClockMillis())
      })
    )
  )

const loop = (loopId: string, offer?: typeof mondays & { readonly scope?: 'team-repository' }) => ({
  id: `${id}-${loopId}`,
  title: loopId,
  input: { type: 'object' },
  output: {},
  agents: {},
  checkout: 'none',
  when: [],
  offers: [],
  capabilities: [],
  ...(offer === undefined ? undefined : { schedule: offer })
})

const patrol = loop('patrol', { ...mondays, scope: 'team-repository' })

const summary = loop('summary', mondays)

const plain = loop('plain')

/** Offers nothing, and was never turned on. */
const bare = loop('bare')

const changedToTeams = loop('changed-to-teams', { ...mondays, scope: 'team-repository' })

const changedToWorkspace = loop('changed-to-workspace', mondays)

/** The Workspace's Kit offers it for the Workspace, and Crew's own Kit for a Team and repository on Fridays. */
const overridden = loop('overridden', mondays)

const crewOnly = loop('crew-only', { ...fridays, scope: 'team-repository' })

const crewOnlyForWorkspace = loop('crew-only-for-workspace', fridays)

/** Crew's own Kit offers it for the Workspace too, on Fridays. */
const retimed = loop('retimed', mondays)

/** Crew's own Kit offers no Schedule for it. */
const silenced = loop('silenced', { ...mondays, scope: 'team-repository' })

const goneId = `${id}-gone`

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })

  for (const person of [ada, cy, outsider])
    yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })

  for (const person of [ada, cy])
    yield* db
      .insert(members)
      .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, role: 'member', createdAt: now })

  yield* seedTeam(db, { workspaceId, teamId: web.id, key: 'WEB', name: web.name })
  yield* seedTeam(db, { workspaceId, teamId: crew.id, key: 'CREW', name: crew.name })
  yield* seedTeam(db, { workspaceId, teamId: secret.id, key: 'SEC', name: secret.name })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, secret.id))
  yield* db.insert(teamMembers).values({ id: `${ada}-secret`, teamId: secret.id, userId: ada, createdAt: now })

  for (const [repository, team] of [
    [app, web],
    [docs, web],
    [tools, crew]
  ] as const)
    yield* db.insert(repoBindings).values({
      id: repository.id,
      workspaceId,
      teamId: team.id,
      provider: 'gitlab',
      host: 'gitlab.example.com',
      owner: 'acme',
      name: repository.name.replace('acme/', ''),
      defaultTargetBranch: 'main'
    })

  const deployKit = (
    kit: { readonly id: string; readonly name: string } & (
      | { readonly layer: 'workspace' }
      | { readonly layer: 'team'; readonly teamId: string }
    ),
    loops: readonly ReturnType<typeof loop>[]
  ) =>
    Effect.gen(function* () {
      const declarationsJson = { loops: [...loops], agents: {} }
      const bundle = Buffer.from(encodeJsonStringSync(declarationsJson))
      const bundleDigest = digestSha256(bundle, 'hex')

      yield* db.insert(kitBundles).values({ digest: bundleDigest, bundle })
      yield* db.insert(kits).values({ ...kit, workspaceId })
      yield* db.insert(kitVersions).values({
        id: `${kit.id}-1`,
        kitId: kit.id,
        number: 1,
        bundleDigest,
        declarationsJson,
        protocolVersion: 1,
        clean: true,
        deployedByActorType: 'human',
        deployedByActorId: ada,
        deployedForUserId: ada,
        deployedAt: now,
        status: 'current'
      })
    })

  yield* deployKit({ id: `${id}-kit`, name: 'acme', layer: 'workspace' }, [
    patrol,
    summary,
    plain,
    bare,
    changedToTeams,
    changedToWorkspace,
    overridden,
    retimed,
    silenced
  ])
  yield* deployKit({ id: `${id}-crew-kit`, name: 'crew', layer: 'team', teamId: crew.id }, [
    loop('overridden', { ...fridays, scope: 'team-repository' }),
    loop('retimed', fridays),
    loop('silenced'),
    crewOnly,
    crewOnlyForWorkspace
  ])
})

contract('Every Schedule of a Loop, read and switched over the API on Postgres', () => {
  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.live('an offered Schedule reads offered, then on with its Team and repository, then off', () =>
    Effect.gen(function* () {
      const offered = { source: 'offered', ...mondaysRead }
      const scope = { kind: 'team-repository', team: web, repository: app }

      const turn = (on: boolean, repository = app) =>
        as(ada).setLoopSchedule(workspaceId, patrol.id, { on, teamId: web.id, repoBindingId: repository.id })

      expect(yield* schedulesOf(patrol.id)).toEqual([
        { ...offered, state: 'offered', scope: { kind: 'team-repository' } }
      ])

      yield* turn(false, docs)
      expect(yield* schedulesOf(patrol.id)).toMatchObject([{ state: 'offered' }])

      expect((yield* turn(true)).resolved?.schedules).toEqual([{ ...offered, state: 'on', scope }])
      expect(yield* schedulesOf(patrol.id)).toEqual([{ ...offered, state: 'on', scope }])

      yield* turn(true, docs)
      yield* turn(false)
      expect(yield* schedulesOf(patrol.id)).toEqual([
        { ...offered, state: 'off', scope },
        { ...offered, state: 'on', scope: { ...scope, repository: docs } }
      ])
    })
  )

  it.live('an offered Schedule for the Workspace names no Team in any state', () =>
    Effect.gen(function* () {
      const entry = { source: 'offered', ...mondaysRead, scope: { kind: 'workspace' } }

      expect(yield* schedulesOf(summary.id)).toEqual([{ ...entry, state: 'offered' }])
      yield* as(ada).setLoopSchedule(workspaceId, summary.id, { on: true })
      expect(yield* schedulesOf(summary.id)).toEqual([{ ...entry, state: 'on' }])
      yield* as(ada).setLoopSchedule(workspaceId, summary.id, { on: false })
      expect(yield* schedulesOf(summary.id)).toEqual([{ ...entry, state: 'off' }])
    })
  )

  it.live('a Team Schedule appears on its Loop with its Team and turns off and on, changing nothing else', () =>
    Effect.gen(function* () {
      const scheduleId = `${id}-nightly`

      yield* publish({
        scheduleId,
        loopId: plain.id,
        name: 'Nightly',
        repoBindingId: app.id,
        input: { depth: 2 },
        inputSchemaRef: { kind: 'typebox_ref', name: 'Nightly' }
      })

      const entry = {
        source: 'team',
        scheduleId,
        name: 'Nightly',
        ...mondaysRead,
        scope: { kind: 'team', team: web, repository: app }
      }

      expect(yield* schedulesOf(plain.id)).toEqual([{ ...entry, state: 'on' }])

      expect(yield* as(cy).setScheduleVersionEnabled({ scheduleId, enabled: false })).toMatchObject({
        scheduleId,
        version: 2,
        status: 'disabled'
      })
      expect(yield* schedulesOf(plain.id)).toEqual([{ ...entry, state: 'off' }])

      yield* as(cy).setScheduleVersionEnabled({ scheduleId, enabled: false })
      yield* as(cy).setScheduleVersionEnabled({ scheduleId, enabled: true })
      expect(yield* schedulesOf(plain.id)).toEqual([{ ...entry, state: 'on' }])

      const definition = ({
        id: _id,
        version: _version,
        status: _status,
        definitionDigest: _digest,
        createdByActorId: _by,
        createdAt: _at,
        publishedAt: _published,
        ...rest
      }: typeof scheduleVersions.$inferSelect) => rest

      const [first, ...later] = yield* versionsOf(scheduleId)

      expect(later.map(row => [row.version, row.status, row.createdByActorId])).toEqual([
        [2, 'disabled', cy],
        [3, 'published', cy]
      ])

      for (const row of later) expect(definition(row)).toEqual(first && definition(first))
    })
  )

  it.live('a Schedule a person’s agent switches is that person’s, and an autonomous agent switches none', () =>
    Effect.gen(function* () {
      const scheduleId = `${id}-delegated`

      const switchAs = (caller: string, enabled: boolean) =>
        as(caller).setScheduleVersionEnabled({ scheduleId, enabled })

      yield* publish({ scheduleId, loopId: plain.id })
      yield* switchAs(`tool:${cy}`, false)
      yield* switchAs(`tool:${cy}`, true)

      const publishers = Effect.map(versionsOf(scheduleId), rows =>
        rows.map(row => [row.status, row.createdByActorType, row.createdByActorId])
      )

      const switched = [
        ['published', 'human', ada],
        ['disabled', 'human', cy],
        ['published', 'human', cy]
      ]

      expect(yield* publishers).toEqual(switched)
      expect(yield* Effect.flip(switchAs(`agent:${id}`, false))).toMatchObject({
        status: 403,
        responseMessage: expect.stringContaining('A person or their delegated agent')
      })
      expect(yield* publishers).toEqual(switched)
    })
  )

  it.live('only someone who may publish for its Team reads or switches a Schedule', () =>
    Effect.gen(function* () {
      const scheduleId = `${id}-secret-schedule`

      yield* publish({ scheduleId, loopId: plain.id, teamId: secret.id, name: 'Hidden' })

      const seen = (reader: string) =>
        Effect.map(schedulesOf(plain.id, reader), schedules =>
          schedules?.some(schedule => schedule.source === 'team' && schedule.scheduleId === scheduleId)
        )

      const turnOff = (person: string) => statusOf(as(person).setScheduleVersionEnabled({ scheduleId, enabled: false }))

      expect(yield* seen(cy)).toBe(false)
      expect(yield* turnOff(cy)).toBe(404)
      expect(yield* turnOff(outsider)).toBe(403)
      expect(yield* versionsOf(scheduleId)).toHaveLength(1)

      expect(yield* seen(ada)).toBe(true)
      expect(yield* turnOff(ada)).toBe(200)
      expect(yield* versionsOf(scheduleId)).toHaveLength(2)
    })
  )

  it.live('a Schedule is listed by its current version alone, and an archived one nowhere', () =>
    Effect.gen(function* () {
      const moved = `${id}-moved`
      const archived = `${id}-archived`

      const idsOn = (loopId: string) =>
        Effect.map(schedulesOf(loopId), schedules =>
          schedules?.flatMap(schedule => (schedule.source === 'team' ? [schedule.scheduleId] : []))
        )

      yield* publish({ scheduleId: moved, loopId: summary.id })
      yield* publish({ scheduleId: moved, loopId: plain.id })
      yield* publish({ scheduleId: archived, loopId: plain.id })
      yield* publish({ scheduleId: archived, loopId: plain.id, status: 'archived' })

      expect(yield* idsOn(summary.id)).toEqual([])
      expect(yield* idsOn(plain.id)).toContain(moved)
      expect(yield* idsOn(plain.id)).not.toContain(archived)
      expect(yield* statusOf(as(ada).setScheduleVersionEnabled({ scheduleId: archived, enabled: true }))).toBe(404)
      expect(yield* statusOf(as(ada).setScheduleVersionEnabled({ scheduleId: `${id}-none`, enabled: true }))).toBe(404)
    })
  )

  it.live('an opt-in its Loop no longer offers there stays listed while on, and turns off where it was turned on', () =>
    Effect.gen(function* () {
      const place = { teamId: web.id, repoBindingId: docs.id }
      const inTeam = { kind: 'team-repository', team: web, repository: docs }
      const inWorkspace = { kind: 'workspace' }

      const offeredOn = (loopId: string) =>
        Effect.map(schedulesOf(loopId), schedules =>
          schedules?.flatMap(({ source, state, scope }) => (source === 'offered' ? [{ state, scope }] : []))
        )

      const optIn = (loopId: string, at: { readonly teamId?: string; readonly repoBindingId?: string }) =>
        inApp(
          KitmanDb.use(db =>
            db.transaction(tx =>
              setOfferedSchedule(tx, {
                workspaceId,
                loopId,
                offer: { ...mondays, scope: at.teamId === undefined ? 'workspace' : 'team-repository' },
                on: true,
                userId: ada,
                ...at
              })
            )
          )
        )

      for (const { loopId, at, scope, stillOffered } of [
        { loopId: plain.id, at: {}, scope: inWorkspace, stillOffered: [] },
        { loopId: plain.id, at: place, scope: inTeam, stillOffered: [] },
        {
          loopId: changedToTeams.id,
          at: {},
          scope: inWorkspace,
          stillOffered: [{ state: 'offered', scope: { kind: 'team-repository' } }]
        },
        {
          loopId: changedToWorkspace.id,
          at: place,
          scope: inTeam,
          stillOffered: [{ state: 'offered', scope: inWorkspace }]
        }
      ]) {
        yield* optIn(loopId, at)
        expect(yield* offeredOn(loopId)).toEqual([{ state: 'on', scope }, ...stillOffered])
        expect(yield* statusOf(as(ada).setLoopSchedule(workspaceId, loopId, { on: true, ...at }))).toBe(400)

        yield* as(ada).setLoopSchedule(workspaceId, loopId, { on: false, ...at })
        expect(yield* offeredOn(loopId)).toEqual(stillOffered)
        expect((yield* versionsOf(offeredScheduleId(workspaceId, loopId, at))).at(-1)?.status).toBe('disabled')
      }

      expect(yield* statusOf(as(ada).setLoopSchedule(workspaceId, bare.id, { on: false }))).toBe(400)
    })
  )

  it.live('an offered Schedule’s opt-in switches only with the Loop’s own switch', () =>
    Effect.gen(function* () {
      const place = { teamId: web.id, repoBindingId: docs.id }
      const scheduleId = offeredScheduleId(workspaceId, patrol.id, place)

      yield* as(ada).setLoopSchedule(workspaceId, patrol.id, { on: false, ...place })
      const before = yield* versionsOf(scheduleId)

      expect(yield* statusOf(as(ada).setScheduleVersionEnabled({ scheduleId, enabled: true }))).toBe(400)
      expect(yield* versionsOf(scheduleId)).toEqual(before)
    })
  )

  it.live('Schedules bound to no Loop are listed apart from every Loop, each only to who may read its owner', () =>
    Effect.gen(function* () {
      const legacy = `${id}-legacy`
      const hidden = `${id}-hidden-legacy`
      const bound = `${id}-bound-since`
      const orphan = `${id}-orphan`
      const recording = `${id}-recording`
      const visionId = `${id}-vision`
      const measureId = `${id}-measure`

      yield* publishUnbound(legacy, { teamId: web.id, name: 'Old sweep' })
      yield* publishUnbound(hidden, { teamId: secret.id })
      yield* publishUnbound(bound, { teamId: web.id })
      yield* publish({ scheduleId: bound, loopId: plain.id })
      yield* publishUnbound(orphan, {})
      yield* publishUnbound(recording, {})
      yield* inApp(
        KitmanDb.use(db =>
          Effect.andThen(
            db.insert(visions).values({ id: visionId, workspaceId, name: 'Calm', status: 'active' }),
            db.insert(visionMeasures).values({
              id: measureId,
              visionId,
              name: 'Open bugs',
              unit: 'bugs',
              direction: 'down',
              target: 0,
              source: 'open_bugs',
              recordScheduleId: recording
            })
          )
        )
      )

      const unbound = (reader: string) => Effect.map(as(reader).listUnboundSchedules(workspaceId), list => list.items)

      const recorded = {
        scheduleId: recording,
        name: 'Open bugs',
        measure: { id: measureId, visionId },
        ...mondaysRead,
        state: 'on'
      }

      const swept = { scheduleId: legacy, name: 'Old sweep', team: web, ...mondaysRead, state: 'on' }

      expect(yield* unbound(cy)).toEqual([recorded, swept])
      expect(yield* unbound(ada)).toEqual([
        recorded,
        { scheduleId: hidden, team: secret, ...mondaysRead, state: 'on' },
        swept
      ])
      expect(yield* statusOf(as(outsider).listUnboundSchedules(workspaceId))).toBe(403)

      const onLoops = (yield* as(ada).listProgramLoops(workspaceId)).items.flatMap(listed => listed.schedules)

      for (const scheduleId of [legacy, hidden, recording])
        expect(encodeJsonStringSync(onLoops)).not.toContain(scheduleId)

      yield* as(ada).setScheduleVersionEnabled({ scheduleId: legacy, enabled: false })
      expect(yield* unbound(cy)).toEqual([recorded, { ...swept, state: 'off' }])

      expect(yield* statusOf(as(ada).setScheduleVersionEnabled({ scheduleId: recording, enabled: false }))).toBe(400)

      yield* inApp(
        KitmanDb.use(db => db.update(visions).set({ visibility: 'private' }).where(eq(visions.id, visionId)))
      )
      expect((yield* unbound(cy)).map(schedule => schedule.scheduleId)).toEqual([legacy])
    })
  )

  it.live('a Schedule a Team’s own Kit offers switches as that Team reads it', () =>
    Effect.gen(function* () {
      const place = { teamId: crew.id, repoBindingId: tools.id }
      const offered = { source: 'offered', ...fridaysRead }
      const scope = { kind: 'team-repository', team: crew, repository: tools }

      for (const { id: loopId } of [crewOnly, overridden]) {
        const read = Effect.map(
          as(ada).showProgramLoop(workspaceId, loopId, { teamId: crew.id }),
          detail => detail.resolved?.schedules
        )

        const turn = (on: boolean) =>
          Effect.map(
            as(ada).setLoopSchedule(workspaceId, loopId, { on, ...place }),
            detail => detail.resolved?.schedules
          )

        expect(yield* read).toEqual([{ ...offered, state: 'offered', scope: { kind: 'team-repository' } }])

        for (const [on, state] of [
          [true, 'on'],
          [false, 'off']
        ] as const) {
          expect(yield* turn(on)).toEqual([{ ...offered, state, scope }])
          expect(yield* read).toEqual([{ ...offered, state, scope }])
        }
      }

      const elsewhere = { on: true, teamId: web.id, repoBindingId: docs.id }

      expect(yield* statusOf(as(ada).setLoopSchedule(workspaceId, crewOnly.id, elsewhere))).toBe(400)
      expect(yield* statusOf(as(ada).setLoopSchedule(workspaceId, overridden.id, elsewhere))).toBe(400)
    })
  )

  it.live('a Schedule for the Workspace is offered only as the Workspace’s own Kit offers it', () =>
    Effect.gen(function* () {
      const readByCrew = (loopId: string) =>
        Effect.gen(function* () {
          const detail = (yield* as(ada).showProgramLoop(workspaceId, loopId, { teamId: crew.id })).resolved

          const listed = (yield* as(ada).listProgramLoops(workspaceId, { teamId: crew.id })).items.find(
            item => item.id === loopId
          )

          expect(listed?.schedules).toEqual(detail?.schedules)
          expect(listed?.schedule).toEqual(detail?.schedule)

          return { schedule: detail?.schedule, schedules: detail?.schedules }
        })

      expect(yield* readByCrew(crewOnlyForWorkspace.id)).toEqual({ schedule: undefined, schedules: [] })

      const entry = { source: 'offered', ...mondaysRead, scope: { kind: 'workspace' } }

      expect((yield* readByCrew(retimed.id)).schedules).toEqual([{ ...entry, state: 'offered' }])

      for (const [on, state] of [
        [true, 'on'],
        [false, 'off']
      ] as const) {
        yield* as(ada).setLoopSchedule(workspaceId, retimed.id, { on })
        expect(yield* readByCrew(retimed.id)).toMatchObject({
          schedule: { ...mondays, on },
          schedules: [{ ...entry, state }]
        })
      }
    })
  )

  it.live('an opt-in turned off is listed while its own Team’s Loop still offers it', () =>
    Effect.gen(function* () {
      const inCrew = { teamId: crew.id, repoBindingId: tools.id }
      const inWeb = { teamId: web.id, repoBindingId: app.id }

      for (const place of [inCrew, inWeb])
        yield* inApp(
          KitmanDb.use(db =>
            db.transaction(tx =>
              setOfferedSchedule(tx, {
                workspaceId,
                loopId: silenced.id,
                offer: { ...mondays, scope: 'team-repository' },
                on: true,
                userId: ada,
                ...place
              })
            )
          )
        )

      const states = Effect.map(schedulesOf(silenced.id), schedules =>
        schedules?.map(({ state, scope }) => [scope.kind === 'workspace' ? undefined : scope.team?.name, state])
      )

      expect(yield* states).toEqual([
        ['Crew', 'on'],
        ['Web', 'on']
      ])

      for (const place of [inCrew, inWeb])
        yield* as(ada).setLoopSchedule(workspaceId, silenced.id, { on: false, ...place })

      expect(yield* states).toEqual([['Web', 'off']])
      expect(yield* statusOf(as(ada).setLoopSchedule(workspaceId, silenced.id, { on: true, ...inCrew }))).toBe(400)
      expect(yield* statusOf(as(ada).setLoopSchedule(workspaceId, silenced.id, { on: true, ...inWeb }))).toBe(200)
    })
  )

  it.live('a Schedule whose Loop its Team no longer has is listed with the unbound ones, and still turns off', () =>
    Effect.gen(function* () {
      const nightly = `${id}-gone-nightly`
      const hidden = `${id}-gone-hidden`
      const archived = `${id}-gone-archived`
      const crews = `${id}-crews`
      const notCrews = `${id}-not-crews`
      const place = { teamId: web.id, repoBindingId: docs.id }

      yield* publish({ scheduleId: nightly, loopId: goneId, name: 'Nightly', repoBindingId: app.id })
      yield* publish({ scheduleId: hidden, loopId: goneId, teamId: secret.id })
      yield* publish({ scheduleId: archived, loopId: goneId })
      yield* publish({ scheduleId: archived, loopId: goneId, status: 'archived' })
      yield* publish({ scheduleId: crews, loopId: crewOnly.id, teamId: crew.id })
      yield* publish({ scheduleId: notCrews, loopId: crewOnly.id })

      for (const at of [{}, place])
        yield* inApp(
          KitmanDb.use(db =>
            db.transaction(tx =>
              setOfferedSchedule(tx, {
                workspaceId,
                loopId: goneId,
                offer: { ...mondays, scope: 'teamId' in at ? 'team-repository' : 'workspace' },
                on: true,
                userId: ada,
                ...at
              })
            )
          )
        )

      const missing = (reader: string) =>
        Effect.map(as(reader).listUnboundSchedules(workspaceId), list =>
          list.items.filter(schedule => schedule.loopId !== undefined)
        )

      const inWorkspace = {
        scheduleId: offeredScheduleId(workspaceId, goneId),
        loopId: goneId,
        offered: true,
        ...mondaysRead,
        state: 'on'
      }

      const inTeam = {
        ...inWorkspace,
        scheduleId: offeredScheduleId(workspaceId, goneId, place),
        team: web,
        repository: docs
      }

      const nightlyRead = {
        scheduleId: nightly,
        name: 'Nightly',
        team: web,
        repository: app,
        loopId: goneId,
        ...mondaysRead,
        state: 'on'
      }

      const strayed = { scheduleId: notCrews, team: web, loopId: crewOnly.id, ...mondaysRead, state: 'on' }
      const hiddenRead = { scheduleId: hidden, team: secret, loopId: goneId, ...mondaysRead, state: 'on' }

      const onCrewOnly = (yield* as(ada).showProgramLoop(workspaceId, crewOnly.id, { teamId: crew.id })).resolved
        ?.schedules

      expect(onCrewOnly?.flatMap(schedule => (schedule.source === 'team' ? [schedule.scheduleId] : []))).toEqual([
        crews
      ])

      expect(yield* missing(cy)).toEqual([inWorkspace, strayed, nightlyRead, inTeam])
      expect(yield* missing(ada)).toEqual([inWorkspace, hiddenRead, strayed, nightlyRead, inTeam])

      yield* as(ada).setScheduleVersionEnabled({ scheduleId: nightly, enabled: false })
      yield* as(ada).setLoopSchedule(workspaceId, goneId, { on: false })
      yield* as(ada).setLoopSchedule(workspaceId, goneId, { on: false, ...place })

      expect(yield* missing(cy)).toEqual([strayed, { ...nightlyRead, state: 'off' }])
    })
  )
})
