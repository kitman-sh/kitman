import { TranscriptStore } from '@kitman/application'
import { RunTerminalOpenInput, RunTerminalOpenResult, type StepAttempt } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ConflictError, ForbiddenError, InternalError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { AuditService } from '../services/audit.service'
import { RunService } from '../services/run.service'
import { RunnerService } from '../services/runner.service'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { requireRunAccess } from './loops'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type RunTerminalRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RunService | RunnerService | WorkspaceAccessService | AuditService | TranscriptStore>
}

const parseRunTerminalRouteContext = createAuthenticatedRouteContextParser<RunTerminalRouteContext>()

const attemptRunnerId = (attempt: StepAttempt) => attempt.execution.runner?.id ?? attempt.lease?.ownerId

export const resolveTargetRunner = (
  runId: string,
  attempts: readonly StepAttempt[],
  requestedRunnerId: string | undefined
) => {
  const withRunner = attempts.flatMap(attempt => {
    const runnerId = attemptRunnerId(attempt)

    return runnerId === undefined ? [] : [{ attempt, runnerId }]
  })

  if (requestedRunnerId !== undefined) {
    const match = withRunner.find(item => item.runnerId === requestedRunnerId)

    if (match !== undefined) return Effect.succeed({ runnerId: match.runnerId, stepAttemptId: match.attempt.id })

    if (withRunner.length === 0)
      return Effect.succeed<{ readonly runnerId: string; readonly stepAttemptId: string | undefined }>({
        runnerId: requestedRunnerId,
        stepAttemptId: undefined
      })

    return Effect.fail(new ConflictError(`Run ${runId} did not run on Runner ${requestedRunnerId}.`))
  }

  const [latest] = withRunner

  if (latest === undefined) return Effect.fail(new ConflictError(`Run ${runId} has no StepAttempt on a Runner.`))

  return Effect.succeed({ runnerId: latest.runnerId, stepAttemptId: latest.attempt.id })
}

export const RunTerminalRoutes = new Elysia({ tags: ['Runs'] }).post(
  '/runs/:runId/terminal',
  ({ params, body, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseRunTerminalRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        if (actor.actorType !== 'human' || actor.converse !== undefined)
          return yield* new ForbiddenError('Only a person may open a terminal in a Run Environment.')

        const runService = yield* RunService
        const found = yield* runService.get(params.runId)
        yield* requireRunAccess(actor, found)

        const attempts = yield* runService.listStepAttempts(found.id)
        const target = yield* resolveTargetRunner(found.id, attempts, body.runnerId)

        const runnerService = yield* RunnerService

        if (runnerService.authorizeTerminal === undefined)
          return yield* new InternalError({ message: 'Runner terminal authorization is not available' })

        const { runnerId, userId } = yield* runnerService.authorizeTerminal(actor, target.runnerId, found.workspaceId)

        if (target.stepAttemptId !== undefined) {
          const transcripts = yield* TranscriptStore
          yield* transcripts.appendNext({
            stepAttemptId: target.stepAttemptId,
            event: { kind: 'terminal_opened', mode: body.mode, runnerId },
            authorUserId: userId
          })
        }

        const audit = yield* AuditService
        yield* audit.record({
          actor: {
            actorType: actor.actorType,
            actorId: actor.actorId
          },
          workspaceId: found.workspaceId,
          action: 'run_terminal_opened',
          entityType: 'run',
          entityId: found.id,
          metadata: {
            mode: body.mode,
            runnerId,
            ...(target.stepAttemptId === undefined ? undefined : { stepAttemptId: target.stepAttemptId })
          }
        })

        // SAFETY: Elysia validates this body against the declared response schema; service and schema types differ only nominally.
        return {
          runId: found.id,
          runnerId,
          ...(target.stepAttemptId === undefined ? undefined : { stepAttemptId: target.stepAttemptId }),
          mode: body.mode
        } as never
      })
    )
  },
  {
    params: standard(Schema.Struct({ runId: Schema.String })),
    body: standard(RunTerminalOpenInput),
    response: { 200: standardResponse(RunTerminalOpenResult) },
    detail: {
      description:
        "Authorize, audit, and record in the Transcript opening a shell or attaching to the agent's terminal in a Run's Environment on its Runner's machine. Only the personal Runner's owner, or a Workspace owner or admin for a shared Runner, is allowed."
    }
  }
)
