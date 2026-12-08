import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { ScheduleDeclaration } from '@kitman/core/kit-declarations'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, scheduleVersions, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { seedTeam } from '@kitman/db/test-tasks'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { KitStore, KitStoreLive } from './kit.store'
import { ScheduleVersionStore, ScheduleVersionStoreLive } from './schedule-version.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kit-schedules-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const teamKey = 'WEB'

const ownerId = `${id}-owner`

const editorId = `${id}-editor`

const loopId = `${id}-nightly`

const nightly = (name: string): ScheduleDeclaration => ({
  name,
  loop: loopId,
  input: { scope: 'all' },
  rule: { frequency: 'daily', hour: 2, minute: 0 },
  timezone: 'UTC'
})

const loop = {
  id: loopId,
  title: 'Nightly',
  input: { type: 'object' },
  output: {},
  agents: {},
  checkout: 'none',
  when: [],
  offers: [],
  capabilities: []
}

const owner = { actorType: 'human' as const, actorId: ownerId, userId: ownerId, workspaceRole: 'owner' }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId, key: teamKey, name: 'Web' })

  for (const userId of [ownerId, editorId]) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
    yield* db.insert(members).values({ id: `${userId}-member`, organizationId: workspaceId, userId, createdAt: now })
  }
})

