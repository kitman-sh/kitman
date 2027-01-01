import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { InternalError } from '../http-error'
import { currentDate } from '@kitman/core/time'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  RunnerCapabilitiesUpdate,
  RunnerCredentialProvisionInput,
  RunnerControlCommandListInput,
  ProjectedRunner,
  Runner,
  RunnerCreate,
  RunnerEnvironmentMatch,
  RunnerEnvironmentMatchInput,
  RunnerFlightDeck,
  RunnerFlightDeckInput,
  RunnerFlightDeckLiveSnapshot,
  RunnerFlightDeckLiveSnapshotInput,
  RunnerHeartbeatInput,
  RunnerList,
  RunnerActivityList,
  RunnerSummary,
  RunnerModelsList,
  RunnerModelsQuery,
  WorkUnitClaimInput,
  WorkUnitCompletion,
  WorkUnitHeartbeatInput,
  WorkUnitHeartbeatResult,
  WorkUnitReleaseInput,
  WorkUnitClaimResult,
  EmbeddingClaimInput,
  EmbeddingClaimResult,
  EmbeddingCompleteInput,
  EmbeddingCompleteResult,
  RunnerTeamGrant,
  RunnerTeamGrantCreate,
  RunnerTeamGrantDeleteResult,
  RunnerTeamGrantList,
  RunnerEmbedderStatusList,
  RunnerHarnessHoldClearResult,
  RunnerHarnessHoldList,
  RunnerLogin,
  RunnerLoginInput,
  RunnerLoginList,
  RunnerLoginRemoveResult,
  RunnerWorkspaceAttachment,
  RunnerWorkspaceAttachmentCreate,
  RunnerWorkspaceAttachmentDeleteResult,
  RunnerWorkspaceAttachmentList,
  RunnerRegistrationResult,
  RunnerReplica,
  RunnerReplicaCreate,
  RunnerReplicaHeartbeatInput,
  RunnerReplicaList,
  RunnerDefaultHarnessInput,
  RunnerSettingsHistory,
  RunnerSettingsUpdate,
  RunnerEnvironments,
  RunnerEnvironmentsQuery,
  RunnerRoom,
  RunnerRoomQuery,
  RunnerSizes,
  RunnerRescope,
  RunnerUpdate,
  RunnerUpdateRequested,
  RunnerRemoveResult,
  ControlCommandList
} from '@kitman/core'
import { TeamReader } from '@kitman/db/team-reader'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { outdatedClientProtocol } from '../auth/client-protocol'
import { RunnerHeaders } from '@kitman/live/rpc/runner'
import type { RunEffect } from '../plugins/effect'
import { RunnerService } from '../services/runner.service'
import { LiveEventService } from '../services/live-event.service'

type RunnerRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RunnerService | LiveEventService>
}

const parseRunnerRouteContext = createAuthenticatedRouteContextParser<RunnerRouteContext>()

/** The Runner protocol is Kitman's own work, as over the socket: the Runner's grants, which the service checks, bound it. */
const asProtocol = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, TeamReader, undefined)

