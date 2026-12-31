import { KitmanDb, reportAgents } from '@kitman/application'
import { AgentReport, AgentReportDimensions, Timestamp, type AgentReportDimension } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import { TeamReader } from '@kitman/db/team-reader'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type AgentReportRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService>
}

const parseAgentReportRouteContext = createAuthenticatedRouteContextParser<AgentReportRouteContext>()

const knownDimensions = new Set<string>(AgentReportDimensions)

const parseByParam = (
  raw: string | undefined
): Effect.Effect<readonly AgentReportDimension[] | undefined, BadRequestError> => {
  if (raw === undefined) return Effect.undefined
  const trimmed = raw.trim()

  if (trimmed.length === 0) return Effect.succeed([])
  const parts = trimmed.split(',').map(part => part.trim())

  for (const part of parts)
    if (!knownDimensions.has(part))
      return Effect.fail(
        new BadRequestError(`Unknown grouping dimension "${part}". Use ${AgentReportDimensions.join(', ')}.`)
      )

  // SAFETY: every element was checked against `knownDimensions` above.
  return Effect.succeed(parts as AgentReportDimension[])
}

const parseExactParam = (raw: string | undefined): Effect.Effect<boolean | undefined, BadRequestError> => {
  if (raw === undefined) return Effect.undefined

  if (raw === 'true' || raw === '1') return Effect.succeed(true)

  if (raw === 'false' || raw === '0') return Effect.succeed(false)

  return Effect.fail(new BadRequestError('exact must be true or false'))
}

const AgentReportQuery = Schema.Struct({
  teamId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  agent: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  exact: Schema.optionalKey(Schema.String),
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  since: Timestamp,
  until: Schema.optionalKey(Timestamp),
  by: Schema.optionalKey(Schema.String)
})

export const AgentReportRoutes = new Elysia({ tags: ['Agents'] }).get(
  '/workspaces/:workspaceId/agents/report',
  ({ params, query, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseAgentReportRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
        const reader = teamReaderOf(actor)
        const exact = yield* parseExactParam(query.exact)
        const by = yield* parseByParam(query.by)

        const team =
          query.teamId === undefined
            ? undefined
            : yield* (yield* TeamService)
                .get(query.teamId, params.workspaceId)
                .pipe(Effect.provideService(TeamReader, reader))

        const db = yield* KitmanDb

        return yield* reportAgents(db, {
          workspaceId: params.workspaceId,
          ...(team === undefined ? undefined : { teamId: team.id }),
          ...(query.agent === undefined ? undefined : { agent: query.agent }),
          ...(exact === undefined ? undefined : { exact }),
          ...(query.loop === undefined ? undefined : { loop: query.loop }),
          since: query.since,
          ...(query.until === undefined ? undefined : { until: query.until }),
          ...(by === undefined ? undefined : { by }),
          reader
        })
      })
    )
  },
  {
    params: standard(Schema.Struct({ workspaceId: Schema.String.check(Schema.isMinLength(1)) })),
    transform: rawQuery,
    query: standard(AgentReportQuery),
    response: { 200: standardResponse(AgentReport) },
    detail: {
      description:
        'Reports per Agent how each Harness, model, and effort performed in the requested period, with Step fallback measures and Review finding fates.'
    }
  }
)
