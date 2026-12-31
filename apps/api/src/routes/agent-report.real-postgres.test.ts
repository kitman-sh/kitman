import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, AgentReport } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  members,
  missionMembers,
  missions,
  organizations,
  runs,
  stepAttempts,
  teamMembers,
  teams,
  visionMembers,
  visions
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `agent-report-api-${createId()}`

const apiUrl = 'http://localhost:3000'

const runtime = ManagedRuntime.make(
  Layer.mergeAll(AppLayer, AppConfigLive, BunServices.layer).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: apiUrl,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const app = Effect.runSync(
  Effect.cached(
    inApp(
      Effect.gen(function* () {
        const { auth } = yield* BetterAuthService

        return yield* createApp({ context: yield* Effect.context<never>(), config: yield* AppConfig, auth })
      })
    )
  )
)

const signUp = (name: string) =>
  inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `${name}-${createId()}@example.test`, password: 'correct-horse-battery', name },
          returnHeaders: true
        })
      )

      const cookie = signedUp.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ')

      return { userId: signedUp.response.user.id, cookie }
    })
  )

const getReport = (workspaceId: string, query: string, cookie: string) =>
  Effect.gen(function* () {
    const handled = yield* app

    return yield* Effect.promise(() =>
      handled.handle(
        new Request(`${apiUrl}/v1/workspaces/${workspaceId}/agents/report${query}`, {
          headers: { cookie }
        })
      )
    )
  })