export const RunnerRoutes = new Elysia({ tags: ['Runners'] })
  .use(
    new Elysia({ prefix: '/workspaces/:workspaceId/runners' })
      .get(
        '/',
        ({ params, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

          return run(
            Effect.gen(function* () {
              const service = yield* RunnerService

              return yield* service.list(actor, params.workspaceId)
            })
          )
        },
        {
          params: standard(Schema.Struct({ workspaceId: Schema.String })),
          response: { 200: standardResponse(RunnerList) }
        }
      )
      .get(
        '/summary',
        ({ params, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

          return run(Effect.flatMap(RunnerService, service => service.summary(actor, params.workspaceId)))
        },
        {
          params: standard(Schema.Struct({ workspaceId: Schema.String })),
          response: { 200: standardResponse(RunnerSummary) }
        }
      )
      .get(
        '/activity',
        ({ params, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

          return run(Effect.flatMap(RunnerService, service => service.activity(actor, params.workspaceId)))
        },
        {
          params: standard(Schema.Struct({ workspaceId: Schema.String })),
          response: { 200: standardResponse(RunnerActivityList) }
        }
      )
      .get(
        '/models',
        ({ params, query, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

          return run(Effect.flatMap(RunnerService, service => service.listModels(actor, params.workspaceId, query)))
        },
        {
          params: standard(Schema.Struct({ workspaceId: Schema.String })),
          query: standard(RunnerModelsQuery),
          response: { 200: standardResponse(RunnerModelsList) }
        }
      )
      .post(
        '/',
        ({ params, body, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

          return run(
            Effect.gen(function* () {
              const service = yield* RunnerService

              return yield* service.register(actor, params.workspaceId, body)
            })
          )
        },
        {
          params: standard(Schema.Struct({ workspaceId: Schema.String })),
          body: standard(RunnerCreate),
          response: { 200: standardResponse(RunnerRegistrationResult) }
        }
      )
      .post(
        '/flight-deck',
        ({ params, body, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

          return run(
            Effect.gen(function* () {
              const service = yield* RunnerService

              if (service.getFlightDeck === undefined)
                return yield* new InternalError({ message: 'Runner Flight Deck service is not available' })

              return yield* service.getFlightDeck(actor, params.workspaceId, body)
            })
          )
        },
        {
          params: standard(Schema.Struct({ workspaceId: Schema.String })),
          body: standard(RunnerFlightDeckInput),
          response: { 200: standardResponse(RunnerFlightDeck) }
        }
      )
      .post(
        '/flight-deck/live-snapshot',
        ({ params, body, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

          return run(
            Effect.gen(function* () {
              const service = yield* RunnerService
              const liveEvents = yield* LiveEventService

              if (service.getFlightDeck === undefined)
                return yield* new InternalError({ message: 'Runner Flight Deck service is not available' })

              if (liveEvents.validateWebCursor === undefined)
                return yield* new InternalError({
                  message: 'Runner Flight Deck lower-bound validation is not available'
                })
              yield* liveEvents.validateWebCursor(actor, {
                scope: { kind: 'workspace', workspaceId: params.workspaceId },
                afterCursor: body.workspaceCursor
              })

              const input: RunnerFlightDeckInput = {
                ...(body.runIds === undefined ? undefined : { runIds: body.runIds }),
                ...(body.limitPerRunnerRun === undefined ? undefined : { limitPerRunnerRun: body.limitPerRunnerRun }),
                ...(body.staleAfterSeconds === undefined ? undefined : { staleAfterSeconds: body.staleAfterSeconds })
              }

              const data = yield* service.getFlightDeck(actor, params.workspaceId, input)

              return {
                data,
                snapshot: {
                  source: 'http_snapshot' as const,
                  collection: 'runner_flight_deck' as const,
                  scope: { kind: 'workspace' as const, workspaceId: params.workspaceId },
                  input: {
                    runIds: [...(body.runIds ?? [])],
                    limitPerRunnerRun: body.limitPerRunnerRun ?? 20,
                    ...(body.staleAfterSeconds === undefined
                      ? undefined
                      : { staleAfterSeconds: body.staleAfterSeconds })
                  },
                  capturedAt: (yield* currentDate).toISOString(),
                  consistency: 'lower_bound' as const,
                  lowerBound: body.workspaceCursor,
                  isComplete: data.coverage.isComplete
                }
              }
            })
          )
        },
        {
          params: standard(Schema.Struct({ workspaceId: Schema.String })),
          body: standard(RunnerFlightDeckLiveSnapshotInput),
          response: { 200: standardResponse(RunnerFlightDeckLiveSnapshot) }
        }
      )
  )
  .get(
    '/teams/:teamId/foreground-runners',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.listForegroundCandidates === undefined)
            return yield* new InternalError({ message: 'Foreground Runner discovery is unavailable' })

          return yield* service.listForegroundCandidates(actor, params.teamId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      response: { 200: standardResponse(RunnerList) }
    }
  )
  .post(
    '/runners/:runnerId/work-units/heartbeat',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        asProtocol(
          Effect.gen(function* () {
            const service = yield* RunnerService

            if (service.heartbeatWorkUnit === undefined)
              return yield* new InternalError({ message: 'Work Unit heartbeats are not available' })

            return yield* service.heartbeatWorkUnit(actor, params.runnerId, body)
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(WorkUnitHeartbeatInput),
      response: { 200: standardResponse(WorkUnitHeartbeatResult) }
    }
  )
  .post(
    '/runners/:runnerId/work-units/complete',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        asProtocol(
          Effect.gen(function* () {
            const service = yield* RunnerService

            if (service.completeWorkUnit === undefined)
              return yield* new InternalError({ message: 'Work Unit completion is not available' })

            return yield* service.completeWorkUnit(actor, params.runnerId, body)
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(WorkUnitCompletion),
      response: { 200: standardResponse(Schema.Void) }
    }
  )
  .post(
    '/runners/:runnerId/work-units/release',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        asProtocol(
          Effect.gen(function* () {
            const service = yield* RunnerService

            if (service.releaseWorkUnit === undefined)
              return yield* new InternalError({ message: 'Work Unit release is not available' })

            return yield* service.releaseWorkUnit(actor, params.runnerId, body)
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(WorkUnitReleaseInput),
      response: { 200: standardResponse(Schema.Void) }
    }
  )
  .post(
    '/runners/:runnerId/credential',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.provisionCredential === undefined)
            return yield* new InternalError({ message: 'Runner credential provisioning is unavailable' })

          return yield* service.provisionCredential(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerCredentialProvisionInput),
      response: { 200: standardResponse(Runner) }
    }
  )
  .patch(
    '/runners/:runnerId/scope',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.rescope === undefined)
            return yield* new InternalError({ message: 'Runner scope management is unavailable' })

          return yield* service.rescope(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerRescope),
      response: { 200: standardResponse(ProjectedRunner) }
    }
  )
  // Not `/runners/:runnerId`, which would take the Runner RPC socket at `/runners/rpc`.
  .get(
    '/runners/:runnerId/state',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.get === undefined || service.unclaimedEnvironments === undefined)
            return yield* new InternalError({ message: 'Reading a Runner is unavailable' })

          return {
            ...(yield* service.get(actor, params.runnerId)),
            unclaimedEnvironments: yield* service.unclaimedEnvironments(actor, params.runnerId)
          }
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(ProjectedRunner) }
    }
  )
  .post(
    '/runners/:runnerId/update',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.requestUpdate === undefined)
            return yield* new InternalError({ message: 'Runner updates are unavailable' })

          return yield* service.requestUpdate(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerUpdateRequested) }
    }
  )
  .post(
    '/runners/:runnerId/drain',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.drain === undefined)
            return yield* new InternalError({ message: 'Runner draining is unavailable' })

          return yield* service.drain(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerUpdateRequested) }
    }
  )
  .patch(
    '/runners/:runnerId',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.update === undefined)
            return yield* new InternalError({ message: 'Runner editing is unavailable' })

          return yield* service.update(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerUpdate),
      response: { 200: standardResponse(ProjectedRunner) }
    }
  )
  .delete(
    '/runners/:runnerId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.remove === undefined)
            return yield* new InternalError({ message: 'Runner removal is unavailable' })

          return yield* service.remove(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerRemoveResult) }
    }
  )
  .put(
    '/runners/:runnerId/default-harness',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.setDefaultHarness === undefined)
            return yield* new InternalError({ message: 'Runner default Harness is unavailable' })

          return yield* service.setDefaultHarness(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerDefaultHarnessInput),
      response: { 200: standardResponse(Runner) }
    }
  )
  .patch(
    '/runners/:runnerId/settings',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.updateSettings === undefined)
            return yield* new InternalError({ message: 'Runner settings are unavailable' })

          return yield* service.updateSettings(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerSettingsUpdate),
      response: { 200: standardResponse(ProjectedRunner) }
    }
  )
  .get(
    '/runners/:runnerId/settings/history',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.settingsHistory === undefined)
            return yield* new InternalError({ message: 'Runner settings history is unavailable' })

          return yield* service.settingsHistory(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerSettingsHistory) }
    }
  )
  .get(
    '/runners/:runnerId/sizes',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.sizes === undefined) return yield* new InternalError({ message: 'Runner sizes are unavailable' })

          return yield* service.sizes(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerSizes) }
    }
  )
  .get(
    '/runners/:runnerId/environments',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.environments === undefined)
            return yield* new InternalError({ message: 'Runner Environments are unavailable' })

          return yield* service.environments(actor, params.runnerId, query)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      query: standard(RunnerEnvironmentsQuery),
      response: { 200: standardResponse(RunnerEnvironments) }
    }
  )
  .get(
    '/runners/:runnerId/room',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.room === undefined)
            return yield* new InternalError({ message: 'Runner room comparison is unavailable' })

          return yield* service.room(actor, params.runnerId, query)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      query: standard(RunnerRoomQuery),
      response: { 200: standardResponse(RunnerRoom) }
    }
  )
  .post(
    '/runners/:runnerId/team-grants',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.addTeamGrant === undefined)
            return yield* new InternalError({ message: 'Runner Team grants are unavailable' })

          return yield* service.addTeamGrant(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerTeamGrantCreate),
      response: { 200: standardResponse(RunnerTeamGrant) }
    }
  )
  .get(
    '/runners/:runnerId/team-grants',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.listTeamGrants === undefined)
            return yield* new InternalError({ message: 'Runner Team grants are unavailable' })

          return yield* service.listTeamGrants(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerTeamGrantList) }
    }
  )
  .delete(
    '/runners/:runnerId/team-grants/:teamId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.removeTeamGrant === undefined)
            return yield* new InternalError({ message: 'Runner Team grants are unavailable' })

          return yield* service.removeTeamGrant(actor, params.runnerId, params.teamId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String, teamId: Schema.String })),
      response: { 200: standardResponse(RunnerTeamGrantDeleteResult) }
    }
  )
  .get(
    '/runners/:runnerId/embedders',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.listEmbedders === undefined)
            return yield* new InternalError({ message: 'Runner embedder status is unavailable' })

          return yield* service.listEmbedders(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerEmbedderStatusList) }
    }
  )
  .get(
    '/runners/:runnerId/harness-holds',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.listHarnessHolds === undefined)
            return yield* new InternalError({ message: 'Runner Harness holds are unavailable' })

          return yield* service.listHarnessHolds(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerHarnessHoldList) }
    }
  )
  .delete(
    '/runners/:runnerId/harness-holds/:harness',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.clearHarnessHold === undefined)
            return yield* new InternalError({ message: 'Runner Harness holds are unavailable' })

          return yield* service.clearHarnessHold(actor, params.runnerId, params.harness)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String, harness: Schema.String })),
      response: { 200: standardResponse(RunnerHarnessHoldClearResult) }
    }
  )
  .get(
    '/runners/:runnerId/logins',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.listLogins === undefined)
            return yield* new InternalError({ message: 'Runner logins are unavailable' })

          return yield* service.listLogins(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerLoginList) }
    }
  )
  .put(
    '/runners/:runnerId/logins/:harness',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.setLogin === undefined)
            return yield* new InternalError({ message: 'Runner logins are unavailable' })

          return yield* service.setLogin(actor, params.runnerId, params.harness, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String, harness: Schema.String })),
      body: standard(RunnerLoginInput),
      response: { 200: standardResponse(RunnerLogin) }
    }
  )
  .delete(
    '/runners/:runnerId/logins/:harness',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.removeLogin === undefined)
            return yield* new InternalError({ message: 'Runner logins are unavailable' })

          return yield* service.removeLogin(actor, params.runnerId, params.harness)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String, harness: Schema.String })),
      response: { 200: standardResponse(RunnerLoginRemoveResult) }
    }
  )
  .post(
    '/runners/:runnerId/workspace-attachments',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.attachWorkspace === undefined)
            return yield* new InternalError({ message: 'Runner Workspace attachments are unavailable' })

          return yield* service.attachWorkspace(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerWorkspaceAttachmentCreate),
      response: { 200: standardResponse(RunnerWorkspaceAttachment) }
    }
  )
  .get(
    '/runners/:runnerId/workspace-attachments',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.listWorkspaceAttachments === undefined)
            return yield* new InternalError({ message: 'Runner Workspace attachments are unavailable' })

          return yield* service.listWorkspaceAttachments(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerWorkspaceAttachmentList) }
    }
  )
  .delete(
    '/runners/:runnerId/workspace-attachments/:workspaceId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.detachWorkspace === undefined)
            return yield* new InternalError({ message: 'Runner Workspace attachments are unavailable' })

          return yield* service.detachWorkspace(actor, params.runnerId, params.workspaceId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String, workspaceId: Schema.String })),
      response: { 200: standardResponse(RunnerWorkspaceAttachmentDeleteResult) }
    }
  )
  .get(
    '/runners/:runnerId/replicas',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          return yield* service.listReplicas(actor, params.runnerId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      response: { 200: standardResponse(RunnerReplicaList) }
    }
  )
  .post(
    '/runners/:runnerId/replicas',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          return yield* service.registerReplica(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerReplicaCreate),
      response: { 200: standardResponse(RunnerReplica) }
    }
  )
  .post(
    '/runners/:runnerId/replicas/:replicaId/heartbeat',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          return yield* service.heartbeatReplica(actor, params.runnerId, params.replicaId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String, replicaId: Schema.String })),
      body: standard(RunnerReplicaHeartbeatInput),
      response: { 200: standardResponse(RunnerReplica) }
    }
  )
  .post(
    '/runners/:runnerId/replicas/:replicaId/stop',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.stopReplica === undefined)
            return yield* new InternalError({ message: 'RunnerReplica stopping is not available' })

          return yield* service.stopReplica(actor, params.runnerId, params.replicaId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String, replicaId: Schema.String })),
      response: { 200: standardResponse(RunnerReplica) }
    }
  )
  .post(
    '/runners/:runnerId/control-commands',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          return yield* service.listControlCommands(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerControlCommandListInput),
      response: { 200: standardResponse(ControlCommandList) }
    }
  )
  .post(
    '/runners/:runnerId/work-units/claim',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        asProtocol(
          Effect.gen(function* () {
            const service = yield* RunnerService

            if (service.claimWorkUnit === undefined)
              return yield* new InternalError({ message: 'Work Unit claiming is not available' })

            return yield* service.claimWorkUnit(actor, params.runnerId, body)
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(WorkUnitClaimInput),
      response: { 200: standardResponse(WorkUnitClaimResult) }
    }
  )
  .post(
    '/runners/:runnerId/embeddings/claim',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        asProtocol(
          Effect.gen(function* () {
            const service = yield* RunnerService

            if (service.claimEmbedding === undefined)
              return yield* new InternalError({ message: 'Embedding claiming is not available' })

            return yield* service.claimEmbedding(actor, params.runnerId, body)
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(EmbeddingClaimInput),
      response: { 200: standardResponse(EmbeddingClaimResult) }
    }
  )
  .post(
    '/runners/:runnerId/embeddings/complete',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        asProtocol(
          Effect.gen(function* () {
            const service = yield* RunnerService

            if (service.completeEmbedding === undefined)
              return yield* new InternalError({ message: 'Embedding completion is not available' })

            return yield* service.completeEmbedding(actor, params.runnerId, body)
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(EmbeddingCompleteInput),
      response: { 200: standardResponse(EmbeddingCompleteResult) }
    }
  )
  .post(
    '/runners/:runnerId/heartbeat',
    ({ params, body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)
      const sent = request.headers.get(RunnerHeaders.protocolVersion)
      const sandboxes = request.headers.get(RunnerHeaders.sandboxes)?.split(',') ?? []
      const settings = request.headers.get(RunnerHeaders.settings)?.split(',') ?? []

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          return yield* service.heartbeat(actor, params.runnerId, body, {
            protocolOutdated: outdatedClientProtocol(sent) !== undefined,
            beforeVm: !sandboxes.includes('vm'),
            beforeRoom: !settings.includes('memoryGib'),
            beforePreviousHarnesses: !settings.includes('previousHarnesses'),
            beforeEnvironmentDisk: !settings.includes('environmentDiskGib')
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerHeartbeatInput),
      response: { 200: standardResponse(Runner) }
    }
  )
  .put(
    '/runners/:runnerId/capabilities',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          return yield* service.updateCapabilities(actor, params.runnerId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ runnerId: Schema.String })),
      body: standard(RunnerCapabilitiesUpdate),
      response: { 200: standardResponse(Runner) }
    }
  )
  .post(
    '/runners/environment-match',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunnerRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* RunnerService

          return yield* service.matchEnvironment(actor, body)
        })
      )
    },
    {
      body: standard(RunnerEnvironmentMatchInput),
      response: { 200: standardResponse(RunnerEnvironmentMatch) }
    }
  )
