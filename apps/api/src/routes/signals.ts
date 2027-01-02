import { KitmanDb, querySignals } from '@kitman/application'
import {
  SignalGroupDimensions,
  SignalNames,
  SignalQueryResult,
  Timestamp,
  type SignalGroupDimension,
  type SignalName
} from '@kitman/core'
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

type SignalRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService>
}

const parseSignalRouteContext = createAuthenticatedRouteContextParser<SignalRouteContext>()

const knownSignalNames = new Set<string>(SignalNames)

const knownGroupDimensions = new Set<string>(SignalGroupDimensions)

const parseSignalsParam = (raw: string): Effect.Effect<readonly SignalName[], BadRequestError> => {
  const parts = raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)

  if (parts.length === 0)
    return Effect.fail(new BadRequestError(`At least one signal name is required. Use ${SignalNames.join(', ')}.`))

  for (const part of parts)
    if (!knownSignalNames.has(part))
      return Effect.fail(new BadRequestError(`Unknown signal "${part}". Use ${SignalNames.join(', ')}.`))

  // SAFETY: every element was checked against `knownSignalNames` above.
  return Effect.succeed(parts as SignalName[])
}

const parseByParam = (
  raw: string | undefined
): Effect.Effect<readonly SignalGroupDimension[] | undefined, BadRequestError> => {
  if (raw === undefined) return Effect.undefined
  const trimmed = raw.trim()

  if (trimmed.length === 0) return Effect.succeed([])
  const parts = trimmed.split(',').map(part => part.trim())

  for (const part of parts)
    if (!knownGroupDimensions.has(part))
      return Effect.fail(
        new BadRequestError(`Unknown grouping dimension "${part}". Use ${SignalGroupDimensions.join(', ')}.`)
      )

  // SAFETY: every element was checked against `knownGroupDimensions` above.
  return Effect.succeed(parts as SignalGroupDimension[])
}

const SignalsQueryParams = Schema.Struct({
  signal: Schema.String.check(Schema.isMinLength(1)),
  teamId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  agent: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  exact: Schema.optionalKey(Schema.Literals(['true', 'false'])),
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  since: Timestamp,
  until: Schema.optionalKey(Timestamp),
  by: Schema.optionalKey(Schema.String)
})

export const SignalRoutes = new Elysia({ tags: ['Signals'] }).get(
  '/workspaces/:workspaceId/signals',
  ({ params, query, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseSignalRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
        const reader = teamReaderOf(actor)
        const exact = query.exact === undefined ? undefined : query.exact === 'true'
        const signals = yield* parseSignalsParam(query.signal)
        const by = yield* parseByParam(query.by)

        const team =
          query.teamId === undefined
            ? undefined
            : yield* (yield* TeamService)
                .get(query.teamId, params.workspaceId)
                .pipe(Effect.provideService(TeamReader, reader))

        const db = yield* KitmanDb

        return yield* querySignals(db, {
          workspaceId: params.workspaceId,
          ...(team === undefined ? undefined : { teamId: team.id }),
          ...(query.agent === undefined ? undefined : { agent: query.agent }),
          ...(exact === undefined ? undefined : { exact }),
          ...(query.loop === undefined ? undefined : { loop: query.loop }),
          since: query.since,
          ...(query.until === undefined ? undefined : { until: query.until }),
          signals,
          ...(by === undefined ? undefined : { by }),
          reader
        })
      })
    )
  },
  {
    params: standard(Schema.Struct({ workspaceId: Schema.String.check(Schema.isMinLength(1)) })),
    transform: rawQuery,
    query: standard(SignalsQueryParams),
    response: { 200: standardResponse(SignalQueryResult) },
    detail: {
      description:
        'Queries active (unsuperseded) platform Signals grouped by the requested attribution dimensions with count, sum, mean, median, p90, and unknown counts.'
    }
  }
)
