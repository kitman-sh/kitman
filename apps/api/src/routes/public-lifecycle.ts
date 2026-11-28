import * as Schema from 'effect/Schema'
import { guard, standard, standardResponse } from '@kitman/core/schema'
import { currentDate } from '@kitman/core/time'
import { routeContextCandidates } from './route-context'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  isScheduleRule,
  LoopDataSchemaRef,
  ScheduleVersion as ScheduleVersionSchema,
  TriggerIngress as TriggerIngressSchema,
  ScheduleMisfirePolicies,
  ScheduleOverlapPolicies,
  ScheduleVersionStatuses,
  formatTraceparent,
  parseTraceparent,
  requestTraceContext,
  type ScheduleVersion,
  type ScheduleMisfirePolicy,
  type ScheduleOverlapPolicy
} from '@kitman/core'
import { EventService, ScheduleHost, ScheduleVersionStore } from '@kitman/application'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { OperationalHttpError, toApiError } from '../http-error'
import { TeamService } from '../services/team-context.service'
import {
  actorRef,
  enumValue,
  idempotencyKey,
  parseLifecycleRouteContext,
  record,
  requireTeamAccess,
  requireWorkspaceAccess,
  runOperational,
  stringValue,
  unsupported
} from './lifecycle-support'

const AnyBody = Schema.Record(Schema.String, Schema.Any)

const LifecycleCapabilitiesResponse = Schema.Struct({
  contractVersion: Schema.Literal('run.v1'),
  capabilities: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.Union([Schema.Literal('supported'), Schema.Literal('unsupported')])
    })
  )
})

const UnsupportedResponse = Schema.Struct({
  contractVersion: Schema.Literal('run.v1'),
  capability: Schema.String,
  status: Schema.Literal('unsupported')
})

