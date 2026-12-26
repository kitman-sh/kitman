import { describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  members,
  organizations,
  repoBindings,
  runners,
  teamDeliverySettings,
  teams,
  users
} from '@kitman/db'
import { TeamReader } from '@kitman/db/team-reader'
import { seedTeam } from '@kitman/db/test-tasks'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { RepoBindingService } from './services/repo-binding.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `team-delivery-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'https://api.kitman.test',
          KITMAN_WEB_URL: 'https://kitman.test',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

contract('Team delivery on real PostgreSQL', () => {
  it.live("keeps whether a Team's agents must state a Task's scope, off until it is turned on", () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const service = yield* RepoBindingService
          const space = `${id}-scope`
          const [requiring, other] = [`${space}-a`, `${space}-b`]

          yield* db
            .insert(organizations)
            .values({ id: space, name: 'Scope', slug: space, createdAt: toDate(wallClockMillis()) })
          yield* seedTeam(db, { workspaceId: space, teamId: requiring, key: 'SCA' })
          yield* seedTeam(db, { workspaceId: space, teamId: other, key: 'SCB' })

          const before = yield* service.getTeamSettings(space, requiring)

          expect(before.agentsStateScope).toBe(false)

          yield* service.updateTeamSettings(space, requiring, {
            agentsStateScope: true,
            expectedRevision: before.revision
          })

          expect((yield* service.getTeamSettings(space, requiring)).agentsStateScope).toBe(true)
          expect((yield* service.getTeamSettings(space, other)).agentsStateScope).toBe(false)
        })
      )
    )
  )

  it.live('changes the scope setting of a Team whose branch templates collide, and still refuses colliding edits', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const service = yield* RepoBindingService
          const space = `${id}-collide`
          const team = `${space}-team`

          yield* db
            .insert(organizations)
            .values({ id: space, name: 'Collide', slug: space, createdAt: toDate(wallClockMillis()) })
          yield* seedTeam(db, { workspaceId: space, teamId: team, key: 'COL' })
          yield* service.getTeamSettings(space, team)
          yield* db
            .update(teamDeliverySettings)
            .set({
              epicBranchTemplate: 'work/{epicTaskKey}',
              isolatedChildBranchTemplate: 'work/{epicTaskKey}/{taskKey}'
            })
            .where(eq(teamDeliverySettings.teamId, team))

          const { revision } = yield* service.getTeamSettings(space, team)

          const updated = yield* service.updateTeamSettings(space, team, {
            agentsStateScope: true,
            expectedRevision: revision
          })

          expect(updated.agentsStateScope).toBe(true)

          const refused = yield* Effect.flip(
            service.updateTeamSettings(space, team, {
              standardBranchTemplate: 'task/{taskKey}',
              expectedRevision: updated.revision
            })
          )

          expect(refused.message).toContain('Branch templates must not name a branch inside another')
        })
      )
    )
  )

  it.live(
    'forgets the platform of a repository added again, changes its settings only for who may, binds a removed one afresh, and moves no other Team’s',
    () =>
      Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const service = yield* RepoBindingService
            const space = `${id}-again`
            const [owning, other] = [`${space}-a`, `${space}-b`]

            yield* db
              .insert(organizations)
              .values({ id: space, name: 'Again', slug: space, createdAt: toDate(wallClockMillis()) })
            yield* seedTeam(db, { workspaceId: space, teamId: owning, key: 'AGA' })
            yield* seedTeam(db, { workspaceId: space, teamId: other, key: 'AGB' })

            const repository = {
              provider: 'github' as const,
              host: 'github.com',
              owner: 'acme',
              name: 'app',
              defaultTargetBranch: 'main'
            }

            const platformOf = Effect.map(
              db.select().from(repoBindings).where(eq(repoBindings.workspaceId, space)),
              rows => rows.map(row => row.projectPlatform)
            )

            const admin = { changeSettings: true }
            const member = { changeSettings: false }

            const elsewhere = {
              ...repository,
              owner: 'Acme',
              name: 'APP',
              teamId: other,
              defaultTargetBranch: 'develop'
            }

            const bound = yield* service.create(space, { ...repository, teamId: owning, pathPrefix: 'app' }, member)

            expect(
              yield* service.create(
                space,
                { ...elsewhere, credentialRefs: [{ kind: 'local_env', envName: 'THEIRS' }] },
                member
              )
            ).toEqual({
              ...bound,
              updatedAt: expect.any(String)
            })

            yield* db.update(repoBindings).set({ projectPlatform: 'windows' }).where(eq(repoBindings.id, bound.id))

            const again = yield* service.create(space, elsewhere, admin)

            expect(again).toMatchObject({
              id: bound.id,
              teamId: owning,
              pathPrefix: 'app',
              defaultTargetBranch: 'develop'
            })
            expect(yield* platformOf).toEqual([null])

            yield* service.remove(space, bound.id)

            expect(yield* service.create(space, { ...repository, teamId: other }, member)).toMatchObject({
              id: bound.id,
              teamId: other,
              status: 'active'
            })

            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, other))

            const hidden = yield* Effect.flip(
              service
                .create(space, repository, admin)
                .pipe(Effect.provideService(TeamReader, { person: `${space}-stranger` }))
            )

            expect(hidden).toMatchObject({ status: 403, message: 'You cannot add this repository' })

            yield* service.remove(space, bound.id)

            const rebound = yield* service
              .create(space, repository, member)
              .pipe(Effect.provideService(TeamReader, { person: `${space}-stranger` }))

            // The private Team keeps its removed binding, and the history that hangs on it.
            expect(rebound.id).not.toBe(bound.id)
            expect(rebound).toMatchObject({ status: 'active' })
            expect(rebound).not.toHaveProperty('teamId')
            expect(yield* db.select().from(repoBindings).where(eq(repoBindings.id, bound.id))).toMatchObject([
              { teamId: other, status: 'disabled' }
            ])
            expect((yield* service.create(space, { ...repository, teamId: other }, admin)).id).toBe(rebound.id)
          })
        )
      )
  )

  it.live('lists for a Runner the repositories whose Runs it may take, before it holds any', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const service = yield* RepoBindingService
          const space = `${id}-served`
          const now = toDate(wallClockMillis())
          const person = `${space}-person`
          const secret = `${space}-secret`

          yield* db.insert(organizations).values({ id: space, name: 'Served', slug: space, createdAt: now })
          yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
          yield* db
            .insert(members)
            .values({ id: `${person}-member`, organizationId: space, userId: person, role: 'member', createdAt: now })
          yield* seedTeam(db, { workspaceId: space, teamId: secret, key: 'SEC' })
          yield* seedTeam(db, { workspaceId: space, teamId: `${space}-open`, key: 'OPN' })
          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, secret))
          yield* db.insert(agentHosts).values({ id: `${space}-host`, createdAt: now, updatedAt: now })

          for (const [name, teamId] of [
            ['anyone', undefined],
            ['open', `${space}-open`],
            ['secret', secret]
          ] as const)
            yield* service.create(
              space,
              {
                ...(teamId === undefined ? undefined : { teamId }),
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                name,
                defaultTargetBranch: 'main'
              },
              { changeSettings: false }
            )

          const served = (name: string, owned: Partial<typeof runners.$inferInsert>) =>
            Effect.gen(function* () {
              const runner = `${space}-${name}`

              yield* db.insert(agents).values({
                id: runner,
                name,
                hostId: `${space}-host`,
                mode: 'autonomous',
                publicKey: '{}',
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(runners).values({
                id: runner,
                workspaceId: space,
                agentIdentityId: runner,
                name,
                capabilitiesJson: {
                  harnesses: [],
                  configWriters: [],
                  sandboxBackends: [],
                  deliveryTools: [],
                  bun: { available: true },
                  secretProviderTypes: []
                },
                ...owned
              })

              return (yield* service.listServed(space, runner)).items.map(binding => binding.name)
            })

          expect(yield* served('team', { scopeKind: 'team', scopeTeamId: secret })).toEqual(['anyone', 'secret'])
          expect(yield* served('shared', { scopeKind: 'workspace', teamAccessMode: 'selected' })).toEqual([])
          expect(
            yield* served('outsider', { scopeKind: 'personal', ownerUserId: person, teamAccessMode: 'all' })
          ).toEqual(['anyone', 'open'])
        })
      )
    )
  )

  it.live('audits a change of delivery mode with who made it, and nothing else', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const service = yield* RepoBindingService

          yield* db
            .insert(organizations)
            .values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: toDate(wallClockMillis()) })
          yield* seedTeam(db, { workspaceId, teamId, key: 'DLV' })

          const actor = { actorType: 'human' as const, actorId: `${id}-ada` }
          const before = yield* service.getTeamSettings(workspaceId, teamId)

          const auto = yield* service.updateTeamSettings(
            workspaceId,
            teamId,
            { delivery: 'auto', expectedRevision: before.revision },
            actor
          )

          // The same mode again, and a change that leaves delivery alone, are not delivery changes.
          const same = yield* service.updateTeamSettings(
            workspaceId,
            teamId,
            { delivery: 'auto', expectedRevision: auto.revision },
            actor
          )

          yield* service.updateTeamSettings(workspaceId, teamId, {
            standardBranchTemplate: 'kitman/{taskKey}',
            expectedRevision: same.revision
          })

          const audited = yield* db.select().from(auditEvents).where(eq(auditEvents.workspaceId, workspaceId))

          expect(audited).toMatchObject([
            {
              actorType: 'human',
              actorId: actor.actorId,
              action: 'team_delivery_changed',
              entityType: 'team',
              entityId: teamId,
              metadataJson: { from: 'gated', to: 'auto' }
            }
          ])

          // A delivery change with nobody to audit is refused.
          const unaudited = yield* Effect.exit(
            service.updateTeamSettings(workspaceId, teamId, { delivery: 'gated', expectedRevision: same.revision + 1 })
          )

          expect(unaudited._tag).toBe('Failure')
        })
      )
    )
  )
})
