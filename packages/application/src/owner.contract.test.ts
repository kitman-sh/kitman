import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  auditEvents,
  decisions,
  memories,
  organizations,
  repoBindings,
  secrets,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { Owners, OwnersLive, type OwnedRef, type OwnerActor } from './owner'
import { SecretKeyring, secretKeyringFrom } from './secret-keyring'
import { newTestKey } from './secret-keyring.fixture'
import { secretContext, SecretStore, SecretStoreLive } from './secret.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `owner-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const webTeam = `${id}-web`

const elsewhereTeam = `${id}-elsewhere`

/** An admin of the Workspace and a member of the Web Team. */
const ada: OwnerActor = { actorType: 'human', actorId: `${id}-ada`, userId: `${id}-ada`, workspaceRole: 'admin' }

/** A member of the Workspace and of the Web Team, not an admin. */
const bob: OwnerActor = { actorType: 'human', actorId: `${id}-bob`, userId: `${id}-bob`, workspaceRole: 'member' }

/** A member of the Workspace in no Team. */
const cy: OwnerActor = { actorType: 'human', actorId: `${id}-cy`, userId: `${id}-cy`, workspaceRole: 'member' }

const value = `value-${createId()}`

const repository = `${id}-repo`

const memory = `${id}-memory`

const taskMemory = `${id}-task-memory`

const decision = `${id}-decision`

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  for (const workspace of [workspaceId, `${id}-other`])
    yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: now })

  yield* db.insert(teams).values([
    { id: webTeam, organizationId: workspaceId, name: 'Web', createdAt: now },
    { id: elsewhereTeam, organizationId: `${id}-other`, name: 'Elsewhere', createdAt: now }
  ])

  for (const person of [ada, bob, cy])
    yield* db
      .insert(users)
      .values({ id: person.actorId, name: person.actorId, email: `${person.actorId}@example.test` })

  yield* db.insert(teamMembers).values([
    { id: `${id}-ada-web`, teamId: webTeam, userId: ada.actorId, createdAt: now },
    { id: `${id}-bob-web`, teamId: webTeam, userId: bob.actorId, createdAt: now }
  ])
  yield* db.insert(repoBindings).values({
    id: repository,
    workspaceId,
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    name: 'web',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })

  const authored = { status: 'accepted', createdByActorType: 'human', createdByActorId: ada.actorId } as const

  yield* db.insert(memories).values([
    {
      id: memory,
      workspaceId,
      scopeType: 'workspace',
      scopeId: workspaceId,
      content: 'Ship on Tuesdays.',
      ...authored
    },
    { id: taskMemory, workspaceId, scopeType: 'task', scopeId: `${id}-task`, content: 'Asked twice.', ...authored }
  ])
  yield* db.insert(decisions).values({
    id: decision,
    workspaceId,
    scopeType: 'workspace',
    scopeId: workspaceId,
    title: 'One deploy train',
    decision: 'Deploy once a day.',
    rationale: 'Fewer surprises.',
    approvedByActorType: 'human',
    approvedByActorId: ada.actorId
  })
})

