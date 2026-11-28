import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, teams, repoBindings } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { DeployBindingStore, DeployBindingStoreLive } from './deploy-binding.store'
import { ApplicationError } from './errors'
import { KitStore, KitStoreLive } from './kit.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `deploy-binding-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const repoBindingId = `${id}-repo`

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: `${id}-team`, organizationId: workspaceId, name: id, createdAt: now, updatedAt: now })
  yield* db.insert(repoBindings).values({
    id: repoBindingId,
    workspaceId,
    teamId: `${id}-team`,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'acme',
    name: 'platform',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })
})

contract('Deploy Bindings against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(Layer.merge(DeployBindingStoreLive, KitStoreLive), KitmanDbLive.pipe(Layer.provide(client)))
  )

  const run = <A, E>(effect: Effect.Effect<A, E, DeployBindingStore | KitStore | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() =>
    runtime
      .runPromise(KitmanDb.use(db => db.delete(organizations).where(eq(organizations.id, workspaceId))))
      .finally(() => runtime.dispose())
  )

  it.live('binds a branch once, offers it as a candidate with its repository, and removes it', () =>
    Effect.gen(function* () {
      const input = { workspaceId, repoBindingId, branch: 'main', kitName: 'relay', createdByUserId: 'user-admin' }
      const made = yield* run(DeployBindingStore.use(store => store.create(input)))

      expect(made).toMatchObject({ repository: 'acme/platform', branch: 'main', layer: 'workspace' })

      const again = yield* run(Effect.flip(DeployBindingStore.use(store => store.create(input))))

      expect(again instanceof ApplicationError ? again.code : again.message).toBe('deploy_binding_exists')

      const missing = yield* run(
        Effect.flip(DeployBindingStore.use(store => store.create({ ...input, repoBindingId: 'elsewhere' })))
      )

      expect(missing.message).toBe('RepoBinding not found')
      expect(
        yield* run(DeployBindingStore.use(store => store.candidates({ workspaceId, kitName: 'relay' })))
      ).toMatchObject([{ id: made.id, provider: 'gitlab', host: 'gitlab.com' }])
      expect(yield* run(DeployBindingStore.use(store => store.candidates({ workspaceId, kitName: 'other' })))).toEqual(
        []
      )

      yield* run(DeployBindingStore.use(store => store.remove({ workspaceId, id: made.id })))

      expect(yield* run(DeployBindingStore.use(store => store.list(workspaceId)))).toEqual([])
    })
  )

  it.live('a version deployed through a binding records the binding', () =>
    Effect.gen(function* () {
      const bytes = crypto.getRandomValues(new Uint8Array(64))
      const digest = digestSha256(bytes, 'hex')

      yield* run(KitStore.use(store => store.uploadBundle({ digest, bundle: bytes })))

      const version = yield* run(
        KitStore.use(store =>
          store.deploy({
            workspaceId,
            name: 'relay',
            digest,
            declarations: { loops: [], agents: {} },
            protocolVersion: 1,
            provenance: { clean: true },
            expectedVersion: null,
            actor: {
              actorType: 'human',
              actorId: 'user-admin',
              userId: 'user-admin',
              workspaceRole: 'admin',
              deployBindingId: 'binding-1'
            }
          })
        )
      )

      expect(version).toMatchObject({ deployedByActorId: 'user-admin', deployBindingId: 'binding-1' })
      expect((yield* run(KitStore.use(store => store.show({ workspaceId, name: 'relay' })))).versions[0]).toMatchObject(
        { deployBindingId: 'binding-1' }
      )
    })
  )
})
