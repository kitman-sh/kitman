import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { auditEvents, organizations, repoBindings, teamMembers, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, asc, eq, inArray, like } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { NetworkHostStore, NetworkHostStoreLive } from './network-host.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `network-host-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const otherTeamId = `${id}-other-team`

const teamRepository = `${id}-team-repo`

const workspaceRepository = `${id}-workspace-repo`

const person = (name: string, workspaceRole: string) => {
  const userId = `${id}-${name}`

  return { actorType: 'human' as const, actorId: userId, userId, workspaceRole }
}

/** A member of `teamId`, not of `otherTeamId`. */
const member = person('member', 'member')

const outsider = person('outsider', 'member')

const admin = person('admin', 'admin')

const people = [member, outsider, admin].map(actor => actor.userId)

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })

  for (const team of [teamId, otherTeamId])
    yield* db
      .insert(teams)
      .values({ id: team, organizationId: workspaceId, name: team, createdAt: now, updatedAt: now })

  for (const userId of people)
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })

  yield* db.insert(teamMembers).values({ id: `${id}-membership`, teamId, userId: member.userId, createdAt: now })

  for (const [repository, owner] of [
    [teamRepository, teamId],
    [workspaceRepository, null]
  ] as const)
    yield* db.insert(repoBindings).values({
      id: repository,
      workspaceId,
      teamId: owner,
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      name: repository,
      defaultTargetBranch: 'main',
      createdAt: now,
      updatedAt: now
    })
})

contract('Network hosts against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(NetworkHostStoreLive, KitmanDbLive.pipe(Layer.provide(client)))
  )

  const run = <A, E>(effect: Effect.Effect<A, E, NetworkHostStore | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A>(effect: Effect.Effect<A, Error, NetworkHostStore>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  const audited = (host: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select({ action: auditEvents.action, entityId: auditEvents.entityId, metadata: auditEvents.metadataJson })
          .from(auditEvents)
          .where(and(eq(auditEvents.workspaceId, workspaceId), like(auditEvents.action, 'network_host.%')))
          .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id))
      )
    ).pipe(Effect.map(rows => rows.filter(row => row.metadata.host === host)))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          db
            .delete(organizations)
            .where(eq(organizations.id, workspaceId))
            .pipe(Effect.andThen(db.delete(users).where(inArray(users.id, people))))
        )
      )
      .then(() => runtime.dispose())
  )

  it.live("allows a Team's host to that Team's Runs only, once, and audits the change", () =>
    Effect.gen(function* () {
      const add = NetworkHostStore.use(store => store.add({ workspaceId, teamId, host: 'GitHub.com', actor: member }))

      expect(yield* run(add)).toMatchObject({ host: 'github.com', teamId, addedByActorId: member.actorId })
      yield* run(add)

      expect(yield* audited('github.com')).toEqual([
        { action: 'network_host.added', entityId: teamId, metadata: { host: 'github.com', teamId } }
      ])
      expect(yield* run(NetworkHostStore.use(store => store.allowed({ teamId, repoBindingId: null })))).toEqual([
        'github.com'
      ])
      expect(
        yield* run(NetworkHostStore.use(store => store.allowed({ teamId: otherTeamId, repoBindingId: null })))
      ).toEqual([])
    })
  )

  it.live("adds a RepoBinding's hosts to its Runs, whichever Team runs them", () =>
    Effect.gen(function* () {
      yield* run(
        NetworkHostStore.use(store =>
          store.add({ workspaceId, repoBindingId: teamRepository, host: '*.rune.dev', actor: member })
        )
      )

      expect(
        yield* run(NetworkHostStore.use(store => store.allowed({ teamId: otherTeamId, repoBindingId: teamRepository })))
      ).toEqual(['*.rune.dev'])
      expect(
        (yield* run(NetworkHostStore.use(store => store.list({ workspaceId, repoBindingId: teamRepository })))).map(
          listed => listed.host
        )
      ).toEqual(['*.rune.dev'])
    })
  )

  it.live("takes an owner or admin for a repository the Workspace owns, and hides a Team the actor can't see", () =>
    Effect.gen(function* () {
      expect(
        yield* refusal(
          NetworkHostStore.use(store =>
            store.add({ workspaceId, repoBindingId: workspaceRepository, host: 'crates.example', actor: member })
          )
        )
      ).toBe('forbidden')

      yield* run(
        NetworkHostStore.use(store =>
          store.add({ workspaceId, repoBindingId: workspaceRepository, host: 'crates.example', actor: admin })
        )
      )

      expect(
        yield* refusal(
          NetworkHostStore.use(store =>
            store.add({
              workspaceId,
              teamId: otherTeamId,
              host: 'hidden.example',
              actor: { ...member, hiddenTeamIds: new Set([otherTeamId]) }
            })
          )
        )
      ).toBe('not_found')
    })
  )

  it.live("takes a member of the Team, or an owner or admin, for a Team's hosts and its repositories", () =>
    Effect.gen(function* () {
      expect(
        yield* refusal(
          NetworkHostStore.use(store => store.add({ workspaceId, teamId, host: 'collector.example', actor: outsider }))
        )
      ).toBe('forbidden')
      expect(
        yield* refusal(
          NetworkHostStore.use(store =>
            store.add({ workspaceId, repoBindingId: teamRepository, host: 'collector.example', actor: outsider })
          )
        )
      ).toBe('forbidden')
      expect(
        yield* refusal(
          NetworkHostStore.use(store =>
            store.add({
              workspaceId,
              teamId,
              host: 'collector.example',
              actor: { actorType: 'human', actorId: member.actorId, workspaceRole: 'member' }
            })
          )
        )
      ).toBe('forbidden')
      expect(yield* audited('collector.example')).toEqual([])

      yield* run(
        NetworkHostStore.use(store => store.add({ workspaceId, teamId, host: 'collector.example', actor: admin }))
      )

      expect(yield* run(NetworkHostStore.use(store => store.allowed({ teamId, repoBindingId: null })))).toContain(
        'collector.example'
      )
    })
  )

  it.live('removes a host and audits it; a host not there is not found', () =>
    Effect.gen(function* () {
      yield* run(NetworkHostStore.use(store => store.add({ workspaceId, teamId, host: 'gone.example', actor: member })))
      yield* run(
        NetworkHostStore.use(store => store.remove({ workspaceId, teamId, host: 'gone.example', actor: member }))
      )

      expect((yield* audited('gone.example')).map(row => row.action)).toEqual([
        'network_host.added',
        'network_host.removed'
      ])
      expect(
        yield* refusal(
          NetworkHostStore.use(store => store.remove({ workspaceId, teamId, host: 'gone.example', actor: member }))
        )
      ).toBe('not_found')
    })
  )
})
