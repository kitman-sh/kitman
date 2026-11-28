import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { teamSelectorPage } from './team-context.service'

describe('teamSelectorPage', () => {
  it.effect('keeps a 1,001-team directory bounded and does not require task aggregates', () =>
    Effect.gen(function* () {
      const teams = Array.from({ length: 1_001 }, (_, index) => ({
        id: `team-${String(index + 1).padStart(4, '0')}`,
        workspaceId: 'ws_1',
        name: `Team ${index + 1}`
      }))

      const reads: number[] = []

      const page = yield* teamSelectorPage(
        {
          readPage: limit => {
            reads.push(limit)

            return Effect.succeed(teams.slice(0, limit))
          },
          readIncluded: ids => Effect.succeed(teams.filter(team => ids.includes(team.id)))
        },
        { workspaceId: 'ws_1', limit: 50, includeIds: ['team-1001'] }
      )

      expect(reads).toEqual([51])
      expect(page.items).toHaveLength(50)
      expect(page.included).toEqual([{ id: 'team-1001', workspaceId: 'ws_1', name: 'Team 1001' }])
      expect(page.pageInfo).toEqual({ hasNextPage: true, endCursor: 'team-0050' })
    })
  )
})
