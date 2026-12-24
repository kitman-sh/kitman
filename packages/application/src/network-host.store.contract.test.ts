import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type NetworkHostScope } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { auditEvents, networkHosts, organizations, repoBindings, teamMembers, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, asc, eq, inArray, like } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { NetworkHostStore, NetworkHostStoreLive, type NetworkHostChange } from './network-host.store'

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

  const change = (kind: 'add' | 'remove', input: Omit<NetworkHostChange, 'workspaceId'> & NetworkHostScope) =>
    NetworkHostStore.use((store): Effect.Effect<unknown, Error> => store[kind]({ ...input, workspaceId }))

  const effective = (team: string, repoBindingId: string | null = null) =>
    run(NetworkHostStore.use(store => store.allowed({ workspaceId, teamId: team, repoBindingId })))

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
      expect((yield* effective(teamId)).allowed).toEqual(['github.com'])
      expect(yield* effective(otherTeamId)).toEqual({ allowed: [], blocked: [] })
    })
  )

  it.live("adds a RepoBinding's hosts to its Runs, whichever Team runs them", () =>
    Effect.gen(function* () {
      yield* run(
        NetworkHostStore.use(store =>
          store.add({ workspaceId, repoBindingId: teamRepository, host: '*.rune.dev', actor: member })
        )
      )

      expect((yield* effective(otherTeamId, teamRepository)).allowed).toEqual(['*.rune.dev'])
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

      expect((yield* effective(teamId)).allowed).toContain('collector.example')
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

  it.live("allows a host for the Workspace to every Team's Runs, and audits it", () =>
    Effect.gen(function* () {
      yield* run(change('add', { level: 'workspace', host: 'shared.example', actor: admin }))

      for (const team of [teamId, otherTeamId]) expect((yield* effective(team)).allowed).toContain('shared.example')

      expect(yield* audited('shared.example')).toEqual([
        { action: 'network_host.added', entityId: workspaceId, metadata: { host: 'shared.example' } }
      ])
      expect(yield* run(NetworkHostStore.use(store => store.list({ workspaceId, level: 'workspace' })))).toMatchObject([
        { host: 'shared.example', effect: 'allow' }
      ])
    })
  )

  it.live("refuses a host the Workspace blocks though the Team and the repository allow it, until it's unblocked", () =>
    Effect.gen(function* () {
      const block = { level: 'workspace', host: '*.leak.example', effect: 'block', actor: admin } as const

      yield* run(change('add', { teamId, host: 'team.leak.example', actor: member }))
      yield* run(change('add', { repoBindingId: teamRepository, host: 'repo.leak.example:8443', actor: member }))
      expect((yield* effective(teamId, teamRepository)).allowed).toEqual(
        expect.arrayContaining(['team.leak.example', 'repo.leak.example:8443'])
      )

      yield* run(change('add', block))

      const held = yield* effective(teamId, teamRepository)

      expect(held.allowed.filter(host => host.includes('leak.example'))).toEqual([])
      expect(held.blocked).toEqual([{ host: '*.leak.example', level: 'workspace' }])

      // Taking an allowance of that name away does not lift the block.
      expect(yield* refusal(change('remove', { ...block, effect: 'allow' }))).toBe('not_found')

      yield* run(change('remove', block))

      expect(yield* effective(teamId, teamRepository)).toMatchObject({
        allowed: expect.arrayContaining(['team.leak.example', 'repo.leak.example:8443']),
        blocked: []
      })
      expect((yield* audited('*.leak.example')).map(row => row.action)).toEqual([
        'network_host.blocked',
        'network_host.unblocked'
      ])
    })
  )

  it.live('names the level that blocks each host, the Workspace when both do, and holds one Team to its own', () =>
    Effect.gen(function* () {
      const block = (scope: NetworkHostScope, host: string) =>
        run(change('add', { ...scope, host, effect: 'block', actor: admin }))

      yield* block({ teamId }, 'both.example')
      yield* block({ teamId }, 'team-only.example')
      yield* block({ teamId }, 'under.wide.example')
      yield* block({ level: 'workspace' }, 'both.example')
      yield* block({ level: 'workspace' }, '*.wide.example')

      const ofWorkspace = [
        { host: '*.wide.example', level: 'workspace' },
        { host: 'both.example', level: 'workspace' }
      ]

      const { blocked } = yield* effective(teamId)

      expect(blocked).toHaveLength(4)
      expect(blocked).toEqual(
        expect.arrayContaining([
          ...ofWorkspace,
          { host: 'team-only.example', level: 'team' },
          { host: 'under.wide.example', level: 'workspace' }
        ])
      )
      expect((yield* effective(otherTeamId)).blocked).toEqual(expect.arrayContaining(ofWorkspace))
      expect((yield* effective(otherTeamId)).blocked).toHaveLength(2)
    })
  )

  it.live('refuses a Team member who allows or blocks a host for the Workspace, or lifts one', () =>
    Effect.gen(function* () {
      for (const effect of ['allow', 'block'] as const) {
        const input = { level: 'workspace', host: 'members.example', effect } as const

        expect(yield* refusal(change('add', { ...input, actor: member }))).toBe('forbidden')
        yield* run(change('add', { ...input, actor: admin }))
        expect(yield* refusal(change('remove', { ...input, actor: member }))).toBe('forbidden')
      }

      expect((yield* effective(teamId)).blocked).toContainEqual({ host: 'members.example', level: 'workspace' })
    })
  )

  it.live('refuses every change by an agent or a delegated agent, whoever delegated it', () =>
    Effect.gen(function* () {
      const agents = [
        { actorType: 'agent' as const, actorId: `${id}-agent`, workspaceRole: 'owner' },
        { ...admin, actorType: 'delegated_agent' as const, actorId: `${id}-delegated` }
      ]

      const changes = [
        { level: 'workspace', effect: 'allow' },
        { level: 'workspace', effect: 'block' },
        { teamId, effect: 'allow' },
        { teamId, effect: 'block' },
        { repoBindingId: teamRepository, effect: 'allow' }
      ] as const

      for (const input of changes) {
        yield* run(change('add', { ...input, host: 'person.example', actor: admin }))

        for (const actor of agents) {
          expect(yield* refusal(change('add', { ...input, host: 'agent.example', actor }))).toBe('forbidden')
          expect(yield* refusal(change('remove', { ...input, host: 'person.example', actor }))).toBe('forbidden')
        }
      }

      expect(yield* audited('agent.example')).toEqual([])
      expect((yield* audited('person.example')).map(row => row.action).toSorted()).toEqual([
        'network_host.added',
        'network_host.added',
        'network_host.added',
        'network_host.blocked',
        'network_host.blocked'
      ])
    })
  )

  it.live('refuses a block for a repository, in the store and in the database', () =>
    Effect.gen(function* () {
      const host = 'repository-block.example'

      expect(
        yield* refusal(change('add', { repoBindingId: teamRepository, host, effect: 'block', actor: admin }))
      ).toBe('invalid_input')

      const inserted = yield* run(
        Effect.exit(
          KitmanDb.use(db =>
            db.insert(networkHosts).values({
              id: createId(),
              workspaceId,
              repoBindingId: teamRepository,
              host,
              effect: 'block',
              addedByActorType: 'human',
              addedByActorId: admin.actorId,
              addedAt: toDate(wallClockMillis())
            })
          )
        )
      )

      expect(Exit.isFailure(inserted)).toBe(true)
    })
  )
})
