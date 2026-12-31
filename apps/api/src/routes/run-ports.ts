import { type RunPortAction, RunPortsInput, RunPortsResult } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, InternalError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { AuditService, type AuditAction } from '../services/audit.service'
import { RunService } from '../services/run.service'
import { RunnerService } from '../services/runner.service'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { requireRunAccess } from './loops'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { resolveTargetRunner } from './run-terminal'

type RunPortsRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RunService | RunnerService | WorkspaceAccessService | AuditService>
}

const parseRunPortsRouteContext = createAuthenticatedRouteContextParser<RunPortsRouteContext>()

const auditActionFor = (action: RunPortAction): AuditAction => {
  switch (action) {
    case 'list':
      return 'run_ports_listed'
    case 'open':
      return 'run_port_opened'
    case 'close':
      return 'run_port_closed'
  }
}

export const RunPortsRoutes = new Elysia({ tags: ['Runs'] }).post(
  '/runs/:runId/ports',
  ({ params, body, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseRunPortsRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        if (actor.actorType !== 'human' || actor.converse !== undefined)
          return yield* new ForbiddenError('Only a person may access ports in a Run Environment.')

        if (body.action !== 'list' && body.port === undefined)
          return yield* new BadRequestError(`Action ${body.action} requires a TCP port.`)

        const runService = yield* RunService
        const found = yield* runService.get(params.runId)
        yield* requireRunAccess(actor, found)

        const attempts = yield* runService.listStepAttempts(found.id)
        const target = yield* resolveTargetRunner(found.id, attempts, body.runnerId)

        const runnerService = yield* RunnerService

        if (runnerService.authorizePorts === undefined)
          return yield* new InternalError({ message: 'Runner port authorization is not available' })

        const { runnerId } = yield* runnerService.authorizePorts(actor, target.runnerId, found.workspaceId)

        const audit = yield* AuditService
        yield* audit.record({
          actor: {
            actorType: actor.actorType,
            actorId: actor.actorId
          },
          workspaceId: found.workspaceId,
          action: auditActionFor(body.action),
          entityType: 'run',
          entityId: found.id,
          metadata: {
            runnerId,
            ...(target.stepAttemptId === undefined ? undefined : { stepAttemptId: target.stepAttemptId }),
            ...(body.port === undefined ? undefined : { port: body.port })
          }
        })

        // SAFETY: Elysia validates this body against the declared response schema; service and schema types differ only nominally.
        return {
          runId: found.id,
          runnerId,
          ...(target.stepAttemptId === undefined ? undefined : { stepAttemptId: target.stepAttemptId }),
          action: body.action,
          ...(body.port === undefined ? undefined : { port: body.port })
        } as never
      })
    )
  },
  {
    params: standard(Schema.Struct({ runId: Schema.String })),
    body: standard(RunPortsInput),
    response: { 200: standardResponse(RunPortsResult) },
    detail: {
      description:
        "Authorize and audit listing, opening, or closing a loopback-forwarded TCP port in a Run's Environment on its Runner's machine. Only the personal Runner's owner, or a Workspace owner or admin for a shared Runner, is allowed."
    }
  }
)
