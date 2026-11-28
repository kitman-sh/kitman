import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { type TeamSelectorItem, type TeamReference, type TeamSelectorPage } from '@kitman/core'
import { taskTeams, teams } from '@kitman/db'
import { and, asc, eq, or } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { InternalError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'

interface TeamServiceValue {
  readonly listDirectory: (workspaceId: string) => Effect.Effect<readonly TeamReference[], Error>
  /** The Team by id, or by key within `workspaceId`. */
  readonly get: (teamIdOrKey: string, workspaceId?: string) => Effect.Effect<TeamReference, Error>
}

export class TeamService extends Context.Service<TeamService, TeamServiceValue>()('TeamService') {}

type TeamSelectorRow = TeamSelectorItem

export function teamSelectorPage(
  deps: {
    readonly readPage: (limit: number, cursor?: string) => Effect.Effect<readonly TeamSelectorRow[], Error>
    readonly readIncluded: (ids: readonly string[]) => Effect.Effect<readonly TeamSelectorRow[], Error>
    readonly encodeCursor?: (lastId: string) => string
  },
  input: {
    readonly workspaceId: string
    readonly limit: number
    readonly cursor?: string
    readonly includeIds: readonly string[]
  }
): Effect.Effect<TeamSelectorPage, Error> {
  return Effect.gen(function* () {
    const rows = yield* deps.readPage(input.limit + 1, input.cursor)
    const pageRows = rows.slice(0, input.limit)
    const pageIds = new Set(pageRows.map(row => row.id))
    const includedRows = input.includeIds.length === 0 ? [] : yield* deps.readIncluded(input.includeIds)

    const items = pageRows.map(({ id, workspaceId, name }) => ({
      id,
      workspaceId,
      name
    }))

    const included = includedRows
      .filter(row => !pageIds.has(row.id))
      .map(({ id, workspaceId, name }) => ({ id, workspaceId, name }))

    const lastRow = pageRows.at(-1)

    if (rows.length > input.limit && lastRow === undefined)
      return yield* new InternalError({ message: 'Team page is missing its cursor row' })

    return {
      items,
      included,
      pageInfo:
        rows.length > input.limit && lastRow !== undefined
          ? {
              hasNextPage: true,
              endCursor: deps.encodeCursor?.(lastRow.id) ?? lastRow.id
            }
          : { hasNextPage: false }
    }
  })
}

export const TeamServiceLive = Layer.effect(
  TeamService,
  Effect.gen(function* () {
    const db = yield* Db

    const teamColumns = {
      id: teams.id,
      workspaceId: teams.organizationId,
      name: teams.name,
      key: taskTeams.key
    }

    const findTeam = (teamIdOrKey: string, workspaceId?: string) =>
      Effect.gen(function* () {
        const reader = yield* TeamReader

        const [team] = yield* db
          .select(teamColumns)
          .from(teams)
          .innerJoin(taskTeams, eq(taskTeams.teamId, teams.id))
          .where(
            and(
              readableTeam(teams.id, reader),
              workspaceId === undefined
                ? eq(teams.id, teamIdOrKey)
                : and(
                    eq(teams.organizationId, workspaceId),
                    or(eq(teams.id, teamIdOrKey), eq(taskTeams.key, teamIdOrKey.toUpperCase()))
                  )
            )
          )
          .limit(1)

        if (team === undefined) return yield* new NotFoundError('Team not found')

        return team
      })

    return {
      listDirectory: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select(teamColumns)
            .from(teams)
            .innerJoin(taskTeams, eq(taskTeams.teamId, teams.id))
            .where(and(eq(teams.organizationId, workspaceId), readableTeam(teams.id, reader)))
            .orderBy(asc(teams.name))
        ),
      get: findTeam
    }
  })
)
