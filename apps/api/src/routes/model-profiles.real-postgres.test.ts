import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import {
  createId,
  ModelProfile,
  ModelProfileDeleted,
  ModelProfileHistory,
  ModelProfileList,
  ModelProfileSaved
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import type { JsonObject } from '@kitman/core/runtime-type'
import { agentHosts, agents, members, organizations, runners, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { type ActorContext } from '../auth/actor-context'
import { errorStatus, validationMessage, validationStatus } from '../error-status'
import { ForbiddenError, NotFoundError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { ModelProfileRoutes } from './model-profiles'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `mp-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const teamOpen = `${prefix}-team-open`

const teamPrivate = `${prefix}-team-priv`

const teamOtherWorkspace = `${prefix}-team-other-ws`

const ownerUser = `${prefix}-owner`

const memberUser = `${prefix}-member`

const actorOf = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

const dbLayer = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

const kitmanDbLayer = Layer.effect(
  KitmanDb,
  Effect.map(Db, db => db)
).pipe(Layer.provideMerge(dbLayer))

const accessLayer = Layer.succeed(
  WorkspaceAccessService,
  // SAFETY: test double; ModelProfileRoutes checks requireWorkspaceMember and hiddenTeamIds.
  {
    requireWorkspaceMember: (actor: ActorContext, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new ForbiddenError('Workspace access denied'))
      const userId = actor.actorType === 'human' ? actor.userId : ''

      if (userId !== ownerUser && userId !== memberUser)
        return Effect.fail(new ForbiddenError('Workspace access denied'))

      const role = userId === ownerUser ? ('owner' as const) : ('member' as const)

      return Effect.succeed({
        workspaceRole: role,
        hiddenTeamIds: role === 'owner' ? new Set<string>() : new Set<string>([teamPrivate])
      })
    }
  } as never
)

const teamLayer = Layer.succeed(
  TeamService,
  // SAFETY: test double; returns seeded Teams for this Workspace.
  {
    get: (teamId: string, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new NotFoundError('Team not found'))

      if (teamId === teamOpen) return Effect.succeed({ id: teamOpen, workspaceId: workspaceA })

      if (teamId === teamPrivate) return Effect.succeed({ id: teamPrivate, workspaceId: workspaceA })

      if (teamId === teamOtherWorkspace)
        return Effect.succeed({ id: teamOtherWorkspace, workspaceId: `${prefix}-ws-other` })

      return Effect.fail(new NotFoundError('Team not found'))
    }
  } as never
)

const appLayer = Layer.mergeAll(kitmanDbLayer, accessLayer, teamLayer)

contract('model-profiles API real-postgres contract', () => {
  const runtime = ManagedRuntime.make(appLayer)

  const makeApp = (actor: ActorContext) =>
    new Elysia()
      .onError(({ error, set }) => {
        if (error instanceof Error && 'code' in error && error.code === 'VALIDATION') {
          set.status = validationStatus(error)

          return { error: { code: 'validation_failed', message: validationMessage(error) } }
        }

        set.status = errorStatus(error)

        return {
          error: {
            code: error instanceof Error && 'code' in error ? String(error.code) : 'internal',
            message: error instanceof Error ? error.message : 'Internal error'
          }
        }
      })
      .derive(() => ({
        actor,
        run: <A, E>(effect: Effect.Effect<A, E, KitmanDb | TeamService | WorkspaceAccessService>) =>
          runtime.runPromise(effect)
      }))
      .group('/v1', app => app.use(ModelProfileRoutes))

  const ownerApp = makeApp(actorOf(ownerUser))
  const memberApp = makeApp(actorOf(memberUser))

  const req = (app: typeof ownerApp, method: string, path: string, body?: JsonObject) =>
    Effect.promise(() =>
      app.handle(
        new Request(`http://localhost${path}`, {
          method,
          ...(body === undefined
            ? undefined
            : {
                headers: { 'content-type': 'application/json' },
                body: encodeUnknownJsonStringSync(body)
              })
        })
      )
    )

  const readJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, response: Response) =>
    Effect.promise(() => response.json()).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)))

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* db.insert(organizations).values({
          id: workspaceA,
          name: 'Model Profile Test WS',
          slug: workspaceA,
          createdAt: now
        })

        yield* db.insert(users).values([
          { id: ownerUser, name: 'Owner', email: `${ownerUser}@example.test`, emailVerified: true },
          { id: memberUser, name: 'Member', email: `${memberUser}@example.test`, emailVerified: true }
        ])

        yield* db.insert(members).values([
          { id: `${prefix}-m1`, organizationId: workspaceA, userId: ownerUser, role: 'owner', createdAt: now },
          { id: `${prefix}-m2`, organizationId: workspaceA, userId: memberUser, role: 'member', createdAt: now }
        ])

        yield* db.insert(teams).values([
          { id: teamOpen, organizationId: workspaceA, name: 'Open', visibility: 'workspace', createdAt: now },
          {
            id: teamPrivate,
            organizationId: workspaceA,
            name: 'Private',
            visibility: 'private',
            createdAt: now
          }
        ])

        yield* db.insert(agentHosts).values({
          id: `${prefix}-host-1`,
          name: 'mini-1',
          userId: ownerUser,
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(agents).values({
          id: `${prefix}-agent-1`,
          name: 'mini-1',
          hostId: `${prefix}-host-1`,
          publicKey: '{}',
          mode: 'autonomous',
          status: 'active',
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(runners).values({
          id: `${prefix}-runner-1`,
          workspaceId: workspaceA,
          name: 'mini-1',
          agentIdentityId: `${prefix}-agent-1`,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          status: 'active',
          labels: [],
          problemsJson: [],
          role: null,
          lastHeartbeatAt: now,
          capabilitiesJson: {
            harnesses: ['antigravity', 'codex'],
            configWriters: [],
            sandboxBackends: [],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: [],
            harnessModels: [
              {
                harness: 'antigravity',
                listedAt: '2026-12-31T12:00:00.000Z',
                models: [
                  { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon Low' },
                  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon Medium' },
                  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon High' }
                ]
              },
              {
                harness: 'codex',
                listedAt: '2026-12-31T12:00:00.000Z',
                models: 'unknown',
                why: 'no_list_command'
              }
            ]
          }
        })
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db.delete(organizations).where(eq(organizations.id, workspaceA))
          yield* db.delete(agents).where(eq(agents.id, `${prefix}-agent-1`))
          yield* db.delete(agentHosts).where(eq(agentHosts.id, `${prefix}-host-1`))
          yield* db.delete(users).where(eq(users.id, ownerUser))
          yield* db.delete(users).where(eq(users.id, memberUser))
        })
      )
      .then(() => runtime.dispose())
  )

  it.live('creates, updates, deletes (3 revisions), keeps history readable, and restores (4th revision)', () =>
    Effect.gen(function* () {
      const createRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        name: 'neon',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'medium'
      })

      expect(createRes.status).toBe(200)
      const created = yield* readJson(ModelProfileSaved, createRes)

      expect(created.profile.revision).toBe(1)
      expect(created.profile.createdBy).toBe(ownerUser)
      expect(created.warnings).toEqual([])

      const duplicateRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        name: 'neon',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'medium'
      })

      expect(duplicateRes.status).toBe(409)

      const updateRes = yield* req(ownerApp, 'PATCH', `/v1/workspaces/${workspaceA}/model-profiles/neon`, {
        effort: 'xhigh'
      })

      expect(updateRes.status).toBe(200)
      const updated = yield* readJson(ModelProfileSaved, updateRes)

      expect(updated.profile.revision).toBe(2)
      expect(updated.warnings).toHaveLength(1)
      expect(updated.warnings[0]?.code).toBe('model_not_offered')
      expect(updated.warnings[0]?.message).toContain('gemini-4-neon-low')
      expect(updated.warnings[0]?.message).toContain('gemini-4-neon-medium')
      expect(updated.warnings[0]?.message).toContain('gemini-4-neon-high')

      const deleteRes = yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/model-profiles/neon`)

      expect(deleteRes.status).toBe(200)
      const deleted = yield* readJson(ModelProfileDeleted, deleteRes)

      expect(deleted.revision).toBe(3)
      expect(deleted.deleted).toBe(true)

      const showDeletedRes = yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/model-profiles/neon`)

      expect(showDeletedRes.status).toBe(404)

      const historyRes = yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/model-profiles/neon/history`)

      expect(historyRes.status).toBe(200)
      const history = yield* readJson(ModelProfileHistory, historyRes)

      expect(history.deleted).toBe(true)
      expect(history.items.map(item => [item.revision, item.action, item.createdBy])).toEqual([
        [1, 'created', ownerUser],
        [2, 'updated', ownerUser],
        [3, 'deleted', ownerUser]
      ])

      for (const item of history.items) expect(Date.parse(item.createdAt)).toBeGreaterThan(0)

      const restoreRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles/neon/restore`, {
        revision: 1
      })

      expect(restoreRes.status).toBe(200)
      const restored = yield* readJson(ModelProfileSaved, restoreRes)

      expect(restored.profile.revision).toBe(4)
      expect(restored.profile.effort).toBe('medium')
      expect(restored.warnings).toEqual([])

      const historyAfterRestoreRes = yield* req(
        ownerApp,
        'GET',
        `/v1/workspaces/${workspaceA}/model-profiles/neon/history`
      )

      const historyAfterRestore = yield* readJson(ModelProfileHistory, historyAfterRestoreRes)

      expect(historyAfterRestore.deleted).toBe(false)
      expect(historyAfterRestore.items.map(item => [item.revision, item.action, item.restoredFromRevision])).toEqual([
        [1, 'created', undefined],
        [2, 'updated', undefined],
        [3, 'deleted', undefined],
        [4, 'restored', 1]
      ])
    })
  )

  it.live(
    'warns when harness list is unknown, warns when no runner offers harness, and refuses unknown harness id',
    () =>
      Effect.gen(function* () {
        const unknownListRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
          name: 'sol',
          harness: 'codex',
          model: 'gpt-5-codex'
        })

        expect(unknownListRes.status).toBe(200)
        const unknownListSaved = yield* readJson(ModelProfileSaved, unknownListRes)

        expect(unknownListSaved.warnings[0]?.code).toBe('harness_models_unknown')
        expect(unknownListSaved.warnings[0]?.message.toLowerCase()).toContain('could not check')

        const noRunnerRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
          name: 'opus',
          harness: 'claude',
          model: 'claude-opus-4-6'
        })

        expect(noRunnerRes.status).toBe(200)
        const noRunnerSaved = yield* readJson(ModelProfileSaved, noRunnerRes)

        expect(noRunnerSaved.warnings[0]?.code).toBe('harness_not_offered')

        const badHarnessRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
          name: 'bogus',
          harness: 'not-a-harness',
          model: 'foo'
        })

        expect(badHarnessRes.status).toBe(400)
      })
  )

  it.live('enforces Input Defaults edit permissions, ADR-0076 private Team visibility, and Team shadowing', () =>
    Effect.gen(function* () {
      const deniedWrite = yield* req(memberApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        name: 'member-ws',
        harness: 'codex',
        model: 'gpt-5-codex'
      })

      expect(deniedWrite.status).toBe(403)

      const memberRead = yield* req(memberApp, 'GET', `/v1/workspaces/${workspaceA}/model-profiles/opus`)

      expect(memberRead.status).toBe(200)

      const teamShadowCreate = yield* req(memberApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        teamId: teamOpen,
        name: 'opus',
        harness: 'codex',
        model: 'gpt-5-codex'
      })

      expect(teamShadowCreate.status).toBe(200)

      const teamShowRes = yield* req(
        memberApp,
        'GET',
        `/v1/workspaces/${workspaceA}/model-profiles/opus?teamId=${teamOpen}`
      )

      const teamShow = yield* readJson(ModelProfile, teamShowRes)

      expect(teamShow.owner.teamId).toBe(teamOpen)
      expect(teamShow.harness).toBe('codex')

      const teamListRes = yield* req(memberApp, 'GET', `/v1/workspaces/${workspaceA}/model-profiles?teamId=${teamOpen}`)
      const teamList = yield* readJson(ModelProfileList, teamListRes)

      expect(teamList.items.find(p => p.name === 'opus')?.owner.teamId).toBe(teamOpen)

      const privateCreate = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        teamId: teamPrivate,
        name: 'secret-profile',
        harness: 'codex',
        model: 'gpt-5-codex'
      })

      expect(privateCreate.status).toBe(200)

      const outsiderReadList = yield* req(
        memberApp,
        'GET',
        `/v1/workspaces/${workspaceA}/model-profiles?teamId=${teamPrivate}`
      )

      expect(outsiderReadList.status).toBe(404)

      const outsiderReadShow = yield* req(
        memberApp,
        'GET',
        `/v1/workspaces/${workspaceA}/model-profiles/secret-profile?teamId=${teamPrivate}`
      )

      expect(outsiderReadShow.status).toBe(404)

      const outsiderReadHistory = yield* req(
        memberApp,
        'GET',
        `/v1/workspaces/${workspaceA}/model-profiles/secret-profile/history?teamId=${teamPrivate}`
      )

      expect(outsiderReadHistory.status).toBe(404)

      const outsiderCreate = yield* req(memberApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        teamId: teamPrivate,
        name: 'secret-profile-2',
        harness: 'codex',
        model: 'gpt-5-codex'
      })

      expect(outsiderCreate.status).toBe(404)

      const outsiderUpdate = yield* req(
        memberApp,
        'PATCH',
        `/v1/workspaces/${workspaceA}/model-profiles/secret-profile`,
        { teamId: teamPrivate, model: 'gpt-5-codex-mini' }
      )

      expect(outsiderUpdate.status).toBe(404)

      const outsiderDelete = yield* req(
        memberApp,
        'DELETE',
        `/v1/workspaces/${workspaceA}/model-profiles/secret-profile?teamId=${teamPrivate}`
      )

      expect(outsiderDelete.status).toBe(404)

      const outsiderRestore = yield* req(
        memberApp,
        'POST',
        `/v1/workspaces/${workspaceA}/model-profiles/secret-profile/restore`,
        { teamId: teamPrivate, revision: 1 }
      )

      expect(outsiderRestore.status).toBe(404)

      const crossWsRead = yield* req(
        ownerApp,
        'GET',
        `/v1/workspaces/${workspaceA}/model-profiles?teamId=${teamOtherWorkspace}`
      )

      expect(crossWsRead.status).toBe(404)

      const crossWsCreate = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        teamId: teamOtherWorkspace,
        name: 'cross-ws',
        harness: 'codex',
        model: 'gpt-5-codex'
      })

      expect(crossWsCreate.status).toBe(404)
    })
  )

  it.live(
    'refuses restoring a deleted revision and recreates a deleted profile with same id and monotonic revision',
    () =>
      Effect.gen(function* () {
        const createRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
          name: 'lifecycle',
          harness: 'codex',
          model: 'gpt-5-codex',
          effort: 'low'
        })

        expect(createRes.status).toBe(200)
        const created = yield* readJson(ModelProfileSaved, createRes)

        const deleteRes = yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/model-profiles/lifecycle`)

        expect(deleteRes.status).toBe(200)
        const deleted = yield* readJson(ModelProfileDeleted, deleteRes)

        expect(deleted.revision).toBe(2)

        const restoreDeletedRes = yield* req(
          ownerApp,
          'POST',
          `/v1/workspaces/${workspaceA}/model-profiles/lifecycle/restore`,
          { revision: 2 }
        )

        expect(restoreDeletedRes.status).toBe(400)
        const restoreDeletedErr = yield* Effect.promise(() => restoreDeletedRes.json())

        expect(restoreDeletedErr).toMatchObject({ error: { code: 'model_profile_revision_deleted' } })

        const recreateRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
          name: 'lifecycle',
          harness: 'antigravity',
          model: 'gemini-4-neon',
          effort: 'high'
        })

        expect(recreateRes.status).toBe(200)
        const recreated = yield* readJson(ModelProfileSaved, recreateRes)

        expect(recreated.profile.id).toBe(created.profile.id)
        expect(recreated.profile.revision).toBe(3)
        expect(recreated.profile.harness).toBe('antigravity')
        expect(recreated.warnings).toEqual([])

        const historyRes = yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/model-profiles/lifecycle/history`)

        expect(historyRes.status).toBe(200)
        const history = yield* readJson(ModelProfileHistory, historyRes)

        expect(history.profileId).toBe(created.profile.id)
        expect(history.deleted).toBe(false)
        expect(history.items.map(item => [item.revision, item.action])).toEqual([
          [1, 'created'],
          [2, 'deleted'],
          [3, 'created']
        ])
      })
  )

  it.live('serializes concurrent creates, updates, recreates, and restores without 500 or raw 23505', () =>
    Effect.gen(function* () {
      const wsCreateResponses = yield* Effect.all(
        Array.from({ length: 5 }, (_, idx) =>
          req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
            name: 'race-ws',
            harness: 'codex',
            model: `gpt-5-codex-${idx}`
          })
        ),
        { concurrency: 'unbounded' }
      )

      const wsCreateStatuses = wsCreateResponses.map(r => r.status).sort((a, b) => a - b)

      expect(wsCreateStatuses).toEqual([200, 409, 409, 409, 409])

      for (const r of wsCreateResponses.filter(res => res.status === 409)) {
        const body = yield* Effect.promise(() => r.json())

        expect(body).toMatchObject({ error: { code: 'model_profile_name_taken' } })
      }

      const teamCreateResponses = yield* Effect.all(
        Array.from({ length: 3 }, () =>
          req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
            teamId: teamOpen,
            name: 'race-team',
            harness: 'codex',
            model: 'gpt-5-codex'
          })
        ),
        { concurrency: 'unbounded' }
      )

      expect(teamCreateResponses.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 409, 409])

      const updateResponses = yield* Effect.all(
        Array.from({ length: 5 }, (_, idx) =>
          req(ownerApp, 'PATCH', `/v1/workspaces/${workspaceA}/model-profiles/race-ws`, {
            model: `gpt-5-codex-u${idx}`
          })
        ),
        { concurrency: 'unbounded' }
      )

      expect(updateResponses.map(r => r.status)).toEqual([200, 200, 200, 200, 200])

      const updatedRevisions = (yield* Effect.forEach(updateResponses, r => readJson(ModelProfileSaved, r)))
        .map(saved => saved.profile.revision)
        .sort((a, b) => a - b)

      expect(updatedRevisions).toEqual([2, 3, 4, 5, 6])

      const deleteRes = yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/model-profiles/race-ws`)

      expect(deleteRes.status).toBe(200)
      const deleted = yield* readJson(ModelProfileDeleted, deleteRes)

      expect(deleted.revision).toBe(7)

      const recreateResponses = yield* Effect.all(
        Array.from({ length: 3 }, () =>
          req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
            name: 'race-ws',
            harness: 'codex',
            model: 'gpt-5-codex-reborn'
          })
        ),
        { concurrency: 'unbounded' }
      )

      expect(recreateResponses.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 409, 409])
      const wonRecreate = recreateResponses.find(r => r.status === 200)

      expect(wonRecreate).toBeDefined()

      if (wonRecreate === undefined) throw new Error('expected one recreate to succeed')
      const recreated = yield* readJson(ModelProfileSaved, wonRecreate)

      expect(recreated.profile.id).toBe(deleted.id)
      expect(recreated.profile.revision).toBe(8)

      const restoreResponses = yield* Effect.all(
        Array.from({ length: 3 }, () =>
          req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles/race-ws/restore`, {
            revision: 1
          })
        ),
        { concurrency: 'unbounded' }
      )

      expect(restoreResponses.map(r => r.status)).toEqual([200, 200, 200])

      const restoredRevisions = (yield* Effect.forEach(restoreResponses, r => readJson(ModelProfileSaved, r)))
        .map(saved => saved.profile.revision)
        .sort((a, b) => a - b)

      expect(restoredRevisions).toEqual([9, 10, 11])
    })
  )
})
