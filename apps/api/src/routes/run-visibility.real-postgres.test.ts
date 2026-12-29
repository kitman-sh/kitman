import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, missionMembers, missions, organizations, runs, teams, visionMembers, visions } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `run-visibility-${createId()}`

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

const show = (runId: string, cookie: string) =>
  Effect.gen(function* () {
    const handled = yield* app

    const response = yield* Effect.promise(() =>
      handled.handle(new Request(new URL(`/v1/runs/${runId}`, apiUrl), { headers: { cookie } }))
    )

    return response.status
  })

contract('runs.show for a Run with no Task', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(app)))

  it.live(
    "refuses a teamless Run of a private Mission or Vision to a Workspace member outside it, and shows a Team's Run as before",
    () =>
      Effect.gen(function* () {
        const workspaceId = `${id}-workspace`
        const missionId = `${id}-mission`
        const visionId = `${id}-vision`
        const teamId = `${id}-team`
        const now = toDate(wallClockMillis())
        const insider = yield* signUp('insider')
        const outsider = yield* signUp('outsider')

        const run = (name: string, fields: { readonly teamId?: string; readonly context?: object }) => ({
          id: `${id}-${name}`,
          workspaceId,
          teamId: fields.teamId ?? null,
          loopId: 'pm',
          // SAFETY: a manual trigger and an empty state are all runs.show answers with.
          triggerJson: {
            event: 'manual.requested',
            eventId: `${id}-${name}-event`,
            occurredAt: now.toISOString(),
            metadata: {}
          } as never,
          // SAFETY: as above.
          stateJson: { stepStates: [], resultMetadata: {} } as never,
          // SAFETY: readers look only at the Run Context's Mission and Vision ids.
          contextJson: (fields.context ?? null) as never,
          resourceVersion: 1,
          claimable: false
        })

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db
              .insert(organizations)
              .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
            yield* db.insert(members).values(
              [insider, outsider].map(person => ({
                id: createId(),
                organizationId: workspaceId,
                userId: person.userId,
                role: 'member',
                createdAt: now
              }))
            )
            yield* db
              .insert(teams)
              .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
            yield* db
              .insert(visions)
              .values({ id: visionId, workspaceId, name: 'Private', status: 'active', visibility: 'private' })
            yield* db
              .insert(missions)
              .values({ id: missionId, workspaceId, name: 'Private', status: 'active', visibility: 'private' })
            yield* db.insert(visionMembers).values({ visionId, userId: insider.userId })
            yield* db.insert(missionMembers).values({ missionId, userId: insider.userId })
            yield* db
              .insert(runs)
              .values([
                run('of-mission', { context: { mission: { id: missionId } } }),
                run('of-vision', { context: { vision: { id: visionId } } }),
                run('of-team', { teamId })
              ])
          })
        )

        const statuses = (cookie: string) =>
          Effect.forEach(['of-mission', 'of-vision', 'of-team'], name => show(`${id}-${name}`, cookie))

        expect(yield* statuses(insider.cookie)).toEqual([200, 200, 200])
        expect(yield* statuses(outsider.cookie)).toEqual([404, 404, 200])
      }),
    60_000
  )
})
