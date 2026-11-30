import { InternalError } from '../http-error'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import { describe, expect, it } from '@effect/vitest'
import { makeGlobalSearchService, type GlobalSearchSourceReaders } from './global-search.service'

function item(input: {
  readonly id: string
  readonly kind: 'task' | 'loop' | 'runner'
  readonly title: string
  readonly rank: number
}) {
  const sourceOrder = { task: 0, loop: 1, runner: 2 } as const

  return {
    ...input,
    normalizedTitle: input.title.toLocaleLowerCase(),
    kindOrder: sourceOrder[input.kind],
    subtitle: `${input.kind} result`,
    to: Match.value(input.kind).pipe(
      Match.when('task', () => `/work/tasks/${encodeURIComponent(input.id)}`),
      Match.when('loop', () => `/loops/${encodeURIComponent(input.id)}`),
      Match.orElse(() => '/runners')
    )
  }
}

function readers(overrides: Partial<GlobalSearchSourceReaders> = {}) {
  const empty = () => Effect.succeed([])

  return { tasks: empty, loops: empty, runners: empty, ...overrides }
}

describe('GlobalSearchService', () => {
  it.effect('does not read any source for an empty query', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const record = (source: string) => () => Effect.sync(() => (calls.push(source), []))

      const service = makeGlobalSearchService(
        readers({
          tasks: record('tasks'),
          loops: record('loops'),
          runners: record('runners')
        })
      )

      const result = yield* service.search({
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        query: '   ',
        includeRunners: true
      })

      expect(calls).toEqual([])
      expect(result).toEqual({
        scope: { workspaceId: 'workspace-1', teamId: 'team-1' },
        query: '',
        items: [],
        pageInfo: { limit: 24, hasNextPage: false },
        completeness: 'complete'
      })
    })
  )

  it.effect('runs strict top-N reads, ranks the merged page, and omits admin-only runners for members', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly source: string; readonly limit: number }> = []

      const source = (name: string, items: readonly ReturnType<typeof item>[]) => (input: { readonly limit: number }) =>
        Effect.sync(() => {
          calls.push({ source: name, limit: input.limit })

          return items
        })

      const service = makeGlobalSearchService(
        readers({
          tasks: source('tasks', [
            item({ id: 'task-1', kind: 'task', title: 'Release task', rank: 1 }),
            item({ id: 'task-2', kind: 'task', title: 'Release train', rank: 1 })
          ]),
          loops: source('loops', [item({ id: 'loop-1', kind: 'loop', title: 'Release', rank: 0 })]),
          runners: source('runners', [item({ id: 'runner-1', kind: 'runner', title: 'Release runner', rank: 1 })])
        })
      )

      const result = yield* service.search({
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        query: 'release',
        limit: 2,
        includeRunners: false
      })

      expect(calls).toEqual([
        { source: 'tasks', limit: 3 },
        { source: 'loops', limit: 3 }
      ])
      expect(result.items.map(candidate => `${candidate.kind}:${candidate.id}`)).toEqual(['loop:loop-1', 'task:task-1'])
      expect(result.pageInfo).toMatchObject({ limit: 2, hasNextPage: true })
      expect(result.completeness).toBe('partial')
    })
  )

  it.effect('binds continuation to query, scope, visibility, and the last ranked tuple', () =>
    Effect.gen(function* () {
      const observedAfter: unknown[] = []

      const source = (items: readonly ReturnType<typeof item>[]) => (input: { readonly after?: unknown }) =>
        Effect.sync(() => {
          observedAfter.push(input.after)

          return input.after === undefined ? items : items.slice(1)
        })

      const service = makeGlobalSearchService(
        readers({
          tasks: source([
            item({ id: 'task-1', kind: 'task', title: 'Release alpha', rank: 1 }),
            item({ id: 'task-2', kind: 'task', title: 'Release beta', rank: 1 })
          ])
        })
      )

      const first = yield* service.search({
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        query: 'release',
        limit: 1,
        includeRunners: false
      })

      if (!first.pageInfo.hasNextPage) throw new InternalError({ message: 'expected continuation' })

      const second = yield* service.search({
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        query: 'release',
        limit: 1,
        cursor: first.pageInfo.nextCursor,
        includeRunners: false
      })

      expect(observedAfter.some(value => value !== undefined)).toBe(true)
      expect(second.items.map(candidate => candidate.id)).toEqual(['task-2'])
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.search({
                workspaceId: 'workspace-1',
                teamId: 'team-2',
                query: 'release',
                limit: 1,
                cursor: first.pageInfo.nextCursor,
                includeRunners: false
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('continuation cursor is invalid') })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.search({
                workspaceId: 'workspace-1',
                teamId: 'team-1',
                query: 'different',
                limit: 1,
                cursor: first.pageInfo.nextCursor,
                includeRunners: false
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('continuation cursor is invalid') })
    })
  )

  it.effect("gives a Task result its key and its state's name, category and colour", () =>
    Effect.gen(function* () {
      const task = {
        key: 'PLA-142',
        state: { name: 'Done', category: 'completed' as const, color: '#16a34a' }
      }

      const service = makeGlobalSearchService(
        readers({
          tasks: () =>
            Effect.succeed([{ ...item({ id: 'task-1', kind: 'task', title: 'Retry webhooks', rank: 1 }), task }])
        })
      )

      const result = yield* service.search({
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        query: 'retry',
        includeRunners: false
      })

      expect(result.items).toEqual([
        {
          id: 'task-1',
          kind: 'task',
          title: 'Retry webhooks',
          subtitle: 'task result',
          to: '/work/tasks/task-1',
          task: { key: 'PLA-142', state: { name: 'Done', category: 'completed', color: '#16a34a' } }
        }
      ])
    })
  )
})