const PublicLifecycleRoutes = new Elysia({ name: 'kitman/public-lifecycle', tags: ['Operational lifecycle'] })
  .get(
    '/lifecycle-capabilities',
    () => ({
      contractVersion: 'run.v1' as const,
      capabilities: [
        { name: 'trigger-admission', status: 'supported' as const },
        { name: 'schedule-version-publication', status: 'supported' as const },
        { name: 'data-lifecycle-offboarding', status: 'supported' as const },
        { name: 'runner-work-unit-compatibility', status: 'supported' as const },
        { name: 'delivery-reconciliation', status: 'unsupported' as const },
        { name: 'evidence-catalog', status: 'unsupported' as const }
      ]
    }),
    { response: { 200: standardResponse(LifecycleCapabilitiesResponse) } }
  )
  .post(
    '/events',
    ({ body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLifecycleRouteContext(actorCandidate, runCandidate)
      const ingress = body
      const workspaceId = stringValue(ingress.event?.workspaceId, 'event.workspaceId')
      const key = idempotencyKey(request)

      if (ingress.idempotencyKey !== undefined && ingress.idempotencyKey !== key)
        throw new OperationalHttpError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Ingress idempotency key does not match the request'
        )

      // SAFETY: only reached when the traceparent header is present (checked by the condition).
      return runOperational(
        run,
        Effect.gen(function* () {
          yield* requireWorkspaceAccess(actor, workspaceId)

          if (ingress.event.teamId !== undefined) yield* requireTeamAccess(actor, ingress.event.teamId)
          const events = yield* EventService

          return yield* events.ingest({
            ingress: {
              ...ingress,
              idempotencyKey: key,
              ...(() => {
                const current = requestTraceContext(request) ?? parseTraceparent(request.headers.get('traceparent'))

                return current === undefined ? {} : { traceparent: formatTraceparent(current) }
              })()
            },
            authorization: {
              workspaceId,
              ...(ingress.event.teamId === undefined ? undefined : { teamId: ingress.event.teamId }),
              actor: actorRef(actor),
              canWrite: true
            }
          })
        })
      )
    },
    {
      body: standard(TriggerIngressSchema),
      response: { 200: standardResponse(Schema.Any), 201: standardResponse(Schema.Any) }
    }
  )
  .post(
    '/schedules/:scheduleId/versions',
    ({ params, body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLifecycleRouteContext(actorCandidate, runCandidate)
      const input = record(body, 'Schedule version input')
      const workspaceId = stringValue(input.workspaceId, 'workspaceId')

      if (!isScheduleRule(input.rule))
        throw new OperationalHttpError(400, 'VALIDATION_FAILED', 'Schedule rule is invalid')
      const rule = input.rule
      const inputSchemaRef = input.inputSchemaRef

      if (inputSchemaRef !== undefined && !guard(LoopDataSchemaRef)(inputSchemaRef))
        throw new OperationalHttpError(400, 'VALIDATION_FAILED', 'Schedule input schema is invalid')
      const key = idempotencyKey(request)
      // Schedule publication is content-addressed by the canonical store. The header is required at the transport boundary.
      void key

      return runOperational(
        run,
        Effect.gen(function* () {
          yield* requireWorkspaceAccess(actor, workspaceId)
          const teamId = stringValue(input.teamId, 'teamId')
          const team = yield* requireTeamAccess(actor, teamId)

          if (team.workspaceId !== workspaceId)
            return yield* new OperationalHttpError(
              400,
              'SCOPE_MISMATCH',
              'Team does not belong to the selected Workspace'
            )
          const loopId = stringValue(input.loopId, 'loopId')
          const scheduledInput = input.input
          const store = yield* ScheduleVersionStore

          return yield* store.publish({
            scheduleId: params.scheduleId,
            workspaceId,
            teamId,
            loopId,
            ...(input.name === undefined ? undefined : { name: stringValue(input.name, 'name') }),
            timezone: stringValue(input.timezone, 'timezone'),
            rule,
            ...(inputSchemaRef === undefined ? undefined : { inputSchemaRef }),
            misfirePolicy: enumValue<ScheduleMisfirePolicy>(
              input.misfirePolicy,
              'misfirePolicy',
              ScheduleMisfirePolicies
            ),
            overlapPolicy: enumValue<ScheduleOverlapPolicy>(
              input.overlapPolicy,
              'overlapPolicy',
              ScheduleOverlapPolicies
            ),
            maxCatchUp: Number(input.maxCatchUp),
            // SAFETY: a Schedule's input is JSON the Loop decodes when the Schedule starts it.
            ...(scheduledInput === undefined
              ? undefined
              : { input: scheduledInput as Exclude<ScheduleVersion['input'], undefined> }),
            ...(input.status === undefined
              ? undefined
              : { status: enumValue(input.status, 'status', ScheduleVersionStatuses) }),
            ...(RuntimeType.isNumber(input.misfireGraceSeconds)
              ? { misfireGraceSeconds: input.misfireGraceSeconds }
              : undefined),
            actor: actorRef(actor)
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ scheduleId: Schema.String })),
      body: standard(AnyBody),
      response: { 200: standardResponse(ScheduleVersionSchema), 201: standardResponse(ScheduleVersionSchema) }
    }
  )
  .post('/schedules/:scheduleId/fires', () => unsupported('schedule.fire-ledger.public-ingress'), {
    params: standard(Schema.Struct({ scheduleId: Schema.String })),
    body: standard(AnyBody),
    response: { 501: standardResponse(UnsupportedResponse) }
  })
  .post(
    '/teams/:teamId/loops/:loopId/schedules/:scheduleId/test',
    ({ params, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLifecycleRouteContext(actorCandidate, runCandidate)
      const key = idempotencyKey(request)

      return runOperational(
        run,
        Effect.gen(function* () {
          yield* requireTeamAccess(actor, params.teamId)
          const teams = yield* TeamService

          const team = yield* teams.get(params.teamId).pipe(Effect.mapError(toApiError))

          const schedules = yield* ScheduleHost

          return yield* schedules
            .test({
              workspaceId: team.workspaceId,
              teamId: team.id,
              loopId: params.loopId,
              scheduleId: params.scheduleId,
              idempotencyKey: key,
              receivedAt: (yield* currentDate).toISOString()
            })
            .pipe(Effect.mapError(toApiError))
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String, loopId: Schema.String, scheduleId: Schema.String })),
      response: { 200: standardResponse(Schema.Any) }
    }
  )
  .get(
    '/teams/:teamId/loops/:loopId/schedules',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLifecycleRouteContext(actorCandidate, runCandidate)

      return runOperational(
        run,
        Effect.gen(function* () {
          yield* requireTeamAccess(actor, params.teamId)
          const teams = yield* TeamService

          const team = yield* teams.get(params.teamId).pipe(Effect.mapError(toApiError))

          const schedules = yield* ScheduleVersionStore

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* schedules.listCurrent({
            workspaceId: team.workspaceId,
            teamId: team.id,
            loopId: params.loopId
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String, loopId: Schema.String })),
      response: { 200: standardResponse(Schema.Array(ScheduleVersionSchema)) }
    }
  )
  .get(
    '/teams/:teamId/schedules',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLifecycleRouteContext(actorCandidate, runCandidate)

      return runOperational(
        run,
        Effect.gen(function* () {
          yield* requireTeamAccess(actor, params.teamId)
          const teams = yield* TeamService

          const team = yield* teams.get(params.teamId).pipe(Effect.mapError(toApiError))

          const schedules = yield* ScheduleVersionStore

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* schedules.listTeam({
            workspaceId: team.workspaceId,
            teamId: team.id
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      response: {
        200: standardResponse(
          Schema.Array(
            Schema.Struct({
              ...ScheduleVersionSchema.fields,
              kit: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
            })
          )
        )
      }
    }
  )
  .post('/deliveries', () => unsupported('delivery.reconciliation'), {
    body: standard(AnyBody),
    response: { 501: standardResponse(UnsupportedResponse) }
  })
  .post('/evidence', () => unsupported('evidence.catalog'), {
    body: standard(AnyBody),
    response: { 501: standardResponse(UnsupportedResponse) }
  })
  .get('/evidence/:evidenceId', () => unsupported('evidence.catalog'), {
    params: standard(Schema.Struct({ evidenceId: Schema.String })),
    response: { 501: standardResponse(UnsupportedResponse) }
  })
  .post('/runner-profiles/:profileId/resolve', () => unsupported('runner-profile.resolve'), {
    params: standard(Schema.Struct({ profileId: Schema.String })),
    body: standard(AnyBody),
    response: { 501: standardResponse(UnsupportedResponse) }
  })

export const PublicLifecycleApiRoutes = new Elysia().use(PublicLifecycleRoutes)
