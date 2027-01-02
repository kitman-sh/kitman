import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import {
  AgentRule,
  AgentRuleDeleted,
  AgentRuleHistory,
  AgentRuleList,
  createId,
  ModelProfileDeleted,
  ModelProfileSaved
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import { kitBundles, kits, kitVersions, members, organizations, teams, users } from '@kitman/db'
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
import { AgentRuleRoutes } from './agent-rules'
import { ModelProfileRoutes } from './model-profiles'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `ar-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const teamOpen = `${prefix}-team-open`

const teamOther = `${prefix}-team-other`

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
  // SAFETY: test double; AgentRuleRoutes and ModelProfileRoutes check requireWorkspaceMember and hiddenTeamIds.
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

      if (teamId === teamOther) return Effect.succeed({ id: teamOther, workspaceId: workspaceA })

      if (teamId === teamPrivate) return Effect.succeed({ id: teamPrivate, workspaceId: workspaceA })

      if (teamId === teamOtherWorkspace)
        return Effect.succeed({ id: teamOtherWorkspace, workspaceId: `${prefix}-ws-other` })

      return Effect.fail(new NotFoundError('Team not found'))
    }
  } as never
)

const appLayer = Layer.mergeAll(kitmanDbLayer, accessLayer, teamLayer)

contract('agent-rules API real-postgres contract', () => {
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
      .group('/v1', app => app.use(ModelProfileRoutes).use(AgentRuleRoutes))

  const ownerApp = makeApp(actorOf(ownerUser))
  const memberApp = makeApp(actorOf(memberUser))

  const req = (app: typeof ownerApp, method: string, path: string, body?: JsonObject) =>
    Effect.promise(() =>
      app.handle(
        new Request(`http://kitman.test${path}`, {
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

  const ErrorBody = Schema.Struct({
    error: Schema.Struct({ code: Schema.String, message: Schema.String })
  })

  const readJson = <S extends Schema.Top>(schema: S, res: Response) =>
    Effect.promise(() => res.json()).pipe(Effect.flatMap(value => Schema.decodeUnknownEffect(schema)(value)))

  const createProfile = (body: JsonObject) =>
    Effect.gen(function* () {
      const res = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, body)

      expect(res.status).toBe(200)

      return yield* readJson(ModelProfileSaved, res)
    })

  beforeAll(() =>
    runtime.runPromise(
      KitmanDb.use(db =>
        Effect.gen(function* () {
          const now = yield* currentDate

          yield* db.insert(organizations).values([
            { id: workspaceA, name: 'AR WS A', slug: workspaceA, createdAt: now },
            { id: `${prefix}-ws-other`, name: 'AR WS Other', slug: `${prefix}-ws-other`, createdAt: now }
          ])
          yield* db.insert(users).values([
            { id: ownerUser, name: 'Owner', email: `${ownerUser}@example.test` },
            { id: memberUser, name: 'Member', email: `${memberUser}@example.test` }
          ])
          yield* db.insert(members).values([
            { id: `${prefix}-m-owner`, organizationId: workspaceA, userId: ownerUser, role: 'owner', createdAt: now },
            { id: `${prefix}-m-mem`, organizationId: workspaceA, userId: memberUser, role: 'member', createdAt: now }
          ])
          yield* db.insert(teams).values([
            { id: teamOpen, name: 'Open', organizationId: workspaceA, createdAt: now },
            { id: teamOther, name: 'Other', organizationId: workspaceA, createdAt: now },
            { id: teamPrivate, name: 'Private', organizationId: workspaceA, createdAt: now },
            {
              id: teamOtherWorkspace,
              name: 'Other WS Team',
              organizationId: `${prefix}-ws-other`,
              createdAt: now
            }
          ])
        })
      )
    )
  )

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db.delete(organizations).where(eq(organizations.id, workspaceA))
            yield* db.delete(organizations).where(eq(organizations.id, `${prefix}-ws-other`))
            yield* db.delete(users).where(eq(users.id, ownerUser))
            yield* db.delete(users).where(eq(users.id, memberUser))
          })
        )
      )
      .then(() => runtime.dispose())
  )

  it.live('supports create, update, reorder (moved rules only), delete, history, and restore', () =>
    Effect.gen(function* () {
      yield* createProfile({ name: 'opus', harness: 'claude', model: 'claude-opus-4-6' })
      yield* createProfile({ name: 'sonnet', harness: 'claude', model: 'claude-sonnet-4-6' })

      const r1Res = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { agent: 'code-reviewer' },
        set: { candidates: ['opus', { harness: 'codex', model: 'gpt-5-codex' }], effort: 'medium' }
      })

      expect(r1Res.status).toBe(200)
      const r1 = yield* readJson(AgentRule, r1Res)

      expect(r1.position).toBe(0)
      expect(r1.revision).toBe(1)

      const r2Res = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { role: 'planner', loop: 'build' },
        set: { candidates: ['sonnet'] }
      })

      expect(r2Res.status).toBe(200)
      const r2 = yield* readJson(AgentRule, r2Res)

      expect(r2.position).toBe(1)

      const r3Res = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: {},
        set: { effort: 'low' }
      })

      expect(r3Res.status).toBe(200)
      const r3 = yield* readJson(AgentRule, r3Res)

      expect(r3.position).toBe(2)

      // Update keeps omitted candidates and updates only effort
      const updRes = yield* req(ownerApp, 'PATCH', `/v1/workspaces/${workspaceA}/agent-rules/${r1.id}`, {
        set: { effort: 'high' }
      })

      expect(updRes.status).toBe(200)
      const upd = yield* readJson(AgentRule, updRes)

      expect(upd.revision).toBe(2)
      expect(upd.set).toEqual({
        candidates: ['opus', { harness: 'codex', model: 'gpt-5-codex' }],
        effort: 'high'
      })

      // Clear candidates while keeping effort
      const clearRes = yield* req(ownerApp, 'PATCH', `/v1/workspaces/${workspaceA}/agent-rules/${r1.id}`, {
        set: { candidates: null }
      })

      expect(clearRes.status).toBe(200)
      const cleared = yield* readJson(AgentRule, clearRes)

      expect(cleared.revision).toBe(3)
      expect(cleared.set).toEqual({ effort: 'high' })

      // Reorder: swap r1 and r2, leave r3 at position 2 -> only r1 and r2 get reordered revisions
      const badReorder = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules/reorder`, {
        ruleIds: [r2.id, r1.id]
      })

      expect(badReorder.status).toBe(400)

      const reorderRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules/reorder`, {
        ruleIds: [r2.id, r1.id, r3.id]
      })

      expect(reorderRes.status).toBe(200)
      const reordered = yield* readJson(AgentRuleList, reorderRes)

      expect(reordered.items.map(item => [item.id, item.position])).toEqual([
        [r2.id, 0],
        [r1.id, 1],
        [r3.id, 2]
      ])

      const r3HistRes = yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/agent-rules/${r3.id}/history`)
      const r3Hist = yield* readJson(AgentRuleHistory, r3HistRes)

      expect(r3Hist.items.map(item => item.action)).toEqual(['created'])

      const r2HistRes = yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/agent-rules/${r2.id}/history`)
      const r2Hist = yield* readJson(AgentRuleHistory, r2HistRes)

      expect(r2Hist.items.map(item => [item.revision, item.action, item.position])).toEqual([
        [1, 'created', 1],
        [2, 'reordered', 0]
      ])

      // Delete r1 and confirm history stays readable
      const delRes = yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/agent-rules/${r1.id}`)

      expect(delRes.status).toBe(200)
      const deleted = yield* readJson(AgentRuleDeleted, delRes)

      expect(deleted.revision).toBe(5)

      const showDeleted = yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/agent-rules/${r1.id}`)

      expect(showDeleted.status).toBe(404)

      const delHistRes = yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/agent-rules/${r1.id}/history`)
      const delHist = yield* readJson(AgentRuleHistory, delHistRes)

      expect(delHist.deleted).toBe(true)
      expect(delHist.items.map(item => [item.revision, item.action])).toEqual([
        [1, 'created'],
        [2, 'updated'],
        [3, 'updated'],
        [4, 'reordered'],
        [5, 'deleted']
      ])

      // Cannot restore the deleted revision itself
      const restoreDeleted = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules/${r1.id}/restore`, {
        revision: 5
      })

      expect(restoreDeleted.status).toBe(400)
      expect(yield* Effect.promise(() => restoreDeleted.json())).toMatchObject({
        error: { code: 'agent_rule_revision_deleted' }
      })

      // Restore rev 1 writes rev 6 and brings r1 back with original candidates
      const restoreRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules/${r1.id}/restore`, {
        revision: 1
      })

      expect(restoreRes.status).toBe(200)
      const restored = yield* readJson(AgentRule, restoreRes)

      expect(restored.revision).toBe(6)
      expect(restored.set).toEqual({
        candidates: ['opus', { harness: 'codex', model: 'gpt-5-codex' }],
        effort: 'medium'
      })

      // Clean up rules created in this test so later tests have a clean slate
      yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/agent-rules/${r1.id}`)
      yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/agent-rules/${r2.id}`)
      yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/agent-rules/${r3.id}`)
    })
  )

  it.live('refuses missing profiles and unknown harnesses, and enforces Owner permissions and ADR-0076', () =>
    Effect.gen(function* () {
      const missingRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { agent: 'coder' },
        set: { candidates: ['does-not-exist'] }
      })

      expect(missingRes.status).toBe(400)
      expect(yield* Effect.promise(() => missingRes.json())).toMatchObject({
        error: { code: 'model_profile_missing' }
      })

      const unknownHarnessRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { agent: 'coder' },
        set: { candidates: [{ harness: 'not-a-harness', model: 'foo' }] }
      })

      expect(unknownHarnessRes.status).toBe(400)
      expect(yield* Effect.promise(() => unknownHarnessRes.json())).toMatchObject({
        error: { code: 'unknown_harness' }
      })

      // Team-only profile cannot be referenced by a Workspace rule
      yield* createProfile({ teamId: teamOpen, name: 'team-only', harness: 'codex', model: 'gpt-5-codex' })

      const wsUsingTeamProfile = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { agent: 'coder' },
        set: { candidates: ['team-only'] }
      })

      expect(wsUsingTeamProfile.status).toBe(400)

      // Member can read Workspace rules, forbidden to edit Workspace rules
      const memRead = yield* req(memberApp, 'GET', `/v1/workspaces/${workspaceA}/agent-rules`)

      expect(memRead.status).toBe(200)

      const memCreate = yield* req(memberApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { agent: 'coder' },
        set: { effort: 'high' }
      })

      expect(memCreate.status).toBe(403)

      // Private Team rules return 404 to non-members; cross-workspace teamId returns 404
      const privCreate = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        teamId: teamPrivate,
        match: { agent: 'coder' },
        set: { effort: 'low' }
      })

      expect(privCreate.status).toBe(200)
      const privRule = yield* readJson(AgentRule, privCreate)

      expect(
        (yield* req(memberApp, 'GET', `/v1/workspaces/${workspaceA}/agent-rules?teamId=${teamPrivate}`)).status
      ).toBe(404)
      expect(
        (yield* req(memberApp, 'GET', `/v1/workspaces/${workspaceA}/agent-rules/${privRule.id}?teamId=${teamPrivate}`))
          .status
      ).toBe(404)
      expect(
        (yield* req(memberApp, 'PATCH', `/v1/workspaces/${workspaceA}/agent-rules/${privRule.id}`, {
          teamId: teamPrivate,
          set: { effort: 'high' }
        })).status
      ).toBe(404)
      expect(
        (yield* req(
          memberApp,
          'DELETE',
          `/v1/workspaces/${workspaceA}/agent-rules/${privRule.id}?teamId=${teamPrivate}`
        )).status
      ).toBe(404)
      expect(
        (yield* req(ownerApp, 'GET', `/v1/workspaces/${workspaceA}/agent-rules?teamId=${teamOtherWorkspace}`)).status
      ).toBe(404)
    })
  )

  it.live('guards Model Profile deletion against referencing Workspace and Team rules', () =>
    Effect.gen(function* () {
      yield* createProfile({ name: 'shared', harness: 'claude', model: 'claude-opus-4-6' })
      yield* createProfile({ teamId: teamOpen, name: 'shared', harness: 'codex', model: 'gpt-5-codex' })
      yield* createProfile({ teamId: teamOther, name: 'local-only', harness: 'codex', model: 'gpt-5-codex' })

      // Team Open rule names 'shared' (shadowed by Team Open's own 'shared')
      const openRuleRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        teamId: teamOpen,
        match: { agent: 'reviewer' },
        set: { candidates: ['shared'] }
      })

      expect(openRuleRes.status).toBe(200)
      const openRule = yield* readJson(AgentRule, openRuleRes)

      // Team Other rule names 'shared' (NO shadow -> blocks Workspace delete!)
      const otherRuleRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        teamId: teamOther,
        match: { agent: 'implementer' },
        set: { candidates: ['shared'] }
      })

      expect(otherRuleRes.status).toBe(200)
      const otherRule = yield* readJson(AgentRule, otherRuleRes)

      // Team Other rule names 'local-only' (no Workspace profile -> blocks Team delete!)
      const localRuleRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        teamId: teamOther,
        match: { role: 'planner' },
        set: { candidates: ['local-only'] }
      })

      expect(localRuleRes.status).toBe(200)
      const localRule = yield* readJson(AgentRule, localRuleRes)

      // 1. Deleting Workspace 'shared' is refused because Team Other has no shadow
      const wsDelBlocked = yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/model-profiles/shared`)

      expect(wsDelBlocked.status).toBe(409)
      const wsDelErr = yield* readJson(ErrorBody, wsDelBlocked)

      expect(wsDelErr.error.code).toBe('model_profile_in_use')
      expect(wsDelErr.error.message).toContain(otherRule.id)

      // 2. Deleting Team Other's 'local-only' is refused naming localRule
      const teamLocalBlocked = yield* req(
        ownerApp,
        'DELETE',
        `/v1/workspaces/${workspaceA}/model-profiles/local-only?teamId=${teamOther}`
      )

      expect(teamLocalBlocked.status).toBe(409)

      const localErr = yield* readJson(ErrorBody, teamLocalBlocked)

      expect(localErr.error.code).toBe('model_profile_in_use')
      expect(localErr.error.message).toContain(localRule.id)

      // 3. Deleting Team Open's shadow 'shared' SUCCEEDS and names openRule as now resolving to Workspace Profile
      const shadowDelRes = yield* req(
        ownerApp,
        'DELETE',
        `/v1/workspaces/${workspaceA}/model-profiles/shared?teamId=${teamOpen}`
      )

      expect(shadowDelRes.status).toBe(200)
      const shadowDel = yield* readJson(ModelProfileDeleted, shadowDelRes)

      expect(shadowDel.shadowedRules).toEqual([
        {
          id: openRule.id,
          owner: { workspaceId: workspaceA, teamId: teamOpen },
          summary: 'agent=reviewer'
        }
      ])

      // 4. After deleting Team Other's rule AND Team Open's rule, deleting Workspace 'shared' succeeds
      yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/agent-rules/${otherRule.id}?teamId=${teamOther}`)
      yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/agent-rules/${openRule.id}?teamId=${teamOpen}`)

      const wsDelOk = yield* req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/model-profiles/shared`)

      expect(wsDelOk.status).toBe(200)
    })
  )

  it.live('serializes concurrent rule creation and Workspace Profile deletion with zero TOCTOU', () =>
    Effect.gen(function* () {
      yield* createProfile({ name: 'race-prof', harness: 'claude', model: 'claude-sonnet-4-6' })

      const [delRes, createRes] = yield* Effect.all(
        [
          req(ownerApp, 'DELETE', `/v1/workspaces/${workspaceA}/model-profiles/race-prof`),
          req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
            teamId: teamOther,
            match: { agent: 'race-agent' },
            set: { candidates: ['race-prof'] }
          })
        ],
        { concurrency: 'unbounded' }
      )

      // Never both 200 and never 500:
      // Either delete won first (200) and rule create failed (400 model_profile_missing),
      // OR rule create won first (200) and delete was refused (409 model_profile_in_use).
      const outcomes = [delRes.status, createRes.status]

      expect(outcomes).not.toEqual([200, 200])
      expect(outcomes).not.toContain(500)

      if (delRes.status === 200) {
        expect(createRes.status).toBe(400)
        expect(yield* Effect.promise(() => createRes.json())).toMatchObject({
          error: { code: 'model_profile_missing' }
        })
      } else {
        expect(delRes.status).toBe(409)
        expect(createRes.status).toBe(200)
        expect(yield* Effect.promise(() => delRes.json())).toMatchObject({
          error: { code: 'model_profile_in_use' }
        })
      }
    })
  )

  it.live('validates Kit skills on edit/restore and refuses security fields in the schema', () =>
    Effect.gen(function* () {
      const insertKitWithSkills = (name: string, skillNames: readonly string[], teamId?: string) =>
        Effect.promise(() =>
          runtime.runPromise(
            KitmanDb.use(db =>
              Effect.gen(function* () {
                const now = yield* currentDate

                const archive = encodeJsonStringSync({
                  setup: {
                    skills: skillNames.map(skill => ({
                      name: skill,
                      policy: 'recommended',
                      source: { kind: 'local_path', path: `skills/${skill}` }
                    }))
                  },
                  files: Object.fromEntries(skillNames.map(skill => [`skills/${skill}/SKILL.md`, { utf8: skill }]))
                })

                const setupBytes = new TextEncoder().encode(archive)
                const setupDigest = digestSha256(setupBytes, 'hex')
                const bundleBytes = new TextEncoder().encode(`bundle-${name}`)
                const bundleDigest = digestSha256(bundleBytes, 'hex')

                yield* db
                  .insert(kitBundles)
                  .values([
                    { digest: setupDigest, bundle: Buffer.from(setupBytes) },
                    { digest: bundleDigest, bundle: Buffer.from(bundleBytes) }
                  ])
                  .onConflictDoNothing()

                const kitId = createId()

                yield* db.insert(kits).values({
                  id: kitId,
                  workspaceId: workspaceA,
                  ...(teamId === undefined ? { layer: 'workspace' } : { teamId, layer: 'team' }),
                  source: 'deploy',
                  name
                })

                yield* db.insert(kitVersions).values({
                  id: createId(),
                  kitId,
                  number: 1,
                  bundleDigest,
                  declarationsJson: {
                    loops: [],
                    agents: {},
                    carried: [{ name, version: '1.0.0', setup: setupDigest, loops: [], agents: [] }]
                  },
                  protocolVersion: 1,
                  clean: true,
                  deployedByActorType: 'human',
                  deployedByActorId: ownerUser,
                  deployedForUserId: ownerUser,
                  deployedAt: now,
                  status: 'current'
                })
              })
            )
          )
        )

      yield* insertKitWithSkills(`${prefix}-ws-kit`, ['tdd', 'research'])
      yield* insertKitWithSkills(`${prefix}-team-kit`, ['team-only-skill'], teamOpen)

      // Refuses unknown skill on Workspace rule and names the Workspace Kits' skills
      const unknownWsSkill = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { agent: 'coder' },
        set: { skills: { add: ['no-such-skill'] } }
      })

      expect(unknownWsSkill.status).toBe(400)
      const unknownWsBody = yield* Effect.promise(() => unknownWsSkill.json())

      expect(unknownWsBody).toMatchObject({
        error: {
          code: 'unknown_kit_skill'
        }
      })
      expect(encodeUnknownJsonStringSync(unknownWsBody)).toContain('research')
      expect(encodeUnknownJsonStringSync(unknownWsBody)).toContain('tdd')

      // Workspace rule cannot reference a Team-only skill
      const wsTeamSkill = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { agent: 'coder' },
        set: { skills: { remove: ['team-only-skill'] } }
      })

      expect(wsTeamSkill.status).toBe(400)
      expect(yield* Effect.promise(() => wsTeamSkill.json())).toMatchObject({
        error: { code: 'unknown_kit_skill' }
      })

      // Team rule CAN reference both Workspace and Team Kit skills + instructions
      const teamRuleRes = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        teamId: teamOpen,
        match: { agent: 'coder' },
        set: {
          skills: { add: ['tdd', 'team-only-skill'], remove: ['research'] },
          instructions: [{ section: '## House rules', mode: 'append', text: 'Keep diffs focused.' }]
        }
      })

      expect(teamRuleRes.status).toBe(200)
      const teamRule = yield* readJson(AgentRule, teamRuleRes)

      expect(teamRule.set).toEqual({
        skills: { add: ['tdd', 'team-only-skill'], remove: ['research'] },
        instructions: [{ section: '## House rules', mode: 'append', text: 'Keep diffs focused.' }]
      })

      // Clearing skills leaves instructions intact
      const clearedRes = yield* req(ownerApp, 'PATCH', `/v1/workspaces/${workspaceA}/agent-rules/${teamRule.id}`, {
        teamId: teamOpen,
        set: { skills: null }
      })

      expect(clearedRes.status).toBe(200)
      const cleared = yield* readJson(AgentRule, clearedRes)

      expect(cleared.set).toEqual({
        instructions: [{ section: '## House rules', mode: 'append', text: 'Keep diffs focused.' }]
      })

      // Refuses security fields (`network`, `sandbox`, `tools`) on both POST and PATCH
      for (const badSet of [{ network: 'open' }, { sandbox: 'docker' }, { tools: ['web'] }]) {
        const badPost = yield* req(ownerApp, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
          match: { agent: 'coder' },
          set: badSet
        })

        expect(badPost.status).toBe(400)

        const badPatch = yield* req(ownerApp, 'PATCH', `/v1/workspaces/${workspaceA}/agent-rules/${teamRule.id}`, {
          teamId: teamOpen,
          set: badSet
        })

        expect(badPatch.status).toBe(400)
      }
    })
  )
})