contract('Moving between the Workspace and a Team on Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const dependencies = Layer.merge(database, secretKeyringFrom(Redacted.make(newTestKey)))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(dependencies, Layer.provide(Layer.merge(OwnersLive, SecretStoreLive), dependencies))
  )

  const run = <A, E>(effect: Effect.Effect<A, E, Owners | SecretStore | SecretKeyring | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const move = (ref: OwnedRef, team: string | null, actor: OwnerActor = ada) =>
    run(Owners.use(owners => owners.move({ workspaceId, ref, team, actor })))

  const refusal = (ref: OwnedRef, team: string | null, actor: OwnerActor = ada) =>
    run(Effect.flip(Owners.use(owners => owners.move({ workspaceId, ref, team, actor })))).pipe(
      Effect.map(error => (error instanceof ApplicationError ? error.code : error.message))
    )

  /** Who owns each resource now, as its own table records it. */
  const owners = run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const [repo] = yield* db.select().from(repoBindings).where(eq(repoBindings.id, repository))
      const [remembered] = yield* db.select().from(memories).where(eq(memories.id, memory))
      const [decided] = yield* db.select().from(decisions).where(eq(decisions.id, decision))
      const kept = yield* db.select().from(secrets).where(eq(secrets.workspaceId, workspaceId))

      return {
        repository: repo?.teamId,
        memory: [remembered?.scopeType, remembered?.scopeId],
        decision: [decided?.scopeType, decided?.scopeId],
        secrets: kept.map(row => [row.name, row.teamId])
      }
    })
  )

  /** The Secret's value, opened as the Secret its owner now holds. */
  const opened = (team: string | null) =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const [row] = yield* db.select().from(secrets).where(eq(secrets.workspaceId, workspaceId))

        if (row === undefined) return yield* Effect.die('no Secret')

        return Redacted.value(
          yield* (yield* SecretKeyring).open(
            row,
            secretContext({ workspaceId, teamId: team, name: 'TOKEN', deployRepoBindingId: null, deployTarget: null })
          )
        )
      })
    )

  beforeAll(() =>
    runtime.runPromise(
      Effect.andThen(
        seed,
        SecretStore.use(store => store.set({ workspaceId, name: 'TOKEN', value: Redacted.make(value), actor: ada }))
      )
    )
  )

  afterAll(() =>
    runtime
      .runPromise(KitmanDb.use(db => db.delete(secrets).where(eq(secrets.workspaceId, workspaceId))))
      .then(() => runtime.dispose())
  )

  const everyKind: readonly OwnedRef[] = [
    { kind: 'repository', id: repository },
    { kind: 'memory', id: memory },
    { kind: 'decision', id: decision },
    { kind: 'secret', name: 'TOKEN' }
  ]

  it.live('moves each kind from the Workspace to a Team and back, reading it under its new owner, audited', () =>
    Effect.gen(function* () {
      for (const ref of everyKind) yield* move(ref, webTeam)

      expect(yield* owners).toEqual({
        repository: webTeam,
        memory: ['team', webTeam],
        decision: ['team', webTeam],
        secrets: [['TOKEN', webTeam]]
      })
      expect(yield* opened(webTeam)).toBe(value)

      for (const ref of everyKind) yield* move(ref.kind === 'secret' ? { ...ref, team: webTeam } : ref, null)

      expect(yield* owners).toEqual({
        repository: null,
        memory: ['workspace', workspaceId],
        decision: ['workspace', workspaceId],
        secrets: [['TOKEN', null]]
      })
      expect(yield* opened(null)).toBe(value)

      const audited = yield* run(
        KitmanDb.use(db =>
          db
            .select({ action: auditEvents.action, metadata: auditEvents.metadataJson })
            .from(auditEvents)
            .where(and(eq(auditEvents.workspaceId, workspaceId), inArray(auditEvents.action, ['owner.changed'])))
        )
      )

      expect(audited).toHaveLength(8)
      expect(audited.map(row => row.metadata)).toEqual(
        expect.arrayContaining([
          { kind: 'repository', from: null, to: webTeam },
          { kind: 'secret', name: 'TOKEN', from: webTeam, to: null }
        ])
      )
    })
  )

  it.live(
    'refuses a person outside the target Team, a Team outside the Workspace, and a member moving a Workspace Secret',
    () =>
      Effect.gen(function* () {
        expect(yield* refusal({ kind: 'repository', id: repository }, webTeam, cy)).toBe('forbidden')
        expect(yield* refusal({ kind: 'memory', id: memory }, elsewhereTeam)).toBe('team_not_found')
        expect(yield* refusal({ kind: 'secret', name: 'TOKEN' }, webTeam, bob)).toBe('forbidden')

        yield* move({ kind: 'secret', name: 'TOKEN' }, webTeam)

        expect(yield* refusal({ kind: 'secret', name: 'TOKEN', team: webTeam }, null, bob)).toBe('forbidden')
        expect(yield* owners).toMatchObject({ repository: null, memory: ['workspace', workspaceId] })
        expect((yield* owners).secrets).toEqual([['TOKEN', webTeam]])

        yield* move({ kind: 'secret', name: 'TOKEN', team: webTeam }, null)
      })
  )

  it.live("does not find a private Team's repository for someone outside the Team, whatever their Workspace role", () =>
    Effect.gen(function* () {
      const hiddenTeam = `${id}-hidden`
      const hiddenRepository = `${id}-hidden-repo`

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())

          yield* db.insert(teams).values({
            id: hiddenTeam,
            organizationId: workspaceId,
            name: 'Hidden',
            visibility: 'private',
            createdAt: now
          })
          yield* db
            .insert(teamMembers)
            .values({ id: `${id}-bob-hidden`, teamId: hiddenTeam, userId: bob.actorId, createdAt: now })
          yield* db.insert(repoBindings).values({
            id: hiddenRepository,
            workspaceId,
            teamId: hiddenTeam,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            name: 'hidden',
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })
        })
      )

      expect(yield* refusal({ kind: 'repository', id: hiddenRepository }, null, ada)).toBe('not_found')
      expect(yield* refusal({ kind: 'repository', id: hiddenRepository }, null, bob)).toBe('forbidden')
      expect(
        yield* move({ kind: 'repository', id: hiddenRepository }, null, { ...bob, workspaceRole: 'admin' })
      ).toMatchObject({ team: null })
    })
  )

  it.live(
    "moves a Deploy Target's Secret for an owner or admin only, beside one of the same name without a target",
    () =>
      Effect.gen(function* () {
        const deployTarget = { repoBindingId: repository, target: 'npm' }
        const marked = { kind: 'secret' as const, name: 'TOKEN', team: webTeam, deployTarget }

        yield* run(
          SecretStore.use(store =>
            store.set({
              workspaceId,
              teamId: webTeam,
              name: 'TOKEN',
              value: Redacted.make('npm'),
              actor: ada,
              deployTarget
            })
          )
        )

        expect(yield* refusal(marked, null, bob)).toBe('forbidden')
        yield* move(marked, null)

        const listed = yield* run(SecretStore.use(store => store.list({ workspaceId })))

        expect(listed.map(secret => [secret.scope, secret.deployTarget?.target])).toEqual(
          expect.arrayContaining([
            ['workspace', undefined],
            ['workspace', 'npm']
          ])
        )
        yield* run(SecretStore.use(store => store.remove({ workspaceId, name: 'TOKEN', actor: ada, deployTarget })))
      })
  )

  it.live('refuses a Memory about a Task, and a Secret onto a name its new owner already holds', () =>
    Effect.gen(function* () {
      expect(yield* refusal({ kind: 'memory', id: taskMemory }, webTeam)).toBe('not_owned')

      yield* run(
        SecretStore.use(store =>
          store.set({ workspaceId, teamId: webTeam, name: 'TOKEN', value: Redacted.make('other'), actor: ada })
        )
      )

      expect(yield* refusal({ kind: 'secret', name: 'TOKEN' }, webTeam)).toBe('owner_taken')
    })
  )
})