contract('GET /v1/workspaces/:workspaceId/agents/report', () => {
  let workspaceId = ''
  let otherWorkspaceId = ''
  let privateTeamId = ''
  let memberCookie = ''
  let outsiderCookie = ''

  beforeAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        const member = yield* signUp('member')
        const outsider = yield* signUp('outsider')
        memberCookie = member.cookie
        outsiderCookie = outsider.cookie
        workspaceId = `${id}-ws`
        otherWorkspaceId = `${id}-other-ws`
        privateTeamId = `${id}-priv`

        const publicTeamId = `${id}-pub`
        const otherTeamId = `${id}-other-team`
        const privateMissionId = `${id}-priv-mission`
        const privateVisionId = `${id}-priv-vision`
        const now = toDate(wallClockMillis())
        const t0 = toDate(Date.parse('2026-12-10T10:00:00.000Z'))
        const t1 = toDate(Date.parse('2026-12-10T10:00:10.000Z'))

        const makeChoiceRecord = (model: string) => ({
          version: 1 as const,
          agent: {
            id: 'code-reviewer',
            kit: '@kitman-sh/software-engineering',
            kitVersion: '1.0.0',
            extendsChain: ['code-reviewer', 'reviewer']
          },
          candidates: [
            {
              harness: 'claude',
              model,
              effort: 'medium' as const,
              source: {
                kind: 'kit_agent' as const,
                kit: '@kitman-sh/software-engineering',
                agent: 'code-reviewer',
                fields: {}
              }
            }
          ],
          claim: {
            chosenIndex: 0,
            chosen: { harness: 'claude', model, effort: 'medium' as const },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: t0.toISOString()
          }
        })

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            yield* db.insert(organizations).values([
              { id: workspaceId, name: 'API Report', slug: workspaceId, createdAt: now },
              { id: otherWorkspaceId, name: 'Other WS', slug: otherWorkspaceId, createdAt: now }
            ])
            yield* db.insert(members).values([
              { id: createId(), organizationId: workspaceId, userId: member.userId, role: 'member', createdAt: now },
              { id: createId(), organizationId: workspaceId, userId: outsider.userId, role: 'member', createdAt: now }
            ])
            yield* seedTeam(db, { workspaceId, teamId: publicTeamId, name: 'Public', key: 'PUB' })
            yield* seedTeam(db, { workspaceId, teamId: privateTeamId, name: 'Private', key: 'PRV' })
            yield* seedTeam(db, { workspaceId: otherWorkspaceId, teamId: otherTeamId, name: 'Other', key: 'OTH' })
            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
            yield* db
              .insert(teamMembers)
              .values({ id: createId(), teamId: privateTeamId, userId: member.userId, createdAt: now })

            for (const [wsId, teamId, teamKey, runId, model] of [
              [workspaceId, publicTeamId, 'PUB', `${id}-pub-run`, 'public-model'],
              [workspaceId, privateTeamId, 'PRV', `${id}-priv-run`, 'private-model'],
              [otherWorkspaceId, otherTeamId, 'OTH', `${id}-other-run`, 'other-workspace-model']
            ] as const) {
              const taskId = `${runId}-task`
              yield* seedTask(db, {
                id: taskId,
                workspaceId: wsId,
                teamId,
                key: `${teamKey}-1`,
                number: 1,
                title: model,
                createdAt: t0
              })
              yield* db.insert(runs).values({
                id: runId,
                workspaceId: wsId,
                teamId,
                taskId,
                loopId: 'review',
                role: 'review',
                resourceVersion: 1,
                status: 'completed',
                claimable: false,
                resumeRequested: false,
                attempt: 1,
                triggerJson: {
                  event: 'manual.requested',
                  eventId: `evt-${runId}`,
                  occurredAt: t0.toISOString(),
                  metadata: {}
                },
                stateJson: { stepStates: [], resultMetadata: {} },
                createdAt: t0,
                updatedAt: t0
              })
              yield* db.insert(stepAttempts).values({
                id: `${runId}-a1`,
                workspaceId: wsId,
                teamId,
                taskId,
                runId,
                stepKey: 's1',
                sequence: 1,
                required: true,
                attempt: 1,
                status: 'completed',
                inputManifestJson: { manifestVersion: 1, assembledAt: t0.toISOString(), entries: [] },
                executionJson: { metadata: {} },
                outputRejections: 0,
                reviewEvidenceJson: [],
                launchJson: {
                  role: 'review',
                  agentId: 'code-reviewer',
                  prompt: 'review',
                  outputSchema: { type: 'object' }
                },
                choiceRecordJson: makeChoiceRecord(model),
                tokensReported: true,
                inputTokens: 100,
                outputTokens: 50,
                cachedTokens: 0,
                createdAt: t0,
                completedAt: t1,
                updatedAt: t1
              })
            }

            // Malformed choice_record_json in public Team must be skipped safely without a 500 leak.
            yield* db.insert(stepAttempts).values({
              id: `${id}-pub-run-malformed`,
              workspaceId,
              teamId: publicTeamId,
              taskId: `${id}-pub-run-task`,
              runId: `${id}-pub-run`,
              stepKey: 's-malformed',
              sequence: 2,
              required: true,
              attempt: 1,
              status: 'completed',
              inputManifestJson: { manifestVersion: 1, assembledAt: t0.toISOString(), entries: [] },
              executionJson: { metadata: {} },
              outputRejections: 0,
              reviewEvidenceJson: [],
              launchJson: {
                role: 'review',
                agentId: 'code-reviewer',
                prompt: 'review',
                outputSchema: { type: 'object' }
              },
              choiceRecordJson: sql`'{"claim":{"claimedAt":"2026-99-99Tbad"}}'::jsonb`,
              tokensReported: true,
              inputTokens: 100,
              outputTokens: 50,
              cachedTokens: 0,
              createdAt: t0,
              completedAt: t1,
              updatedAt: t1
            })

            // Private Mission and private Vision taskless Runs (ADR-0076).
            yield* db.insert(missions).values({
              id: privateMissionId,
              workspaceId,
              name: 'Private Mission',
              status: 'active',
              visibility: 'private',
              createdAt: t0,
              updatedAt: t0
            })
            yield* db.insert(missionMembers).values({
              missionId: privateMissionId,
              userId: member.userId,
              createdAt: t0
            })
            yield* db.insert(visions).values({
              id: privateVisionId,
              workspaceId,
              name: 'Private Vision',
              status: 'active',
              visibility: 'private',
              createdAt: t0,
              updatedAt: t0
            })
            yield* db.insert(visionMembers).values({
              visionId: privateVisionId,
              userId: member.userId,
              createdAt: t0
            })

            for (const [runId, model, field, entityId] of [
              [`${id}-priv-mission-run`, 'private-mission-model', 'mission', privateMissionId],
              [`${id}-priv-vision-run`, 'private-vision-model', 'vision', privateVisionId]
            ] as const) {
              yield* db.insert(runs).values({
                id: runId,
                workspaceId,
                teamId: publicTeamId,
                taskId: null,
                loopId: 'review',
                role: 'review',
                resourceVersion: 1,
                status: 'completed',
                claimable: false,
                resumeRequested: false,
                attempt: 1,
                triggerJson: {
                  event: 'manual.requested',
                  eventId: `evt-${runId}`,
                  occurredAt: t0.toISOString(),
                  metadata: { requestedByUserId: member.userId }
                },
                contextJson: sql`jsonb_build_object(${field}::text, jsonb_build_object('id', ${entityId}::text))`,
                stateJson: { stepStates: [], resultMetadata: {} },
                createdAt: t0,
                updatedAt: t0
              })
              yield* db.insert(stepAttempts).values({
                id: `${runId}-a1`,
                workspaceId,
                teamId: publicTeamId,
                taskId: null,
                runId,
                stepKey: 's1',
                sequence: 1,
                required: true,
                attempt: 1,
                status: 'completed',
                inputManifestJson: { manifestVersion: 1, assembledAt: t0.toISOString(), entries: [] },
                executionJson: { metadata: {} },
                outputRejections: 0,
                reviewEvidenceJson: [],
                launchJson: {
                  role: 'review',
                  agentId: 'code-reviewer',
                  prompt: 'review',
                  outputSchema: { type: 'object' }
                },
                choiceRecordJson: makeChoiceRecord(model),
                tokensReported: true,
                inputTokens: 100,
                outputTokens: 50,
                cachedTokens: 0,
                createdAt: t0,
                completedAt: t1,
                updatedAt: t1
              })
            }
          })
        )
      })
    )
  )

  it.live('refuses invalid query parameters with 400 and enforces workspace, Team, and Mission/Vision isolation', () =>
    Effect.gen(function* () {
      const decodeReport = Schema.decodeUnknownEffect(AgentReport)
      const missingSince = yield* getReport(workspaceId, '?by=model', memberCookie)
      expect(missingSince.status).toBe(400)

      const reversedPeriod = yield* getReport(
        workspaceId,
        '?since=2026-12-10T00:00:00.000Z&until=2026-12-01T00:00:00.000Z',
        memberCookie
      )

      expect(reversedPeriod.status).toBe(400)

      const invalidBy = yield* getReport(workspaceId, '?since=2026-12-01T00:00:00.000Z&by=bogus', memberCookie)
      expect(invalidBy.status).toBe(400)

      const invalidExactWord = yield* getReport(
        workspaceId,
        '?since=2026-12-01T00:00:00.000Z&exact=maybe',
        memberCookie
      )

      expect(invalidExactWord.status).toBe(400)

      const invalidExactOne = yield* getReport(workspaceId, '?since=2026-12-01T00:00:00.000Z&exact=1', memberCookie)
      expect(invalidExactOne.status).toBe(400)

      const outsiderRes = yield* getReport(workspaceId, '?since=2026-12-01T00:00:00.000Z&by=model', outsiderCookie)
      expect(outsiderRes.status).toBe(200)

      const outsiderBody = yield* decodeReport(yield* Effect.promise(() => outsiderRes.json()))

      expect(outsiderBody.groups.map(group => group.key.model)).toEqual(['public-model'])

      const memberRes = yield* getReport(workspaceId, '?since=2026-12-01T00:00:00.000Z&by=model', memberCookie)
      expect(memberRes.status).toBe(200)

      const memberBody = yield* decodeReport(yield* Effect.promise(() => memberRes.json()))

      expect(memberBody.groups.map(group => group.key.model)).toEqual([
        'private-mission-model',
        'private-model',
        'private-vision-model',
        'public-model'
      ])

      const outsiderScoped = yield* getReport(
        workspaceId,
        `?since=2026-12-01T00:00:00.000Z&teamId=${privateTeamId}`,
        outsiderCookie
      )

      expect(outsiderScoped.status).toBe(404)

      const crossWorkspace = yield* getReport(otherWorkspaceId, '?since=2026-12-01T00:00:00.000Z', memberCookie)
      expect(crossWorkspace.status).toBe(403)
    })
  )
})