contract('Kit-owned Schedules against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      KitStoreLive.pipe(Layer.provide(database)),
      ScheduleVersionStoreLive.pipe(Layer.provide(database))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | KitStore | ScheduleVersionStore>) =>
    Effect.promise(() => runtime.runPromise(effect))

  /** Plans, then deploys, a version of `name` declaring `schedules`, in the Team unless `workspace`. */
  const deployed = (
    name: string,
    schedules: Readonly<Record<string, ScheduleDeclaration>>,
    workspace = false,
    loops: readonly (typeof loop)[] = []
  ) =>
    Effect.gen(function* () {
      const store = yield* KitStore
      const bytes = crypto.getRandomValues(new Uint8Array(32))
      const digest = digestSha256(bytes, 'hex')
      yield* store.uploadBundle({ bundle: bytes, digest })

      const request = {
        workspaceId,
        ...(workspace ? undefined : { teamId }),
        name,
        digest,
        declarations: { loops, agents: {}, schedules },
        protocolVersion: 1,
        provenance: { clean: true }
      }

      const plan = yield* store.plan(request)
      yield* store.deploy({ ...request, expectedVersion: plan.currentVersion, actor: owner })

      return plan
    })

  const deploy = (name: string, schedules: Readonly<Record<string, ScheduleDeclaration>>, workspace = false) =>
    run(deployed(name, schedules, workspace))

  /** A Schedule made in the web, as the publish route makes it. */
  const webSchedule = (scheduleId: string, name: string, actorId = editorId) =>
    run(
      ScheduleVersionStore.use(store =>
        store.publish({
          scheduleId,
          name,
          workspaceId,
          teamId,
          loopId,
          timezone: 'UTC',
          rule: { frequency: 'daily', hour: 2, minute: 0 },
          misfirePolicy: 'skip',
          overlapPolicy: 'skip',
          maxCatchUp: 5,
          input: { scope: 'all' },
          actor: { actorType: 'human', actorId }
        })
      )
    )

  const versions = (scheduleId: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select()
          .from(scheduleVersions)
          .where(eq(scheduleVersions.scheduleId, scheduleId))
          .orderBy(asc(scheduleVersions.version))
      )
    )

  const show = (name: string, workspace = false) =>
    run(KitStore.use(store => store.show({ workspaceId, ...(workspace ? undefined : { teamId }), name })))

  const ownedId = (name: string, key: string, workspace = false) =>
    Effect.map(show(name, workspace), shown => shown.schedules.find(record => record.key === key)?.id ?? '')

  beforeAll(() => runtime.runPromise(Effect.andThen(seed, deployed(`@acme/library-${id}`, {}, true, [loop]))))

  afterAll(() => runtime.dispose())

  it.live('a first deploy adopts the web-made Schedule of the same name instead of making another', () =>
    Effect.gen(function* () {
      const adoptable = `adoptable-${createId()}`
      yield* webSchedule(adoptable, 'Adopt me')

      const plan = yield* deploy(`@acme/adopts-${createId()}`, { nightly: nightly('Adopt me') })

      expect(plan.schedules).toEqual({
        created: [],
        changed: [],
        removed: [],
        adopted: [{ key: 'nightly', id: adoptable }]
      })
      expect((yield* versions(adoptable)).map(version => version.status)).toEqual(['published'])
    })
  )

  it.live('a later deploy over a stored version that no longer decodes adopts no web-made Schedule', () =>
    Effect.gen(function* () {
      const name = `@acme/undecodable-${createId()}`
      yield* deploy(name, {})
      yield* run(
        KitmanDb.use(db =>
          db.execute(
            sql`UPDATE kit_versions SET declarations_json = '{"loops": "renamed"}'::jsonb
              WHERE kit_id IN (SELECT id FROM kits WHERE name = ${name} AND workspace_id = ${workspaceId})`
          )
        )
      )

      const outsider = `outsider-${createId()}`
      yield* webSchedule(outsider, 'Not adopted')

      const plan = yield* deploy(name, { nightly: nightly('Not adopted') })

      expect(plan.schedules).toEqual({ created: ['nightly'], changed: [], removed: [], adopted: [] })
      expect((yield* versions(outsider)).map(version => version.status)).toEqual(['published'])
    })
  )

  it.live('shows a web edit as drift, with who made it and when, and the next deploy resets it', () =>
    Effect.gen(function* () {
      const name = `@acme/drifts-${createId()}`
      yield* deploy(name, { nightly: nightly('Drifting') })
      const scheduleId = yield* ownedId(name, 'nightly')

      const edited = yield* run(
        ScheduleVersionStore.use(store =>
          store.publish({
            scheduleId,
            name: 'Renamed in the web',
            workspaceId,
            teamId,
            loopId,
            timezone: 'UTC',
            rule: { frequency: 'daily', hour: 2, minute: 0 },
            misfirePolicy: 'skip',
            overlapPolicy: 'skip',
            maxCatchUp: 5,
            input: { scope: 'all' },
            actor: { actorType: 'human', actorId: editorId }
          })
        )
      )

      const drift = {
        kind: 'schedule',
        key: 'nightly',
        field: 'name',
        declared: 'Drifting',
        live: 'Renamed in the web',
        changedBy: { actorType: 'human', actorId: editorId },
        changedAt: edited.createdAt
      }

      expect((yield* show(name)).drift).toEqual([drift])

      const plan = yield* deploy(name, { nightly: nightly('Drifting') })

      expect(plan.drift).toEqual([drift])
      expect(plan.schedules).toEqual({ created: [], changed: [], removed: [], adopted: [] })
      expect((yield* versions(scheduleId)).at(-1)).toMatchObject({ name: 'Drifting', status: 'published' })
      expect((yield* show(name)).drift).toEqual([])
    })
  )

  it.live('deletes the Schedule of a dropped declaration, and never touches one made outside any Kit', () =>
    Effect.gen(function* () {
      const name = `@acme/removes-${createId()}`
      const outsider = `outsider-${createId()}`
      yield* webSchedule(outsider, 'Made in the web')
      yield* deploy(name, { nightly: nightly('Dropped'), kept: nightly('Kept') })
      const dropped = yield* ownedId(name, 'nightly')

      const plan = yield* deploy(name, { kept: nightly('Kept') })

      expect(plan.schedules.removed).toEqual(['nightly'])
      expect((yield* versions(dropped)).at(-1)?.status).toBe('archived')
      expect((yield* show(name)).schedules.map(record => record.key)).toEqual(['kept'])
      expect((yield* versions(outsider)).map(version => [version.version, version.status, version.name])).toEqual([
        [1, 'published', 'Made in the web']
      ])
    })
  )

  it.live('a Workspace Kit puts each Schedule in the Team it names, and removing it removes its Schedules', () =>
    Effect.gen(function* () {
      const name = `@acme/workspace-${createId()}`
      yield* deploy(name, { nightly: { ...nightly('Workspace nightly'), team: teamKey } }, true)
      const scheduleId = yield* ownedId(name, 'nightly', true)

      expect((yield* versions(scheduleId)).at(-1)).toMatchObject({ teamId, status: 'published' })

      yield* run(KitStore.use(store => store.remove({ workspaceId, name, actor: owner })))

      expect((yield* versions(scheduleId)).at(-1)?.status).toBe('archived')
    })
  )

  it.live("warns when a deploy removes an Agent another Kit's Loop still names", () =>
    Effect.gen(function* () {
      const reviewer = `${id}-reviewer`
      const agents = `@acme/agents-${createId()}`
      const reviews = `@acme/reviews-${createId()}`

      const deployDeclaring = (name: string, declarations: JsonObject, workspace: boolean) =>
        run(
          Effect.gen(function* () {
            const store = yield* KitStore
            const bytes = crypto.getRandomValues(new Uint8Array(32))
            const digest = digestSha256(bytes, 'hex')
            yield* store.uploadBundle({ bundle: bytes, digest })

            const request = {
              workspaceId,
              ...(workspace ? undefined : { teamId }),
              name,
              digest,
              declarations: { loops: [], agents: {}, ...declarations },
              protocolVersion: 1,
              provenance: { clean: true }
            }

            const plan = yield* store.plan(request)
            yield* store.deploy({ ...request, expectedVersion: plan.currentVersion, actor: owner })

            return plan
          })
        )

      yield* deployDeclaring(agents, { agents: { [reviewer]: { harness: 'pi' } } }, true)
      yield* deployDeclaring(reviews, { loops: [{ ...loop, id: `${id}-review`, agents: { reviewer } }] }, false)

      const plan = yield* run(
        KitStore.use(store =>
          store.plan({
            workspaceId,
            name: agents,
            digest: 'unused',
            declarations: { loops: [], agents: {} },
            protocolVersion: 1,
            provenance: { clean: true }
          })
        )
      )

      expect(plan.warnings).toEqual([
        { kind: 'still_named', resource: 'agent', id: reviewer, record: `Loop "${id}-review" of ${reviews}` }
      ])
    })
  )

  it.live("lists a Team's live Schedules, each Kit-owned one with its Kit", () =>
    Effect.gen(function* () {
      const name = `@acme/listed-${createId()}`
      const loose = `loose-${createId()}`

      yield* deploy(name, { listed: { name: 'Listed', loop: loopId, cron: '*/15 * * * *', timezone: 'UTC' } })
      yield* webSchedule(loose, `Loose ${loose}`)

      const listed = yield* run(ScheduleVersionStore.use(store => store.listTeam({ workspaceId, teamId })))
      const owned = yield* ownedId(name, 'listed')

      expect(listed.find(version => version.scheduleId === owned)).toMatchObject({
        name: 'Listed',
        kit: name,
        rule: { cron: '*/15 * * * *' }
      })
      expect(listed.find(version => version.scheduleId === loose)).not.toHaveProperty('kit')
    })
  )
})
