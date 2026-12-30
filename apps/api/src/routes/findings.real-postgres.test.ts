import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  members,
  organizations,
  repoBindings,
  reviewFindings,
  runs,
  teamMembers,
  teams
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `findings-api-${createId()}`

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

const getFindings = (query: string, cookie: string) =>
  Effect.gen(function* () {
    const handled = yield* app

    const response = yield* Effect.promise(() =>
      handled.handle(new Request(new URL(`/v1/findings${query}`, apiUrl), { headers: { cookie } }))
    )

    return { status: response.status, body: yield* Effect.promise(() => response.json()) }
  })

const triggerFor = (eventId: string, now: Date) => ({
  event: 'manual.requested',
  eventId,
  occurredAt: now.toISOString(),
  metadata: {}
})

const stateFor = () => ({ stepStates: [], resultMetadata: {} })

contract('findings.list API visibility', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(app)))

  it.live(
    'returns findings by runId and changeRequestId, hides a private Team Review Run with 404, and omits its findings from the shared ChangeRequest list',
    () =>
      inApp(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())
          const insider = yield* signUp('insider')
          const outsider = yield* signUp('outsider')
          const nonMember = yield* signUp('nonmember')

          const workspaceId = `${id}-ws`
          const sharedTeamId = `${id}-shared`
          const privateTeamId = `${id}-private`
          const repoId = `${id}-repo`
          const sharedTaskId = `${id}-task-shared`
          const privateTaskId = `${id}-task-private`
          const crId = `${id}-cr`
          const sharedRunId = `${id}-run-shared`
          const privateRunId = `${id}-run-private`

          yield* db.insert(organizations).values({ id: workspaceId, name: 'WS', slug: workspaceId, createdAt: now })
          yield* db.insert(members).values([
            { id: `${id}-mem-in`, organizationId: workspaceId, userId: insider.userId, role: 'member', createdAt: now },
            {
              id: `${id}-mem-out`,
              organizationId: workspaceId,
              userId: outsider.userId,
              role: 'member',
              createdAt: now
            }
          ])
          yield* seedTeam(db, { workspaceId, teamId: sharedTeamId, name: 'Shared', key: 'SHR' })
          yield* seedTeam(db, { workspaceId, teamId: privateTeamId, name: 'Private', key: 'PRV' })
          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
          yield* db.insert(teamMembers).values([
            { id: `${id}-tm-in-priv`, teamId: privateTeamId, userId: insider.userId, createdAt: now },
            { id: `${id}-tm-in-shr`, teamId: sharedTeamId, userId: insider.userId, createdAt: now },
            { id: `${id}-tm-out-shr`, teamId: sharedTeamId, userId: outsider.userId, createdAt: now }
          ])
          yield* db.insert(repoBindings).values({
            id: repoId,
            workspaceId,
            teamId: sharedTeamId,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            name: 'shared',
            defaultTargetBranch: 'main',
            status: 'active',
            createdAt: now,
            updatedAt: now
          })
          yield* seedTask(db, {
            id: sharedTaskId,
            workspaceId,
            teamId: sharedTeamId,
            key: 'SHR-1',
            number: 1,
            title: 'Shared',
            description: 'Shared'
          })
          yield* seedTask(db, {
            id: privateTaskId,
            workspaceId,
            teamId: privateTeamId,
            key: 'PRV-1',
            number: 1,
            title: 'Private',
            description: 'Private'
          })
          yield* db.insert(changeRequests).values({
            id: crId,
            workspaceId,
            teamId: sharedTeamId,
            repoBindingId: repoId,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            repositoryName: 'shared',
            providerRepositoryId: `pr-${id}`,
            url: `https://github.com/acme/shared/pull/${id}`,
            externalId: id,
            title: 'Shared CR',
            sourceBranch: 'feat',
            targetBranch: 'main',
            status: 'open',
            lastObservedAt: now,
            createdByActorType: 'human',
            createdByActorId: insider.userId,
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runs).values([
            {
              id: sharedRunId,
              workspaceId,
              teamId: sharedTeamId,
              taskId: sharedTaskId,
              loopId: 'review',
              role: 'review',
              resourceVersion: 1,
              claimable: false,
              status: 'completed',
              triggerJson: triggerFor(`${sharedRunId}-event`, now),
              stateJson: stateFor(),
              createdAt: now,
              updatedAt: now
            },
            {
              id: privateRunId,
              workspaceId,
              teamId: privateTeamId,
              taskId: privateTaskId,
              loopId: 'review',
              role: 'review',
              resourceVersion: 1,
              claimable: false,
              status: 'completed',
              triggerJson: triggerFor(`${privateRunId}-event`, now),
              stateJson: stateFor(),
              createdAt: now,
              updatedAt: now
            }
          ])
          yield* db.insert(reviewFindings).values([
            {
              reviewLineage: crId,
              findingId: 'src/shared.ts:1',
              workspaceId,
              reviewRunId: sharedRunId,
              taskId: sharedTaskId,
              changeRequestId: crId,
              raisedBy: [`${id}-att-shared`],
              seats: ['code-review'],
              severity: 'major',
              blocking: true,
              fate: 'open',
              fateHistoryJson: [{ fate: 'open', at: now.toISOString(), source: sharedRunId }],
              createdAt: now,
              updatedAt: now
            },
            {
              reviewLineage: crId,
              findingId: 'src/private.ts:2',
              workspaceId,
              reviewRunId: privateRunId,
              taskId: privateTaskId,
              changeRequestId: crId,
              raisedBy: [`${id}-att-private`],
              seats: ['code-review'],
              severity: 'blocker',
              blocking: true,
              fate: 'open',
              fateHistoryJson: [{ fate: 'open', at: now.toISOString(), source: privateRunId }],
              createdAt: now,
              updatedAt: now
            }
          ])

          // Bad requests when neither or both selectors are provided
          expect((yield* getFindings('', insider.cookie)).status).toBe(400)
          expect((yield* getFindings(`?runId=${sharedRunId}&changeRequestId=${crId}`, insider.cookie)).status).toBe(400)

          // Insider sees private Run's finding and both findings on the CR
          const insiderByRun = yield* getFindings(`?runId=${privateRunId}`, insider.cookie)
          expect(insiderByRun.status).toBe(200)
          expect(insiderByRun.body.items.map((item: { findingId: string }) => item.findingId)).toEqual([
            'src/private.ts:2'
          ])

          const insiderByCr = yield* getFindings(`?changeRequestId=${crId}`, insider.cookie)
          expect(insiderByCr.status).toBe(200)
          expect(insiderByCr.body.items.map((item: { findingId: string }) => item.findingId)).toEqual([
            'src/private.ts:2',
            'src/shared.ts:1'
          ])

          // Outsider gets 404 for the private Run and does NOT see its finding in the shared CR list
          const outsiderByPrivateRun = yield* getFindings(`?runId=${privateRunId}`, outsider.cookie)
          expect(outsiderByPrivateRun.status).toBe(404)

          const outsiderBySharedCr = yield* getFindings(`?changeRequestId=${crId}`, outsider.cookie)
          expect(outsiderBySharedCr.status).toBe(200)
          expect(outsiderBySharedCr.body.items).toHaveLength(1)
          expect(outsiderBySharedCr.body.items[0].findingId).toBe('src/shared.ts:1')

          // Pagination with limit / nextCursor
          const page1 = yield* getFindings(`?changeRequestId=${crId}&limit=1`, insider.cookie)
          expect(page1.status).toBe(200)
          expect(page1.body.items.map((item: { findingId: string }) => item.findingId)).toEqual(['src/private.ts:2'])
          expect(page1.body.nextCursor).toEqual(expect.any(String))

          const page2 = yield* getFindings(
            `?changeRequestId=${crId}&limit=1&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
            insider.cookie
          )

          expect(page2.status).toBe(200)
          expect(page2.body.items.map((item: { findingId: string }) => item.findingId)).toEqual(['src/shared.ts:1'])
          expect(page2.body.nextCursor).toBeUndefined()

          // Malformed cursor returns 400 invalid_cursor
          const invalidCursorRes = yield* getFindings(`?changeRequestId=${crId}&cursor=garbage`, insider.cookie)
          expect(invalidCursorRes.status).toBe(400)
          expect(encodeJsonStringSync(invalidCursorRes.body)).toContain('invalid_cursor')

          // Non-workspace member gets 404 on both runId and changeRequestId
          expect((yield* getFindings(`?runId=${sharedRunId}`, nonMember.cookie)).status).toBe(404)
          expect((yield* getFindings(`?changeRequestId=${crId}`, nonMember.cookie)).status).toBe(404)
        })
      )
  )
})
