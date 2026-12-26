import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  auditEvents,
  integrations,
  organizations,
  registryConnections,
  repoBindings,
  repoTokens,
  secrets,
  teams
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { registryConnectionContext } from './registry-connection.store'
import { SecretKeyring, secretKeyringFrom } from './secret-keyring'
import { newTestKey, oldTestKey } from './secret-keyring.fixture'
import { secretContext, SecretStore, SecretStoreLive, type SecretStoreValue } from './secret.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `secret-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const otherWorkspaceId = `${id}-other`

const teamId = `${id}-team`

const oldKey = oldTestKey

const newKey = newTestKey

const member = { actorType: 'human' as const, actorId: 'user-member', workspaceRole: 'member' }

const admin = { actorType: 'human' as const, actorId: 'user-admin', workspaceRole: 'admin' }

const value = `value-${createId()}`

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  for (const workspace of [workspaceId, otherWorkspaceId])
    yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: `${id}-team`, organizationId: workspaceId, name: id, createdAt: now, updatedAt: now })
})

contract('Secrets against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))

  const runtimeWith = (keyring: string) =>
    ManagedRuntime.make(
      Layer.provideMerge(SecretStoreLive, Layer.merge(database, secretKeyringFrom(Redacted.make(keyring))))
    )

  const runtime = runtimeWith(oldKey)

  const run = <A, E>(effect: Effect.Effect<A, E, SecretStore | SecretKeyring | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A>(effect: Effect.Effect<A, Error, SecretStore>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  const rows = (name: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select()
          .from(secrets)
          .where(and(eq(secrets.workspaceId, workspaceId), eq(secrets.name, name)))
      )
    )

  /** Opens a stored row with `keyring`'s keys. */
  const opened = (
    keyring: ManagedRuntime.ManagedRuntime<SecretKeyring, unknown>,
    row: typeof secrets.$inferSelect | undefined
  ) =>
    Effect.promise(() =>
      keyring.runPromise(
        SecretKeyring.use(ring =>
          ring.open(
            { ciphertext: row?.ciphertext ?? '', wrappedKey: row?.wrappedKey ?? '', keyId: row?.keyId ?? '' },
            secretContext({ workspaceId, teamId, name: row?.name ?? '', deployRepoBindingId: null, deployTarget: null })
          )
        ).pipe(Effect.map(Redacted.value))
      )
    )

  beforeAll(() => runtime.runPromise(seed))

  // The keys are this run's own, so nothing else can open or re-wrap these rows.
  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.andThen(
            db.delete(secrets).where(eq(secrets.workspaceId, workspaceId)),
            db.delete(registryConnections).where(eq(registryConnections.workspaceId, workspaceId))
          )
        )
      )
      .then(() => runtime.dispose())
  )

  it.live('keeps only ciphertext in the row and lists names without values', () =>
    Effect.gen(function* () {
      yield* run(
        SecretStore.use(store =>
          store.set({ workspaceId, teamId, name: 'TOKEN', value: Redacted.make(value), actor: member })
        )
      )

      const [row] = yield* rows('TOKEN')

      expect(row).toBeDefined()
      expect(
        Object.values(row ?? {})
          .map(String)
          .join('\n')
      ).not.toContain(value)
      expect(Buffer.from(row?.ciphertext ?? '', 'base64url').toString('latin1')).not.toContain(value)

      const listed = yield* run(SecretStore.use(store => store.list({ workspaceId, teamId })))

      expect(listed).toEqual([
        {
          name: 'TOKEN',
          scope: 'team',
          teamId,
          hosts: [],
          setByActorType: 'human',
          setByActorId: 'user-member',
          setAt: expect.any(String)
        }
      ])
      expect(encodeJsonStringSync(listed)).not.toContain(value)
      expect(yield* opened(runtime, row)).toBe(value)
    })
  )

  it.live('lets any member set a Team Secret but only an owner or admin set or delete a Workspace one', () =>
    Effect.gen(function* () {
      const shared = { workspaceId, name: 'SHARED', value: Redacted.make(value) }

      expect(yield* refusal(SecretStore.use(store => store.set({ ...shared, actor: member })))).toBe('forbidden')
      yield* run(SecretStore.use(store => store.set({ ...shared, actor: admin })))
      expect(
        yield* refusal(SecretStore.use(store => store.remove({ workspaceId, name: 'SHARED', actor: member })))
      ).toBe('forbidden')
      expect(
        yield* refusal(
          SecretStore.use(store => store.set({ ...shared, workspaceId: otherWorkspaceId, teamId, actor: member }))
        )
      ).toBe('not_found')

      const listed = yield* run(SecretStore.use(store => store.list({ workspaceId })))

      expect(listed.map(secret => [secret.scope, secret.name])).toEqual(
        expect.arrayContaining([
          ['workspace', 'SHARED'],
          ['team', 'TOKEN']
        ])
      )
      expect(yield* run(SecretStore.use(store => store.list({ workspaceId: otherWorkspaceId })))).toEqual([])
    })
  )

  it.live('replacing records who set it and when; setting, replacing and deleting are audited without values', () =>
    Effect.gen(function* () {
      const scope = { workspaceId, teamId, name: 'ROTATED' }

      const first = yield* run(
        SecretStore.use(store => store.set({ ...scope, value: Redacted.make(value), actor: member }))
      )

      const replaced = yield* run(
        SecretStore.use(store => store.set({ ...scope, value: Redacted.make(`${value}-2`), actor: admin }))
      )

      expect(replaced.setByActorId).toBe('user-admin')
      expect(Date.parse(replaced.setAt)).toBeGreaterThanOrEqual(Date.parse(first.setAt))
      expect(yield* rows('ROTATED')).toHaveLength(1)

      yield* run(SecretStore.use(store => store.remove({ ...scope, actor: member })))
      expect(yield* rows('ROTATED')).toHaveLength(0)
      expect(yield* refusal(SecretStore.use(store => store.remove({ ...scope, actor: member })))).toBe('not_found')

      const audited = yield* run(
        KitmanDb.use(db =>
          db
            .select({ action: auditEvents.action, actorId: auditEvents.actorId, metadata: auditEvents.metadataJson })
            .from(auditEvents)
            .where(and(eq(auditEvents.workspaceId, workspaceId), eq(auditEvents.entityType, 'secret')))
            .orderBy(auditEvents.createdAt, auditEvents.id)
        )
      )

      const rotated = audited.filter(event => event.metadata.name === 'ROTATED')

      expect(rotated.map(event => [event.action, event.actorId])).toEqual([
        ['secret.set', 'user-member'],
        ['secret.replaced', 'user-admin'],
        ['secret.deleted', 'user-member']
      ])
      expect(encodeJsonStringSync(audited)).not.toContain(value)
    })
  )

  describe('of a Deploy Target', () => {
    const npm = { repoBindingId: `${id}-deploys`, target: 'npm' }
    const production = { ...npm, target: 'production' }
    const forTargets = { workspaceId, name: 'DEPLOY_TOKEN' }

    beforeAll(() => {
      const now = toDate(wallClockMillis())

      return runtime.runPromise(
        KitmanDb.use(db =>
          db.insert(repoBindings).values({
            id: npm.repoBindingId,
            workspaceId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: 'acme',
            name: 'deploys',
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })
        )
      )
    })

    it.live('keeps one value a target beside the unmarked one, and deletes only the one named', () =>
      Effect.gen(function* () {
        const set = (deployTarget?: typeof npm) =>
          run(
            SecretStore.use(store =>
              store.set({
                ...forTargets,
                value: Redacted.make(value),
                actor: admin,
                ...(deployTarget === undefined ? undefined : { deployTarget })
              })
            )
          )

        const targets = run(SecretStore.use(store => store.list({ workspaceId }))).pipe(
          Effect.map(listed =>
            listed
              .filter(secret => secret.name === forTargets.name)
              .map(secret => secret.deployTarget?.target ?? 'none')
              .sort()
          )
        )

        yield* set()
        yield* set(npm)
        yield* set(npm)
        expect(yield* set(production)).toMatchObject({ deployTarget: production, hosts: [] })
        expect(yield* targets).toEqual(['none', 'npm', 'production'])

        yield* run(SecretStore.use(store => store.remove({ ...forTargets, deployTarget: npm, actor: admin })))
        expect(yield* targets).toEqual(['none', 'production'])
        expect(
          yield* refusal(SecretStore.use(store => store.remove({ ...forTargets, deployTarget: npm, actor: admin })))
        ).toBe('not_found')
      })
    )

    it.live(
      "lets only an owner or admin set or delete one, a Team's too, and refuses hosts and unknown repositories",
      () =>
        Effect.gen(function* () {
          const mine = { ...forTargets, teamId, deployTarget: npm }

          const refused = (input: Partial<Parameters<SecretStoreValue['set']>[0]>) =>
            refusal(
              SecretStore.use(store => store.set({ ...mine, value: Redacted.make(value), actor: admin, ...input }))
            )

          expect(yield* refused({ actor: member })).toBe('forbidden')
          expect(yield* refused({ hosts: ['registry.npmjs.org'] })).toBe('secret_hosts_refused')
          expect(yield* refused({ deployTarget: { ...npm, repoBindingId: 'elsewhere' } })).toBe('not_found')

          yield* run(SecretStore.use(store => store.set({ ...mine, value: Redacted.make(value), actor: admin })))
          expect(yield* refusal(SecretStore.use(store => store.remove({ ...mine, actor: member })))).toBe('forbidden')
          yield* run(SecretStore.use(store => store.remove({ ...mine, actor: admin })))
        })
    )
  })

  it.live('re-wraps every data key under a new first key, after which the old key can go', () =>
    Effect.gen(function* () {
      const rotated = runtimeWith(`${newKey},${oldKey}`)
      const onlyNew = runtimeWith(newKey)

      try {
        const rewrapped = yield* Effect.promise(() => rotated.runPromise(SecretStore.use(store => store.rewrapAll)))
        const [row] = yield* rows('TOKEN')

        expect(rewrapped).toBeGreaterThanOrEqual(2)
        expect(row?.keyId).toBe(newKey.split(':')[0])
        expect(yield* Effect.promise(() => rotated.runPromise(SecretStore.use(store => store.rewrapAll)))).toBe(0)

        expect(yield* opened(onlyNew, row)).toBe(value)
      } finally {
        yield* Effect.promise(() => Promise.all([rotated.dispose(), onlyNew.dispose()]))
      }
    })
  )

  it.live("re-wraps a Registry Connection's data key with the Secrets'", () =>
    Effect.gen(function* () {
      const connection = { workspaceId, teamId, name: 'images', host: 'registry.example.com' }

      yield* run(
        Effect.gen(function* () {
          const ring = yield* SecretKeyring
          const db = yield* KitmanDb

          yield* db.insert(registryConnections).values({
            ...connection,
            ...(yield* ring.seal(Redacted.make(value), registryConnectionContext(connection))),
            id: `${id}-registry`,
            username: 'deployer',
            setByActorType: member.actorType,
            setByActorId: member.actorId,
            setAt: toDate(wallClockMillis())
          })
        })
      )

      const rotated = runtimeWith(`${newKey},${oldKey}`)
      const onlyNew = runtimeWith(newKey)

      try {
        yield* Effect.promise(() => rotated.runPromise(SecretStore.use(store => store.rewrapAll)))

        const reopened = yield* Effect.promise(() =>
          onlyNew.runPromise(
            Effect.gen(function* () {
              const ring = yield* SecretKeyring
              const db = yield* KitmanDb

              const [row] = yield* db
                .select()
                .from(registryConnections)
                .where(eq(registryConnections.id, `${id}-registry`))

              return row === undefined ? undefined : yield* ring.open(row, registryConnectionContext(row))
            }).pipe(Effect.map(credential => credential && Redacted.value(credential)))
          )
        )

        expect(reopened).toBe(value)
      } finally {
        yield* Effect.promise(() => Promise.all([rotated.dispose(), onlyNew.dispose()]))
      }
    })
  )

  it.live("re-wraps an entered repository token's data key with the Secrets'", () =>
    Effect.gen(function* () {
      const now = toDate(wallClockMillis())
      const [connectionId, repoBindingId, tokenId] = [`${id}-gitlab`, `${id}-repo`, `${id}-token`] as const

      yield* run(
        Effect.gen(function* () {
          const ring = yield* SecretKeyring
          const db = yield* KitmanDb

          yield* db.insert(integrations).values({
            id: connectionId,
            workspaceId,
            provider: 'gitlab',
            status: 'connected',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(repoBindings).values({
            id: repoBindingId,
            workspaceId,
            provider: 'gitlab',
            host: 'gitlab.example',
            owner: 'acme',
            name: 'app',
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(repoTokens).values({
            ...(yield* ring.seal(Redacted.make(value), tokenId)),
            id: tokenId,
            workspaceId,
            connectionId,
            repoBindingId,
            purpose: 'fetch',
            enteredByUserId: member.actorId,
            enteredAt: now
          })
        })
      )

      const rotated = runtimeWith(`${newKey},${oldKey}`)
      const onlyNew = runtimeWith(newKey)

      try {
        yield* Effect.promise(() => rotated.runPromise(SecretStore.use(store => store.rewrapAll)))

        const reopened = yield* Effect.promise(() =>
          onlyNew.runPromise(
            Effect.gen(function* () {
              const ring = yield* SecretKeyring
              const db = yield* KitmanDb
              const [row] = yield* db.select().from(repoTokens).where(eq(repoTokens.id, tokenId))

              return row === undefined ? undefined : Redacted.value(yield* ring.open(row, tokenId))
            })
          )
        )

        expect(reopened).toBe(value)
      } finally {
        yield* run(
          KitmanDb.use(db =>
            Effect.andThen(
              db.delete(repoBindings).where(eq(repoBindings.id, repoBindingId)),
              db.delete(integrations).where(eq(integrations.id, connectionId))
            )
          )
        )
        yield* Effect.promise(() => Promise.all([rotated.dispose(), onlyNew.dispose()]))
      }
    })
  )

  it.live('re-wraps by reading only data keys not already under the first key', () =>
    Effect.gen(function* () {
      const ours = new Set(
        (yield* run(
          KitmanDb.use(db =>
            db.select({ ciphertext: secrets.ciphertext }).from(secrets).where(eq(secrets.workspaceId, workspaceId))
          )
        )).map(row => row.ciphertext)
      )

      const offered: string[] = []

      const counting = Layer.effect(
        SecretKeyring,
        Effect.gen(function* () {
          const ring = yield* SecretKeyring.use(Effect.succeed)

          return SecretKeyring.of({
            ...ring,
            rewrap: sealed =>
              Effect.andThen(
                Effect.sync(() => offered.push(sealed.ciphertext)),
                ring.rewrap(sealed)
              )
          })
        })
      ).pipe(Layer.provide(secretKeyringFrom(Redacted.make(`${newKey},${oldKey}`))))

      const rotated = ManagedRuntime.make(Layer.provideMerge(SecretStoreLive, Layer.merge(database, counting)))

      try {
        // The test above left every Secret of this Workspace under the new key.
        yield* Effect.promise(() => rotated.runPromise(SecretStore.use(store => store.rewrapAll)))

        expect(ours.size).toBeGreaterThan(0)
        expect(offered.filter(ciphertext => ours.has(ciphertext))).toEqual([])
      } finally {
        yield* Effect.promise(() => rotated.dispose())
      }
    })
  )

  it.live('leaves a Secret replaced under the old key during re-wrapping readable', () =>
    Effect.gen(function* () {
      yield* run(
        SecretStore.use(store => store.set({ workspaceId, name: 'RACED', value: Redacted.make(value), actor: admin }))
      )

      const oldRing = yield* SecretKeyring.use(Effect.succeed).pipe(
        Effect.provide(secretKeyringFrom(Redacted.make(oldKey)))
      )

      // An API still on the old key replaces RACED while the rotation is re-wrapping it.
      const racing = Layer.effect(
        SecretKeyring,
        Effect.gen(function* () {
          const ring = yield* SecretKeyring.use(Effect.succeed)
          const db = yield* KitmanDb

          return SecretKeyring.of({
            ...ring,
            rewrap: sealed =>
              Effect.gen(function* () {
                const next = yield* ring.rewrap(sealed)
                const [raced] = yield* db.select().from(secrets).where(eq(secrets.ciphertext, sealed.ciphertext))

                if (raced?.name === 'RACED') {
                  const replacement = yield* oldRing.seal(Redacted.make('replacement'), secretContext(raced))
                  yield* db.update(secrets).set(replacement).where(eq(secrets.id, raced.id))
                }

                return next
              }).pipe(Effect.orDie)
          })
        })
      ).pipe(Layer.provide(Layer.merge(database, secretKeyringFrom(Redacted.make(`${newKey},${oldKey}`)))))

      const rotated = ManagedRuntime.make(
        Layer.provideMerge(SecretStoreLive, Layer.merge(database, Layer.provideMerge(racing, database)))
      )

      try {
        yield* Effect.promise(() => rotated.runPromise(SecretStore.use(store => store.rewrapAll)))
        const [row] = yield* rows('RACED')

        const reopened = yield* Effect.promise(() =>
          rotated.runPromise(
            SecretKeyring.use(ring =>
              ring.open(
                { ciphertext: row?.ciphertext ?? '', wrappedKey: row?.wrappedKey ?? '', keyId: row?.keyId ?? '' },
                secretContext({
                  workspaceId,
                  teamId: null,
                  name: 'RACED',
                  deployRepoBindingId: null,
                  deployTarget: null
                })
              )
            ).pipe(Effect.map(Redacted.value))
          )
        )

        expect(reopened).toBe('replacement')
      } finally {
        yield* Effect.promise(() => rotated.dispose())
      }
    })
  )
})
