import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, QuotaView } from '@kitman/core'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import { agentHosts, agents, harnessResetEvents, members, organizations, runners, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { errorStatus, validationMessage, validationStatus } from '../error-status'
import { ForbiddenError, NotFoundError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { QuotaRoutes } from './quota'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `quota-route-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceId = `${prefix}-ws`

const ownerUserId = `${prefix}-owner`

const otherUserId = `${prefix}-other`

const personalRunnerId = `${prefix}-personal-runner`

const dbLayer = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

const kitmanDbLayer = Layer.effect(
  KitmanDb,
  Effect.map(Db, db => db)
).pipe(Layer.provideMerge(dbLayer))

const accessLayer = Layer.succeed(
  WorkspaceAccessService,
  // SAFETY: test double; QuotaRoutes checks requireWorkspaceMember and hiddenTeamIds.
  {
    requireWorkspaceMember: (actor: ActorContext, requestedWorkspaceId: string) => {
      if (requestedWorkspaceId !== workspaceId) return Effect.fail(new ForbiddenError('Workspace access denied'))

      if (actor.actorType === 'human' && (actor.userId === ownerUserId || actor.userId === otherUserId)) {
        return Effect.succeed({ workspaceRole: 'member' as const, hiddenTeamIds: new Set<string>() })
      }

      if (
        actor.actorType === 'delegated_agent' &&
        (actor.delegatedByUserId === ownerUserId || actor.delegatedByUserId === otherUserId)
      ) {
        return Effect.succeed({ workspaceRole: 'member' as const, hiddenTeamIds: new Set<string>() })
      }

      return Effect.fail(new ForbiddenError('Workspace access denied'))
    }
  } as never
)

const teamLayer = Layer.succeed(
  TeamService,
  // SAFETY: test double; no team query is exercised here.
  {
    get: () => Effect.fail(new NotFoundError('Team not found'))
  } as never
)

const appLayer = Layer.mergeAll(kitmanDbLayer, accessLayer, teamLayer)

const decodeQuotaView = Schema.decodeUnknownEffect(QuotaView)

contract('quota API route auth real-postgres contract', () => {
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
        run: <ValueType, ErrorType>(
          effect: Effect.Effect<ValueType, ErrorType, KitmanDb | TeamService | WorkspaceAccessService>
        ) => runtime.runPromise(effect)
      }))
      .use(QuotaRoutes)

  const getQuota = (actor: ActorContext) =>
    Effect.promise(() => makeApp(actor).handle(new Request(`http://localhost/workspaces/${workspaceId}/quota`)))

  const readQuotaBody = (response: Response) =>
    Effect.promise(() => response.json()).pipe(Effect.flatMap(body => decodeQuotaView(body)))

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate
        const hostId = `${personalRunnerId}-host`
        const agentId = `${personalRunnerId}-agent`

        yield* db.insert(users).values([
          {
            id: ownerUserId,
            name: 'Owner',
            email: `${ownerUserId}@example.test`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now
          },
          {
            id: otherUserId,
            name: 'Other',
            email: `${otherUserId}@example.test`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now
          }
        ])

        yield* db.insert(organizations).values({
          id: workspaceId,
          name: 'Quota Route Test',
          slug: workspaceId,
          createdAt: now
        })

        yield* db.insert(members).values([
          {
            id: `${prefix}-m-owner`,
            organizationId: workspaceId,
            userId: ownerUserId,
            role: 'member',
            createdAt: now
          },
          {
            id: `${prefix}-m-other`,
            organizationId: workspaceId,
            userId: otherUserId,
            role: 'member',
            createdAt: now
          }
        ])

        yield* db.insert(agentHosts).values({
          id: hostId,
          name: 'personal-box',
          userId: ownerUserId,
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(agents).values({
          id: agentId,
          name: 'personal-box',
          hostId,
          publicKey: '{}',
          mode: 'autonomous',
          status: 'active',
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(runners).values({
          id: personalRunnerId,
          workspaceId,
          name: 'personal-box',
          agentIdentityId: agentId,
          scopeKind: 'personal',
          scopeTeamId: null,
          ownerUserId,
          teamAccessMode: 'all',
          status: 'active',
          labels: [],
          capabilitiesJson: {
            harnesses: ['codex'],
            configWriters: [],
            sandboxBackends: [],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: []
          },
          lastHeartbeatAt: now,
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(harnessResetEvents).values({
          id: `${prefix}-hre-1`,
          runnerId: personalRunnerId,
          workspaceId,
          harness: 'codex',
          model: 'gpt-5-codex',
          reason: 'out_of_quota',
          reportedResetAt: toDate(now.getTime() - 60 * 60_000),
          reportedAt: toDate(now.getTime() - 2 * 60 * 60_000),
          attemptId: `${prefix}-att-1`
        })
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db.delete(organizations).where(eq(organizations.id, workspaceId))
          yield* db.delete(agents).where(eq(agents.id, `${personalRunnerId}-agent`))
          yield* db.delete(agentHosts).where(eq(agentHosts.id, `${personalRunnerId}-host`))
          yield* db.delete(users).where(eq(users.id, ownerUserId))
          yield* db.delete(users).where(eq(users.id, otherUserId))
        })
      )
      .then(() => runtime.dispose())
  )

  it.effect(
    'includes personal Runner quota for its human owner and delegated_agent, excludes another human, and rejects plain agent',
    () =>
      Effect.gen(function* () {
        const humanRes = yield* getQuota({ actorType: 'human', actorId: ownerUserId, userId: ownerUserId })

        expect(humanRes.status).toBe(200)
        const humanBody = yield* readQuotaBody(humanRes)

        expect(humanBody.items.map(item => item.runnerId)).toEqual([personalRunnerId])

        const delegatedRes = yield* getQuota({
          actorType: 'delegated_agent',
          actorId: 'tool-session-1',
          delegatedByUserId: ownerUserId,
          toolName: 'kitman_cli'
        })

        expect(delegatedRes.status).toBe(200)
        const delegatedBody = yield* readQuotaBody(delegatedRes)

        expect(delegatedBody.items.map(item => item.runnerId)).toEqual([personalRunnerId])

        const otherHumanRes = yield* getQuota({ actorType: 'human', actorId: otherUserId, userId: otherUserId })

        expect(otherHumanRes.status).toBe(200)
        const otherHumanBody = yield* readQuotaBody(otherHumanRes)

        expect(otherHumanBody.items).toEqual([])

        const plainAgentRes = yield* getQuota({
          actorType: 'agent',
          actorId: 'agent-1',
          agentId: 'agent-1',
          ownerUserId,
          workspaceId
        })

        expect(plainAgentRes.status).toBe(403)
      })
  )
})
