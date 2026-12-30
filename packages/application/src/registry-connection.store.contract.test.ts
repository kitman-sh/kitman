import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { auditEvents, organizations, registryConnections, teamMembers, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as HttpClient from 'effect/http/HttpClient'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { fakeRegistry, grants, registryToken } from './fake-registry.test-support'
import {
  RegistryConnectionStore,
  RegistryConnectionStoreLive,
  type RegistryConnectionStoreValue
} from './registry-connection.store'
import { secretKeyringFrom } from './secret-keyring'
import { newTestKey } from './secret-keyring.fixture'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `registry-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const otherWorkspaceId = `${id}-other`

const teamId = `${id}-team`

const otherTeamId = `${id}-other-team`

const person = (name: string, workspaceRole: string) => {
  const userId = `${id}-${name}`

  return { actorType: 'human' as const, actorId: userId, userId, workspaceRole }
}

/** A member of `teamId`. */
const member = person('member', 'member')

/** A member of `otherTeamId` alone. */
const outsider = person('outsider', 'member')

const admin = person('admin', 'admin')

const host = 'registry.example.com'

const credential = `gldt-${createId()}`

const rotated = `gldt-${createId()}`

const readOnly = `gldt-${createId()}`

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  for (const workspace of [workspaceId, otherWorkspaceId])
    yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: now })

  for (const team of [teamId, otherTeamId])
    yield* db
      .insert(teams)
      .values({ id: team, organizationId: workspaceId, name: team, createdAt: now, updatedAt: now })

  for (const { userId } of [member, outsider, admin])
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })

  for (const [team, { userId }] of [
    [teamId, member],
    [otherTeamId, outsider]
  ] as const)
    yield* db.insert(teamMembers).values({ id: `${userId}-membership`, teamId: team, userId, createdAt: now })
})

contract('Registry Connections against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

  const push = ['pull', 'push']

  const oneRepository = { type: 'repository', name: 'acme/app', actions: push }

  const registry = fakeRegistry(host, {
    [`deployer:${credential}`]: grants(...push),
    [`deployer:${rotated}`]: grants(...push),
    [`reader:${readOnly}`]: grants('pull'),
    [`writer:${credential}`]: grants('push'),
    [`nobody:${credential}`]: grants(),
    [`denied:${credential}`]: () => new Response(null, { status: 403 }),
    [`opaque:${credential}`]: () => Response.json({ token: btoa(credential) }),
    [`broad:${credential}`]: () =>
      Response.json({
        token: registryToken({ access: [oneRepository, { ...oneRepository, name: 'acme/other' }] })
      }),
    [`expiring:${credential}`]: () =>
      Response.json({ access_token: registryToken({ access: [oneRepository], exp: 1_900_000_000 }) })
  })

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      RegistryConnectionStoreLive,
      Layer.mergeAll(
        KitmanDbLive.pipe(Layer.provide(client)),
        secretKeyringFrom(Redacted.make(newTestKey)),
        Layer.succeed(HttpClient.HttpClient, registry.client)
      )
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, RegistryConnectionStore | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const use = <A>(call: (store: RegistryConnectionStoreValue) => Effect.Effect<A, Error>) =>
    run(RegistryConnectionStore.use(call))

  const refusal = <A>(call: (store: RegistryConnectionStoreValue) => Effect.Effect<A, Error>) =>
    run(Effect.flip(RegistryConnectionStore.use(call))).pipe(
      Effect.map(error => ({
        code: error instanceof ApplicationError ? error.code : 'unknown',
        message: error.message
      }))
    )

  const connection = {
    workspaceId,
    teamId,
    name: 'images',
    host,
    pathPrefix: 'acme/app',
    username: 'deployer',
    credential: Redacted.make(credential),
    actor: member
  }

  const rows = (name: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select()
          .from(registryConnections)
          .where(and(eq(registryConnections.workspaceId, workspaceId), eq(registryConnections.name, name)))
      )
    )

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db => db.delete(registryConnections).where(eq(registryConnections.workspaceId, workspaceId)))
      )
      .then(() => runtime.dispose())
  )

  it.live('adds a connection whose credential no call returns, keeping only ciphertext in the row', () =>
    Effect.gen(function* () {
      const answers = {
        add: yield* use(store => store.add(connection)),
        list: yield* use(store => store.list({ workspaceId, teamId })),
        pushToken: yield* use(store =>
          store.pushToken({ workspaceId, teamId, name: 'images', repository: 'acme/app' })
        ).pipe(
          Effect.map(issued => ({
            ...issued,
            token: Redacted.value(issued.token),
            expiresAt: issued.expiresAt.toISOString()
          }))
        ),
        remove: String(
          yield* use(store =>
            Effect.andThen(
              store.add({ ...connection, name: 'removed' }),
              store.remove({ workspaceId, teamId, name: 'removed', actor: member })
            )
          )
        )
      }

      expect(Object.keys(answers).sort()).toEqual(Object.keys(yield* use(Effect.succeed)).sort())
      expect(answers.list).toEqual([
        {
          name: 'images',
          scope: 'team',
          teamId,
          host,
          pathPrefix: 'acme/app',
          username: 'deployer',
          setByActorType: 'human',
          setByActorId: member.actorId,
          setAt: expect.any(String)
        }
      ])

      const [row] = yield* rows('images')
      expect(row).toBeDefined()

      for (const shown of [
        encodeJsonStringSync(answers),
        Object.values(row ?? {})
          .map(String)
          .join('\n')
      ])
        for (const form of [credential, btoa(credential), btoa(`deployer:${credential}`)])
          expect(shown).not.toContain(form)

      expect(Buffer.from(row?.ciphertext ?? '', 'base64url').toString('latin1')).not.toContain(credential)
    })
  )

  it.live('logs in once at the token endpoint when added, and never sends the credential elsewhere', () =>
    Effect.gen(function* () {
      const before = registry.requests.length

      yield* use(store => store.add(connection))

      expect(registry.requests.slice(before)).toEqual([
        { url: `https://${host}/v2/`, scopes: [], authorization: undefined },
        {
          url: expect.stringContaining(registry.realm),
          scopes: ['repository:acme/app:pull,push'],
          authorization: `Basic ${btoa(`deployer:${credential}`)}`
        }
      ])
    })
  )

  it.live('asks the registry for a short-lived push token for one repository only', () =>
    Effect.gen(function* () {
      yield* use(store => store.add(connection))
      const before = registry.tokenRequests().length
      const askedAt = wallClockMillis()

      const issued = yield* use(store =>
        store.pushToken({ workspaceId, teamId, name: 'images', repository: 'acme/app/worker' })
      )

      expect(
        registry
          .tokenRequests()
          .slice(before)
          .map(request => request.scopes)
      ).toEqual([['repository:acme/app/worker:pull,push']])
      expect(issued).toMatchObject({ host, repository: 'acme/app/worker' })
      expect(Redacted.value(issued.token)).toBe(
        registryToken({ access: [{ type: 'repository', name: 'acme/app/worker', actions: push }] })
      )
      expect(issued.expiresAt.getTime()).toBeGreaterThanOrEqual(askedAt + 300_000)
      expect(issued.expiresAt.getTime()).toBeLessThan(askedAt + 360_000)
    })
  )

  it.live('pushes to the path prefix when no repository is named, and to nothing without one', () =>
    Effect.gen(function* () {
      yield* use(store => store.add(connection))
      const issued = yield* use(store => store.pushToken({ workspaceId, teamId, name: 'images' }))
      expect(issued.repository).toBe('acme/app')

      const { pathPrefix: _, ...unprefixed } = connection
      yield* use(store => store.add({ ...unprefixed, name: 'unprefixed', repository: 'acme/app' }))
      const before = registry.requests.length
      expect(yield* refusal(store => store.pushToken({ workspaceId, teamId, name: 'unprefixed' }))).toMatchObject({
        code: 'validation_failed',
        message: expect.stringContaining('unprefixed')
      })
      expect(registry.requests.length).toBe(before)
    })
  )

  it.live('asks for no token outside the path prefix, or for a name that would widen the scope', () =>
    Effect.gen(function* () {
      yield* use(store => store.add(connection))
      const before = registry.requests.length

      for (const repository of ['acme/application', 'acme', 'acme/app:push repository:acme/other', 'acme/app/../other'])
        expect(
          yield* refusal(store => store.pushToken({ workspaceId, teamId, name: 'images', repository }))
        ).toMatchObject({ code: 'validation_failed' })

      expect(registry.requests.length).toBe(before)
    })
  )

  it.live("takes a token's own expiry over the endpoint's", () =>
    Effect.gen(function* () {
      yield* use(store => store.add({ ...connection, name: 'expiring', username: 'expiring' }))

      const issued = yield* use(store =>
        store.pushToken({ workspaceId, teamId, name: 'expiring', repository: 'acme/app' })
      )

      expect(issued.expiresAt).toEqual(toDate(1_900_000_000_000))
    })
  )

  it.live("refuses a credential that cannot push, with the registry's status, and keeps nothing", () =>
    Effect.gen(function* () {
      const refused = (username: string, secret: string) =>
        refusal(store => store.add({ ...connection, name: 'refused', username, credential: Redacted.make(secret) }))

      expect(yield* refused('reader', readOnly)).toEqual({
        code: 'registry_refused',
        message:
          'registry.example.com answered 200, but grants reader only pull in acme/app; a push needs pull and push'
      })
      expect(yield* refused('writer', credential)).toEqual({
        code: 'registry_refused',
        message:
          'registry.example.com answered 200, but grants writer only push in acme/app; a push needs pull and push'
      })
      expect(yield* refused('nobody', credential)).toEqual({
        code: 'registry_refused',
        message: 'registry.example.com answered 200, but grants nobody nothing in acme/app; a push needs pull and push'
      })
      expect(yield* refused('denied', credential)).toEqual({
        code: 'registry_refused',
        message: 'registry.example.com answered 403 when denied asked to push to acme/app'
      })
      expect(yield* refused('deployer', 'wrong')).toEqual({
        code: 'registry_refused',
        message: 'registry.example.com answered 401 when deployer asked to push to acme/app'
      })
      expect(yield* rows('refused')).toEqual([])
    })
  )

  it.live('refuses a registry whose token could be the credential, or reaches further than one repository', () =>
    Effect.gen(function* () {
      for (const username of ['opaque', 'broad']) {
        const refused = yield* refusal(store => store.add({ ...connection, name: 'refused', username }))

        expect(refused.code).toBe('registry_refused')
        expect(refused.message).toContain('registry.example.com answered 200')
        expect(refused.message).not.toContain(credential)
      }

      expect(yield* rows('refused')).toEqual([])
    })
  )

  it.live('needs a repository to check against when there is no path prefix', () =>
    Effect.gen(function* () {
      const { pathPrefix: _, ...unprefixed } = connection
      const anywhere = { ...unprefixed, name: 'anywhere' }

      expect(yield* refusal(store => store.add(anywhere))).toMatchObject({ code: 'validation_failed' })
      expect(yield* refusal(store => store.add({ ...connection, repository: 'other/app' }))).toMatchObject({
        code: 'validation_failed'
      })

      const added = yield* use(store => store.add({ ...anywhere, repository: 'acme/checked' }))

      expect(added).not.toHaveProperty('pathPrefix')
      expect(registry.tokenRequests().at(-1)?.scopes).toEqual(['repository:acme/checked:pull,push'])
    })
  )

  it.live('refuses a Team member outside the owning Team, before asking the registry', () =>
    Effect.gen(function* () {
      yield* use(store => store.add(connection))
      const before = registry.requests.length

      expect(yield* refusal(store => store.add({ ...connection, username: 'reader', actor: outsider }))).toMatchObject({
        code: 'forbidden'
      })
      expect(
        yield* refusal(store => store.remove({ workspaceId, teamId, name: 'images', actor: outsider }))
      ).toMatchObject({ code: 'forbidden' })
      expect(registry.requests.length).toBe(before)
      expect((yield* rows('images')).map(row => row.username)).toEqual(['deployer'])

      yield* use(store => store.add({ ...connection, actor: admin }))
    })
  )

  it.live('hides a private Team from those outside it', () =>
    Effect.gen(function* () {
      yield* use(store => store.add(connection))
      const hiddenTeamIds = new Set([teamId])

      expect(yield* use(store => store.list({ workspaceId, hiddenTeamIds }))).not.toContainEqual(
        expect.objectContaining({ teamId })
      )
      expect(yield* refusal(store => store.add({ ...connection, actor: { ...admin, hiddenTeamIds } }))).toMatchObject({
        code: 'not_found'
      })
    })
  )

  it.live("takes an owner or admin for the Workspace's, and a Team of the same Workspace", () =>
    Effect.gen(function* () {
      const { teamId: _, ...shared } = connection

      expect(yield* refusal(store => store.add(shared))).toMatchObject({ code: 'forbidden' })
      expect(yield* use(store => store.add({ ...shared, name: 'shared', actor: admin }))).toMatchObject({
        scope: 'workspace'
      })
      expect(yield* refusal(store => store.remove({ workspaceId, name: 'shared', actor: member }))).toMatchObject({
        code: 'forbidden'
      })
      expect(
        yield* refusal(store => store.add({ ...connection, workspaceId: otherWorkspaceId, actor: admin }))
      ).toMatchObject({ code: 'not_found' })
      expect(yield* use(store => store.list({ workspaceId: otherWorkspaceId }))).toEqual([])
    })
  )

  it.live("takes the Team's connection of a name before the Workspace's, and no other Team's", () =>
    Effect.gen(function* () {
      const { teamId: _, ...shared } = connection
      const asked = { workspaceId, name: 'both', repository: 'acme/app' }

      yield* use(store => store.add({ ...connection, name: 'both', username: 'expiring' }))
      expect(yield* refusal(store => store.pushToken({ ...asked, teamId: otherTeamId }))).toMatchObject({
        code: 'not_found'
      })

      yield* use(store => store.add({ ...shared, name: 'both', actor: admin }))

      const usernameFor = (team: string | undefined) =>
        use(store => store.pushToken({ ...asked, ...(team === undefined ? undefined : { teamId: team }) })).pipe(
          Effect.map(
            () => atob(registry.tokenRequests().at(-1)?.authorization?.slice('Basic '.length) ?? '').split(':')[0]
          )
        )

      expect(yield* usernameFor(teamId)).toBe('expiring')
      expect(yield* usernameFor(otherTeamId)).toBe('deployer')
      expect(yield* usernameFor(undefined)).toBe('deployer')
    })
  )

  it.live('replaces the credential under the same name, and audits each change without it', () =>
    Effect.gen(function* () {
      const scope = { workspaceId, teamId, name: 'rotated' }

      yield* use(store => store.add({ ...connection, ...scope }))
      yield* use(store => store.add({ ...connection, ...scope, credential: Redacted.make(rotated), actor: admin }))
      expect(yield* rows('rotated')).toHaveLength(1)

      yield* use(store => store.pushToken({ ...scope, repository: 'acme/app' }))
      expect(registry.tokenRequests().at(-1)?.authorization).toBe(`Basic ${btoa(`deployer:${rotated}`)}`)

      yield* use(store => store.remove({ ...scope, actor: member }))
      expect(yield* refusal(store => store.remove({ ...scope, actor: member }))).toMatchObject({ code: 'not_found' })

      const audited = yield* run(
        KitmanDb.use(db =>
          db
            .select({ action: auditEvents.action, actorId: auditEvents.actorId, metadata: auditEvents.metadataJson })
            .from(auditEvents)
            .where(and(eq(auditEvents.workspaceId, workspaceId), eq(auditEvents.entityType, 'registry_connection')))
            .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id))
        )
      )

      expect(
        audited.filter(event => event.metadata.name === 'rotated').map(event => [event.action, event.actorId])
      ).toEqual([
        ['registry_connection.added', member.actorId],
        ['registry_connection.replaced', admin.actorId],
        ['registry_connection.removed', member.actorId]
      ])

      for (const secret of [credential, rotated]) expect(encodeJsonStringSync(audited)).not.toContain(secret)
    })
  )
})
