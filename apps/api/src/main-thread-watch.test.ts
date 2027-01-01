import { describe, expect, it } from '@effect/vitest'
import { mintStepCredential } from '@kitman/core'
import { KitmanDb } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { AgentBindings } from './auth/agent-actor'
import { BetterAuthService } from './auth/auth'
import { ForbiddenError } from './http-error'
import { CurrentWork, namingWork, turnTo } from './main-thread-watch'
import { block, blockUntilLogged, messages, watched } from './main-thread-watch.fixture'
import { actorPlugin } from './plugins/actor'
import { effectPlugin } from './plugins/effect'
import { stepRefusalsPlugin } from './plugins/step-refusals'
import { StepCredentialHeader } from './routes/step-attempts'
import { RunnerService } from './services/runner.service'

describe('watchMainThread', () => {
  it.live('names the work that blocks the API while it still does, and says how long it took once it is over', () =>
    Effect.gen(function* () {
      const logged = yield* watched

      const during = yield* Effect.sync(() => blockUntilLogged(logged)).pipe(
        Effect.provideService(CurrentWork, 'change request reconciliation')
      )

      expect(during).toMatchObject([
        { message: 'api.blocked', level: 'WARN', annotations: { work: 'change request reconciliation' } }
      ])
      expect(during[0]?.annotations.blocked_ms).toBeGreaterThanOrEqual(900)

      yield* Effect.sleep('500 millis')

      expect(messages(logged())).toEqual([
        ['api.blocked', 'change request reconciliation'],
        ['api.unblocked', 'change request reconciliation']
      ])
    }).pipe(Effect.scoped, namingWork)
  )

  it.live('logs nothing of work that lets the API go on within a second', () =>
    Effect.gen(function* () {
      const logged = yield* watched

      yield* Effect.sync(() => block(400))
      yield* Effect.sleep('200 millis')
      yield* Effect.sync(() => block(400))
      yield* Effect.sleep('200 millis')

      expect(logged()).toEqual([])
    }).pipe(Effect.scoped, namingWork)
  )

  it.live('names a request by its route and the ids in it, whatever other fibers did before', () =>
    Effect.gen(function* () {
      const logged = yield* watched
      const runId = '01a28018-e164-76a2-9474-0326407f7941'

      const app = new Elysia()
        .use(effectPlugin(yield* Effect.context<never>()))
        .get('/v1/runs/:runId/files/:name', ({ run }) => run(Effect.sync(() => messages(blockUntilLogged(logged)))))

      const response = yield* Effect.promise(() =>
        app.handle(new Request(`http://localhost/v1/runs/${runId}/files/secret-name`))
      )

      expect(yield* Effect.promise(() => response.json())).toEqual([
        ['api.blocked', `GET /v1/runs/:runId/files/:name runId=${runId}`]
      ])
    }).pipe(Effect.scoped, namingWork)
  )

  it.live('names who a request is from being worked out by that request', () =>
    Effect.gen(function* () {
      const logged = yield* watched
      const runId = '01a28018-e164-76a2-9474-0326407f7941'

      const auth = {
        api: {
          getSession: () => {
            blockUntilLogged(logged)

            return Promise.resolve({ user: { id: 'human-1' }, session: { activeOrganizationId: 'workspace-1' } })
          }
        }
      }

      const context = (yield* Effect.context<never>()).pipe(
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(BetterAuthService, { auth } as never),
        Context.add(
          AgentBindings,
          AgentBindings.of({ holdsRunner: () => Effect.succeed(true), find: () => Effect.undefined })
        ),
        // SAFETY: test double; GET requests never invoke the side-attempt write guard query.
        Context.add(KitmanDb, {} as never)
      )

      const app = new Elysia()
        .use(
          actorPlugin(Effect.runPromiseWith(context), {
            cliOauthClientId: 'kitman-cli',
            betterAuthUrl: 'http://localhost',
            webAppUrl: 'http://localhost',
            corsOrigins: []
          })
        )
        .get('/v1/runs/:runId', () => 'shown')

      yield* Effect.promise(() => app.handle(new Request(`http://localhost/v1/runs/${runId}`)))

      expect(messages(logged())[0]).toEqual(['api.blocked', `GET /v1/runs/:runId runId=${runId}`])
    }).pipe(Effect.scoped, namingWork)
  )

  it.effect('names the recording of a refusal by the request that was refused', () =>
    Effect.gen(function* () {
      const works: string[] = []

      const context = Context.make(
        RunnerService,
        // SAFETY: test double; only the members this test exercises are provided.
        RunnerService.of({
          recordStepRefusal: () => Effect.map(CurrentWork, work => void works.push(work))
        } as never)
      )

      const app = new Elysia().use(stepRefusalsPlugin(Effect.runPromiseWith(context))).post('/v1/teams/:name', () => {
        throw new ForbiddenError('Not yours')
      })

      yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/teams/secret-name', {
            method: 'POST',
            headers: {
              [StepCredentialHeader]: mintStepCredential('secret', {
                stepAttemptId: 'attempt-1',
                leaseId: 'lease-1',
                fencingToken: '1'
              })
            }
          })
        )
      )

      expect(works).toEqual(['POST /v1/teams/:name'])
    })
  )

  it.live('names work done outside a fiber', () =>
    Effect.gen(function* () {
      const logged = yield* watched

      yield* Effect.sync(() => {
        turnTo('POST /v1/auth/*')
        blockUntilLogged(logged)
      })

      expect(messages(logged())[0]).toEqual(['api.blocked', 'POST /v1/auth/*'])
    }).pipe(Effect.scoped)
  )

  it.live('says it cannot tell the work when nothing has named it since the main thread was last free', () =>
    Effect.gen(function* () {
      const logged = yield* watched

      turnTo('GET /v1/health')
      yield* Effect.sleep('300 millis')
      yield* Effect.sync(() => blockUntilLogged(logged))

      expect(logged()[0]?.annotations).toMatchObject({ work: 'unknown', last_work: 'GET /v1/health' })
    }).pipe(Effect.scoped)
  )
})
