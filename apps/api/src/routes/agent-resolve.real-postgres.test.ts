import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { AgentResolveResponse, AgentRule, createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import {
  agentRuleRevisions,
  agentRules,
  classifiers,
  kitBundles,
  kits,
  kitVersions,
  members,
  organizations,
  repoBindings,
  runs,
  stepAttempts,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq, sql } from 'drizzle-orm'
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
import { ForgeContentAccess } from '../services/forge-content-access.service'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { AgentResolveRoutes } from './agent-resolve'
import { AgentRuleRoutes } from './agent-rules'
import { ClassifierRoutes } from './classifiers'
import { ModelProfileRoutes } from './model-profiles'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `ares-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const teamOpen = `${prefix}-team-open`

const teamPrivate = `${prefix}-team-priv`

const ownerUser = `${prefix}-owner`

const memberUser = `${prefix}-member`

const outsiderUser = `${prefix}-outsider`

const repoBindingId = `${prefix}-repo-web`

const openTaskId = `${prefix}-task-open`

const openTaskKey = 'OPEN-1'

const privateTaskId = `${prefix}-task-priv`

const privateTaskKey = 'PRIV-1'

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
  // SAFETY: test double enforcing Workspace membership and private Team visibility.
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
  // SAFETY: test double returning seeded Teams by id or key.
  {
    get: (teamRef: string, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new NotFoundError('Team not found'))

      if (teamRef === teamOpen || teamRef === 'OPEN') return Effect.succeed({ id: teamOpen, workspaceId: workspaceA })

      if (teamRef === teamPrivate || teamRef === 'PRIV')
        return Effect.succeed({ id: teamPrivate, workspaceId: workspaceA })

      return Effect.fail(new NotFoundError('Team not found'))
    }
  } as never
)

const forgeContentLayer = (readable: boolean) =>
  Layer.succeed(
    ForgeContentAccess,
    ForgeContentAccess.of({
      readable: () => Effect.succeed(readable)
    })
  )

const errorBodySchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  message: Schema.String
})

const makeApp = (options: { readonly actor: ActorContext; readonly contentReadable: boolean }) => {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(kitmanDbLayer, accessLayer, teamLayer, forgeContentLayer(options.contentReadable))
  )

  const app = new Elysia()
    .derive(() => ({
      actor: options.actor,
      run: (effect: Effect.Effect<unknown, Error, never>) => runtime.runPromise(effect)
    }))
    .onError(({ error, set }) => {
      if (error instanceof Error && 'code' in error && error.code === 'VALIDATION') {
        set.status = validationStatus(error)

        return { error: 'validation_failed', message: validationMessage(error) }
      }

      const status = errorStatus(error)

      set.status = status

      return {
        error: error instanceof Error ? error.name : 'error',
        message: error instanceof Error ? error.message : 'Request failed'
      }
    })
    .group('/v1', app => app.use(ModelProfileRoutes).use(ClassifierRoutes).use(AgentRuleRoutes).use(AgentResolveRoutes))

  return { app, runtime }
}

const req = (
  app: { readonly handle: (request: Request) => Promise<Response> },
  method: string,
  path: string,
  body?: JsonObject
) =>
  Effect.promise(() =>
    app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? undefined : { body: encodeUnknownJsonStringSync(body) })
      })
    )
  )

const readJson = <S extends Schema.Top>(schema: S, res: Response) =>
  Effect.promise(() => res.json()).pipe(Effect.flatMap(value => Schema.decodeUnknownEffect(schema)(value)))

contract('POST /v1/workspaces/:workspaceId/agents/resolve against real Postgres', () => {
  const ownerCtx = makeApp({ actor: actorOf(ownerUser), contentReadable: true })
  const memberNoContentCtx = makeApp({ actor: actorOf(memberUser), contentReadable: false })
  const memberWithContentCtx = makeApp({ actor: actorOf(memberUser), contentReadable: true })
  const outsiderCtx = makeApp({ actor: actorOf(outsiderUser), contentReadable: false })

  let ruleAreaId = ''
  let ruleDepthId = ''
  let ruleEffortId = ''
  let ruleRiskId = ''

  const countRows = () =>
    Effect.promise(() =>
      ownerCtx.runtime.runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            const [ar] = yield* db
              .select({ count: sql<number>`count(*)::int` })
              .from(agentRules)
              .where(eq(agentRules.workspaceId, workspaceA))

            const [arr] = yield* db
              .select({ count: sql<number>`count(*)::int` })
              .from(agentRuleRevisions)
              .where(eq(agentRuleRevisions.workspaceId, workspaceA))

            const [clf] = yield* db
              .select({ count: sql<number>`count(*)::int` })
              .from(classifiers)
              .where(eq(classifiers.workspaceId, workspaceA))

            const [rn] = yield* db
              .select({ count: sql<number>`count(*)::int` })
              .from(runs)
              .where(eq(runs.workspaceId, workspaceA))

            const [sa] = yield* db
              .select({ count: sql<number>`count(*)::int` })
              .from(stepAttempts)
              .where(eq(stepAttempts.workspaceId, workspaceA))

            return {
              agentRules: ar?.count ?? 0,
              agentRuleRevisions: arr?.count ?? 0,
              classifiers: clf?.count ?? 0,
              runs: rn?.count ?? 0,
              stepAttempts: sa?.count ?? 0
            }
          })
        )
      )
    )

  const seedRulesAndClassifiers = () =>
    Effect.gen(function* () {
      const p1 = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        name: 'opus',
        harness: 'claude',
        model: 'claude-opus-4-6',
        effort: 'high'
      })

      if (p1.status !== 200) throw new Error(`Seed profile opus failed: ${p1.status}`)

      const p2 = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/model-profiles`, {
        name: 'sonnet',
        harness: 'claude',
        model: 'claude-sonnet-4-6'
      })

      if (p2.status !== 200) throw new Error(`Seed profile sonnet failed: ${p2.status}`)

      const c1 = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, {
        name: 'area',
        description: 'Primary product area',
        cardinality: 'one',
        tags: [
          { name: 'design', description: 'UI and visual design' },
          { name: 'frontend', description: 'Frontend web' },
          { name: 'backend', description: 'Server API' }
        ],
        stages: [
          { kind: 'human' },
          {
            kind: 'static',
            entries: [
              {
                when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] },
                tags: ['frontend']
              },
              {
                when: { fact: 'repo.binding', is: repoBindingId },
                tags: ['backend']
              }
            ]
          }
        ]
      })

      if (c1.status !== 200) throw new Error(`Seed classifier area failed: ${c1.status}`)

      const c2 = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, {
        name: 'risk',
        description: 'Risk tags',
        cardinality: 'many',
        tags: [
          { name: 'auth', description: 'Authentication' },
          { name: 'billing', description: 'Billing' }
        ],
        stages: [
          { kind: 'human' },
          {
            kind: 'static',
            entries: [
              {
                when: { fact: 'task.labels', has: 'bug' },
                tags: ['auth']
              }
            ]
          }
        ]
      })

      if (c2.status !== 200) throw new Error(`Seed classifier risk failed: ${c2.status}`)

      const rEffort = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { agent: 'writer', loop: 'build', role: 'implementer' },
        set: { effort: 'low' }
      })

      if (rEffort.status !== 200)
        throw new Error(`Seed rule effort failed (${rEffort.status}): ${yield* Effect.promise(() => rEffort.text())}`)

      ruleEffortId = (yield* readJson(AgentRule, rEffort)).id

      const rArea = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: {
          agent: 'base',
          facts: { fact: 'tag.area', in: ['design', 'frontend'] }
        },
        set: {
          candidates: ['opus', 'sonnet'],
          skills: { add: ['design'] }
        }
      })

      if (rArea.status !== 200)
        throw new Error(`Seed rule area failed (${rArea.status}): ${yield* Effect.promise(() => rArea.text())}`)

      ruleAreaId = (yield* readJson(AgentRule, rArea)).id

      const rDepth = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: {
          facts: { fact: 'run.depth', gte: 2 }
        },
        set: {
          effort: 'xhigh'
        }
      })

      if (rDepth.status !== 200)
        throw new Error(`Seed rule depth failed (${rDepth.status}): ${yield* Effect.promise(() => rDepth.text())}`)

      ruleDepthId = (yield* readJson(AgentRule, rDepth)).id

      const rRisk = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: {
          facts: { fact: 'tag.risk', has: 'billing' }
        },
        set: {
          effort: 'high'
        }
      })

      if (rRisk.status !== 200)
        throw new Error(`Seed rule risk failed (${rRisk.status}): ${yield* Effect.promise(() => rRisk.text())}`)

      ruleRiskId = (yield* readJson(AgentRule, rRisk)).id
    })

  beforeAll(() =>
    ownerCtx.runtime.runPromise(
      KitmanDb.use(db =>
        Effect.gen(function* () {
          const now = yield* currentDate

          yield* db
            .insert(users)
            .values([
              { id: ownerUser, name: 'Owner', email: `${ownerUser}@example.test` },
              { id: memberUser, name: 'Member', email: `${memberUser}@example.test` },
              { id: outsiderUser, name: 'Outsider', email: `${outsiderUser}@example.test` }
            ])
            .onConflictDoNothing()

          yield* db
            .insert(organizations)
            .values({ id: workspaceA, name: 'Workspace A', slug: workspaceA, createdAt: now })
            .onConflictDoNothing()

          yield* db
            .insert(members)
            .values([
              { id: createId(), organizationId: workspaceA, userId: ownerUser, role: 'owner', createdAt: now },
              { id: createId(), organizationId: workspaceA, userId: memberUser, role: 'member', createdAt: now }
            ])
            .onConflictDoNothing()

          yield* seedTeam(db, { workspaceId: workspaceA, teamId: teamOpen, key: 'OPEN', name: 'Open Team' })
          yield* seedTeam(db, { workspaceId: workspaceA, teamId: teamPrivate, key: 'PRIV', name: 'Private Team' })
          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamPrivate))
          yield* db
            .insert(teamMembers)
            .values({ id: createId(), teamId: teamPrivate, userId: ownerUser, createdAt: now })
            .onConflictDoNothing()

          yield* db
            .insert(repoBindings)
            .values({
              id: repoBindingId,
              workspaceId: workspaceA,
              teamId: teamOpen,
              provider: 'github',
              host: 'github.com',
              owner: 'kitman-sh',
              name: 'web-app',
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })
            .onConflictDoNothing()

          const skillNames = ['review', 'testing', 'design']

          const setupArchive = encodeJsonStringSync({
            setup: {
              skills: skillNames.map(skill => ({
                name: skill,
                policy: 'recommended',
                source: { kind: 'local_path', path: `skills/${skill}` }
              }))
            },
            files: Object.fromEntries(skillNames.map(skill => [`skills/${skill}/SKILL.md`, { utf8: skill }]))
          })

          const setupBytes = new TextEncoder().encode(setupArchive)
          const setupDigest = digestSha256(setupBytes, 'hex')
          const bundleBytes = new TextEncoder().encode(`bundle-${prefix}`)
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
            name: 'se-kit',
            layer: 'workspace',
            source: 'deploy'
          })

          yield* db.insert(kitVersions).values({
            id: createId(),
            kitId,
            number: 1,
            bundleDigest,
            setupDigests: [setupDigest],
            protocolVersion: 1,
            clean: true,
            deployedByActorType: 'human',
            deployedByActorId: ownerUser,
            deployedForUserId: ownerUser,
            status: 'current',
            declarationsJson: {
              agents: {
                base: {
                  harness: 'codex',
                  model: 'gpt-5',
                  effort: 'medium',
                  skills: ['review', 'testing'],
                  fallbacks: [{ harness: 'claude', model: 'sonnet' }]
                },
                writer: {
                  extends: 'base',
                  instructions: '## Notes\nWrite clean code.'
                }
              },
              loops: [
                {
                  id: 'build',
                  title: 'Build',
                  agents: {
                    implementer: 'writer'
                  }
                }
              ],
              carried: [
                { name: 'se-kit', version: '1.0.0', setup: setupDigest, loops: ['build'], agents: ['base', 'writer'] }
              ]
            },
            deployedAt: now
          })

          yield* seedTask(db, {
            id: openTaskId,
            workspaceId: workspaceA,
            teamId: teamOpen,
            key: 'OPEN',
            number: 1,
            repoBindingId,
            title: 'Redesign dashboard',
            plannedPaths: ['apps/web/dashboard.vue', 'apps/web/chart.ts'],
            labels: ['area:design', 'bug']
          })

          yield* seedTask(db, {
            id: privateTaskId,
            workspaceId: workspaceA,
            teamId: teamPrivate,
            key: 'PRIV',
            number: 1,
            title: 'Secret task'
          })
        })
      ).pipe(Effect.andThen(seedRulesAndClassifiers()))
    )
  )

  afterAll(() =>
    ownerCtx.runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db.delete(organizations).where(eq(organizations.id, workspaceA))
            yield* db.delete(users).where(eq(users.id, ownerUser))
            yield* db.delete(users).where(eq(users.id, memberUser))
            yield* db.delete(users).where(eq(users.id, outsiderUser))
          })
        )
      )
      .then(() =>
        Promise.all([
          ownerCtx.runtime.dispose(),
          memberNoContentCtx.runtime.dispose(),
          memberWithContentCtx.runtime.dispose(),
          outsiderCtx.runtime.dispose()
        ])
      )
  )

  it.live('resolves from Task Facts and human labels, leaves Run/Step Facts unknown, and writes nothing', () =>
    Effect.gen(function* () {
      const before = yield* countRows()

      const res = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agents/resolve`, {
        agent: 'writer',
        loop: 'build',
        taskId: openTaskKey
      })

      if (res.status !== 200)
        throw new Error(`Resolve 1 failed (${res.status}): ${yield* Effect.promise(() => res.text())}`)
      expect(res.status).toBe(200)
      const body = yield* readJson(AgentResolveResponse, res)

      expect(body.owner).toEqual({ workspaceId: workspaceA })
      expect(body.task).toEqual({ id: openTaskId, key: openTaskKey })
      expect(body.agent.role).toBe('implementer')
      expect(body.agent.loop).toBe('build')
      expect(body.agent.harness).toBe('claude')
      expect(body.agent.model).toBe('claude-opus-4-6')
      expect(body.agent.effort).toBe('high')
      expect(body.agent.skills).toEqual(['review', 'testing', 'design'])

      expect(body.candidates).toEqual([
        {
          harness: 'claude',
          model: 'claude-opus-4-6',
          effort: 'high',
          source: { kind: 'profile', profileId: expect.any(String), revision: 1 }
        },
        {
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          effort: 'low',
          source: { kind: 'profile', profileId: expect.any(String), revision: 1 }
        }
      ])

      const rulesById = new Map(body.rules.map(rule => [rule.ruleId, rule]))

      expect(rulesById.get(ruleEffortId)).toMatchObject({ matched: true, conditional: false, fields: ['effort'] })
      expect(rulesById.get(ruleAreaId)).toMatchObject({
        matched: true,
        conditional: true,
        fields: ['candidates', 'skills']
      })
      expect(rulesById.get(ruleDepthId)).toMatchObject({ matched: false, conditional: true, fields: [] })
      expect(rulesById.get(ruleRiskId)).toMatchObject({ matched: false, conditional: true, fields: [] })

      const areaClf = body.classifiers.find(c => c.name === 'area')

      expect(areaClf).toMatchObject({ stage: 'human', tags: ['design'] })

      const riskClf = body.classifiers.find(c => c.name === 'risk')

      expect(riskClf).toMatchObject({ stage: 'static', tags: ['auth'] })

      const factsByName = new Map(body.facts.map(fact => [fact.name, fact]))

      expect(factsByName.get('task.labels')).toEqual({
        name: 'task.labels',
        value: { status: 'known', value: ['area:design', 'bug'] },
        origin: 'task'
      })
      expect(factsByName.get('run.depth')).toEqual({
        name: 'run.depth',
        value: { status: 'unknown' },
        origin: 'unknown'
      })
      expect(factsByName.get('tag.area')).toEqual({
        name: 'tag.area',
        value: { status: 'known', value: 'design' },
        origin: 'task'
      })

      // Strictly read-only: zero DB writes.
      expect(yield* countRows()).toEqual(before)
    })
  )

  it.live(
    'overrides Task Facts by name, replaces Classifier computation with given tag.*, and keeps Run/Step Facts unknown unless given',
    () =>
      Effect.gen(function* () {
        const res = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agents/resolve`, {
          agent: 'writer',
          loop: 'build',
          taskId: openTaskId,
          facts: {
            'task.labels': ['other'],
            'tag.risk': ['billing'],
            'run.depth': 2
          }
        })

        expect(res.status).toBe(200)
        const body = yield* readJson(AgentResolveResponse, res)

        const areaClf = body.classifiers.find(c => c.name === 'area')

        expect(areaClf).toMatchObject({ stage: 'static', tags: ['frontend'] })

        const riskClf = body.classifiers.find(c => c.name === 'risk')

        expect(riskClf).toMatchObject({ stage: 'given', tags: ['billing'], reasons: [] })

        const factsByName = new Map(body.facts.map(fact => [fact.name, fact]))

        expect(factsByName.get('task.labels')).toMatchObject({
          origin: 'given',
          value: { status: 'known', value: ['other'] }
        })
        expect(factsByName.get('work.paths.planned')).toMatchObject({
          origin: 'task',
          value: { status: 'known', value: ['apps/web/chart.ts', 'apps/web/dashboard.vue'] }
        })
        expect(factsByName.get('tag.risk')).toMatchObject({
          origin: 'given',
          value: { status: 'known', value: ['billing'] }
        })
        expect(factsByName.get('run.depth')).toMatchObject({
          origin: 'given',
          value: { status: 'known', value: 2 }
        })

        const rulesById = new Map(body.rules.map(rule => [rule.ruleId, rule]))

        expect(rulesById.get(ruleDepthId)?.matched).toBe(true)
        expect(rulesById.get(ruleRiskId)?.matched).toBe(true)
        expect(body.agent.effort).toBe('high')
      })
  )

  it.live('refuses unknown Facts, type mismatches, unknown tags, and cardinality mismatches, naming the Fact', () =>
    Effect.gen(function* () {
      const cases: readonly [JsonObject, string][] = [
        [{ 'unknown.fact': 'x' }, 'unknown.fact'],
        [{ 'tag.nope': 'x' }, 'tag.nope'],
        [{ 'run.depth': 1.5 }, 'run.depth'],
        [{ 'task.priority': 'invalid' }, 'task.priority'],
        [{ 'tag.area': ['frontend'] }, 'tag.area'],
        [{ 'tag.area': 'mobile' }, 'tag.area'],
        [{ 'tag.risk': 'billing' }, 'tag.risk'],
        [{ 'tag.risk': ['billing', 'bogus'] }, 'tag.risk']
      ]

      for (const [facts, expectedName] of cases) {
        const res = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agents/resolve`, {
          agent: 'writer',
          facts
        })

        expect(res.status).toBe(400)
        const err = yield* readJson(errorBodySchema, res)

        expect(err.message).toContain(expectedName)
      }
    })
  )

  it.live(
    'enforces Owner access, private Team Task visibility, and ForgeContentAccess redaction on Task path Facts',
    () =>
      Effect.gen(function* () {
        const outsiderRes = yield* req(outsiderCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agents/resolve`, {
          agent: 'writer'
        })

        if (outsiderRes.status !== 403)
          throw new Error(`Outsider failed (${outsiderRes.status}): ${yield* Effect.promise(() => outsiderRes.text())}`)
        expect(outsiderRes.status).toBe(403)

        const privOwnerRes = yield* req(memberNoContentCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agents/resolve`, {
          teamId: teamPrivate,
          agent: 'writer'
        })

        expect([403, 404]).toContain(privOwnerRes.status)

        const privTaskRes = yield* req(memberNoContentCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agents/resolve`, {
          agent: 'writer',
          taskId: privateTaskKey
        })

        expect(privTaskRes.status).toBe(404)

        const ownerPrivRes = yield* req(ownerCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agents/resolve`, {
          agent: 'writer',
          taskId: privateTaskId
        })

        expect(ownerPrivRes.status).toBe(200)

        const noContentRes = yield* req(memberNoContentCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agents/resolve`, {
          agent: 'writer',
          taskId: openTaskKey,
          facts: { 'task.labels': ['other'] }
        })

        expect(noContentRes.status).toBe(200)
        const noContentBody = yield* readJson(AgentResolveResponse, noContentRes)

        expect(noContentBody.facts.find(fact => fact.name === 'work.paths.planned')).toEqual({
          name: 'work.paths.planned',
          value: { status: 'redacted', count: 2 },
          origin: 'task'
        })
        expect(encodeJsonStringSync(noContentBody)).not.toContain('dashboard.vue')

        const withContentRes = yield* req(
          memberWithContentCtx.app,
          'POST',
          `/v1/workspaces/${workspaceA}/agents/resolve`,
          {
            agent: 'writer',
            taskId: openTaskKey,
            facts: { 'task.labels': ['other'] }
          }
        )

        expect(withContentRes.status).toBe(200)
        const withContentBody = yield* readJson(AgentResolveResponse, withContentRes)

        expect(withContentBody.facts.find(fact => fact.name === 'work.paths.planned')).toEqual({
          name: 'work.paths.planned',
          value: { status: 'known', value: ['apps/web/chart.ts', 'apps/web/dashboard.vue'] },
          origin: 'task'
        })

        const givenPathRes = yield* req(memberNoContentCtx.app, 'POST', `/v1/workspaces/${workspaceA}/agents/resolve`, {
          agent: 'writer',
          taskId: openTaskKey,
          facts: { 'work.paths.planned': ['src/custom.ts'] }
        })

        expect(givenPathRes.status).toBe(200)
        const givenPathBody = yield* readJson(AgentResolveResponse, givenPathRes)

        expect(givenPathBody.facts.find(fact => fact.name === 'work.paths.planned')).toEqual({
          name: 'work.paths.planned',
          value: { status: 'known', value: ['src/custom.ts'] },
          origin: 'given'
        })
      })
  )
})
