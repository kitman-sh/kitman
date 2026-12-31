import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import {
  Classifier,
  ClassifierDeleted,
  ClassifierHistory,
  ClassifierList,
  createId,
  classify,
  knownPathSetFact
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as Data from 'effect/Data'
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
import { ClassifierRoutes } from './classifiers'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `clf-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const teamOpen = `${prefix}-team-open`

const teamPrivate = `${prefix}-team-priv`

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
  // SAFETY: test double; ClassifierRoutes checks requireWorkspaceMember and hiddenTeamIds.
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

      return Effect.fail(new NotFoundError('Team not found'))
    }
  } as never
)

const appLayer = Layer.mergeAll(kitmanDbLayer, accessLayer, teamLayer)

const areaBody = {
  name: 'area',
  description: 'Primary engineering area.',
  cardinality: 'one',
  tags: [
    { name: 'frontend', description: 'Web UI' },
    { name: 'backend', description: 'API and DB' },
    { name: 'design', description: 'Design work' }
  ],
  stages: [
    { kind: 'human' },
    {
      kind: 'static',
      entries: [
        { when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['frontend'] },
        { when: { fact: 'work.paths.planned', matchesAny: ['apps/api/**'] }, tags: ['backend'] }
      ]
    }
  ]
}

contract('classifiers API real-postgres contract', () => {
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
      .group('/v1', app => app.use(ClassifierRoutes).use(AgentRuleRoutes))

  class RequestFailure extends Data.TaggedError('RequestFailure')<{ readonly cause: unknown }> {}

  const request = (
    actor: ActorContext,
    method: string,
    path: string,
    body?: JsonObject
  ): Effect.Effect<{ readonly status: number; readonly body: unknown }, RequestFailure> =>
    Effect.tryPromise({
      try: () =>
        makeApp(actor)
          .handle(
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
          .then(response => response.json().then(json => ({ status: response.status, body: json }))),
      catch: cause => new RequestFailure({ cause })
    })

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* db.insert(organizations).values({
          id: workspaceA,
          name: 'Classifier Test Workspace',
          slug: workspaceA,
          createdAt: now
        })

        yield* db.insert(teams).values([
          { id: teamOpen, name: 'Open', organizationId: workspaceA, createdAt: now },
          { id: teamPrivate, name: 'Private', organizationId: workspaceA, createdAt: now }
        ])

        yield* db.insert(users).values([
          { id: ownerUser, name: 'Owner', email: `${ownerUser}@example.test`, emailVerified: true, createdAt: now },
          { id: memberUser, name: 'Member', email: `${memberUser}@example.test`, emailVerified: true, createdAt: now }
        ])

        yield* db.insert(members).values([
          { id: `${prefix}-m-owner`, organizationId: workspaceA, userId: ownerUser, role: 'owner', createdAt: now },
          { id: `${prefix}-m-mem`, organizationId: workspaceA, userId: memberUser, role: 'member', createdAt: now }
        ])
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db.delete(organizations).where(eq(organizations.id, workspaceA))
          yield* db.delete(users).where(eq(users.id, ownerUser))
          yield* db.delete(users).where(eq(users.id, memberUser))
        })
      )
      .then(() => runtime.dispose())
  )

  it.effect('supports CRUD, immutable revisions, delete, history, and restore', () =>
    Effect.gen(function* () {
      const owner = actorOf(ownerUser)

      const created = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, areaBody)

      expect(created.status).toBe(200)
      const clf1 = yield* Schema.decodeUnknownEffect(Classifier)(created.body)

      expect(clf1.name).toBe('area')
      expect(clf1.revision).toBe(1)

      const duplicate = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, areaBody)

      expect(duplicate.status).toBe(409)

      const updated = yield* request(owner, 'PATCH', `/v1/workspaces/${workspaceA}/classifiers/area`, {
        description: 'Updated area description.'
      })

      expect(updated.status).toBe(200)
      const clf2 = yield* Schema.decodeUnknownEffect(Classifier)(updated.body)

      expect(clf2.revision).toBe(2)
      expect(clf2.description).toBe('Updated area description.')

      const deleted = yield* request(owner, 'DELETE', `/v1/workspaces/${workspaceA}/classifiers/area`)

      expect(deleted.status).toBe(200)
      expect((yield* Schema.decodeUnknownEffect(ClassifierDeleted)(deleted.body)).revision).toBe(3)

      const missing = yield* request(owner, 'GET', `/v1/workspaces/${workspaceA}/classifiers/area`)

      expect(missing.status).toBe(404)

      const historyAfterDelete = yield* request(owner, 'GET', `/v1/workspaces/${workspaceA}/classifiers/area/history`)

      expect(historyAfterDelete.status).toBe(200)
      const hist = yield* Schema.decodeUnknownEffect(ClassifierHistory)(historyAfterDelete.body)

      expect(hist.deleted).toBe(true)
      expect(hist.items.map(item => `${item.revision}:${item.action}`)).toEqual(['1:created', '2:updated', '3:deleted'])

      const restoreDeleted = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers/area/restore`, {
        revision: 3
      })

      expect(restoreDeleted.status).toBe(400)

      const restored = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers/area/restore`, {
        revision: 1
      })

      expect(restored.status).toBe(200)
      const clf4 = yield* Schema.decodeUnknownEffect(Classifier)(restored.body)

      expect(clf4.revision).toBe(4)
      expect(clf4.description).toBe('Primary engineering area.')
    })
  )

  it.effect('shadows Workspace Classifiers with Team Classifiers and enforces access permissions', () =>
    Effect.gen(function* () {
      const owner = actorOf(ownerUser)
      const member = actorOf(memberUser)

      const teamOverride = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, {
        ...areaBody,
        teamId: teamOpen,
        stages: [
          { kind: 'human' },
          {
            kind: 'static',
            entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['design'] }]
          }
        ]
      })

      expect(teamOverride.status).toBe(200)

      const wsList = yield* request(member, 'GET', `/v1/workspaces/${workspaceA}/classifiers`)

      expect(wsList.status).toBe(200)
      expect((yield* Schema.decodeUnknownEffect(ClassifierList)(wsList.body)).items[0]?.owner.teamId).toBeUndefined()

      const teamList = yield* request(member, 'GET', `/v1/workspaces/${workspaceA}/classifiers?teamId=${teamOpen}`)

      expect(teamList.status).toBe(200)

      const teamArea = (yield* Schema.decodeUnknownEffect(ClassifierList)(teamList.body)).items.find(
        item => item.name === 'area'
      )

      expect(teamArea).toBeDefined()

      if (teamArea === undefined) return yield* new RequestFailure({ cause: 'Expected team area classifier' })

      expect(teamArea.owner.teamId).toBe(teamOpen)
      expect(classify(teamArea, { 'work.paths.planned': knownPathSetFact(['apps/web/index.ts']) }).value).toEqual({
        status: 'known',
        value: 'design'
      })

      const memberWriteWs = yield* request(member, 'PATCH', `/v1/workspaces/${workspaceA}/classifiers/area`, {
        description: 'Nope'
      })

      expect(memberWriteWs.status).toBe(403)

      const privateTeam = yield* request(
        member,
        'GET',
        `/v1/workspaces/${workspaceA}/classifiers?teamId=${teamPrivate}`
      )

      expect(privateTeam.status).toBe(404)

      const agentActor: ActorContext = {
        actorType: 'agent',
        actorId: 'agent-1',
        agentId: 'agent-1',
        workspaceId: workspaceA
      }

      const agentWrite = yield* request(agentActor, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, {
        ...areaBody,
        name: 'agent-area'
      })

      expect(agentWrite.status).toBe(403)
    })
  )

  it.effect('refuses invalid tags, wrong cardinality count, tag.* predicates, and breaking updates', () =>
    Effect.gen(function* () {
      const owner = actorOf(ownerUser)

      const tagRef = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, {
        ...areaBody,
        name: 'bad-tag-ref',
        stages: [
          { kind: 'human' },
          {
            kind: 'static',
            entries: [{ when: { fact: 'tag.other', is: 'foo' }, tags: ['frontend'] }]
          }
        ]
      })

      expect(tagRef.status).toBe(400)

      const unknownTag = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, {
        ...areaBody,
        name: 'bad-unknown-tag',
        stages: [
          { kind: 'human' },
          {
            kind: 'static',
            entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/mobile/**'] }, tags: ['mobile'] }]
          }
        ]
      })

      expect(unknownTag.status).toBe(400)

      const twoForOne = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, {
        ...areaBody,
        name: 'bad-cardinality',
        stages: [
          { kind: 'human' },
          {
            kind: 'static',
            entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/**'] }, tags: ['frontend', 'backend'] }]
          }
        ]
      })

      expect(twoForOne.status).toBe(400)

      const removeReferencedTag = yield* request(owner, 'PATCH', `/v1/workspaces/${workspaceA}/classifiers/area`, {
        tags: [{ name: 'design', description: 'Only design left' }]
      })

      expect(removeReferencedTag.status).toBe(400)
    })
  )

  it.effect('enforces Agent Rule Classifier references and transactional delete/shadow rules', () =>
    Effect.gen(function* () {
      const owner = actorOf(ownerUser)

      // 1. Refuse creating a rule referencing a nonexistent Classifier
      const missingRef = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { facts: { fact: 'tag.missing', is: 'frontend' } },
        set: { effort: 'high' }
      })

      expect(missingRef.status).toBe(400)

      // 2. Restore Workspace Classifier `area` (or create fresh `route-area`)
      const wsClf = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, {
        ...areaBody,
        name: 'route-area'
      })

      expect(wsClf.status).toBe(200)

      // 3. Create Workspace rule referencing `tag.route-area`
      const wsRuleRes = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        match: { facts: { fact: 'tag.route-area', in: ['frontend'] } },
        set: { effort: 'high' }
      })

      expect(wsRuleRes.status).toBe(200)

      // 4. Refuse deleting Workspace Classifier while Workspace rule references it
      const deleteBlocked = yield* request(owner, 'DELETE', `/v1/workspaces/${workspaceA}/classifiers/route-area`)

      expect(deleteBlocked.status).toBe(409)

      // 5. Create Team shadow Classifier and Team rule referencing `tag.route-area`
      const teamClf = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/classifiers`, {
        ...areaBody,
        name: 'route-area',
        teamId: teamOpen
      })

      expect(teamClf.status).toBe(200)

      const teamRuleRes = yield* request(owner, 'POST', `/v1/workspaces/${workspaceA}/agent-rules`, {
        teamId: teamOpen,
        match: { facts: { fact: 'tag.route-area', in: ['backend'] } },
        set: { effort: 'medium' }
      })

      expect(teamRuleRes.status).toBe(200)

      // 6. Deleting Team shadow Classifier succeeds and names the Team rule that now reads Workspace's
      const deleteShadow = yield* request(
        owner,
        'DELETE',
        `/v1/workspaces/${workspaceA}/classifiers/route-area?teamId=${teamOpen}`
      )

      expect(deleteShadow.status).toBe(200)
      const deleted = yield* Schema.decodeUnknownEffect(ClassifierDeleted)(deleteShadow.body)

      expect(deleted.shadowedRules).toHaveLength(1)
      expect(deleted.shadowedRules?.[0]?.owner).toEqual({ workspaceId: workspaceA, teamId: teamOpen })
    })
  )
})
