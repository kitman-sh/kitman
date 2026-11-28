import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import type { ActorContext } from '../auth/actor-context'
import { rememberTaskRow, sharedMembership, sharedTaskRow, withRequestAccessMemo } from './request-access-memo'

const ada: ActorContext = { actorType: 'human', actorId: 'ada', userId: 'ada' }

const bob: ActorContext = { actorType: 'human', actorId: 'bob', userId: 'bob' }

const counted = () => {
  let checks = 0

  return {
    lookup: Effect.sync(() => {
      checks += 1

      return { workspaceRole: 'member' }
    }),
    checks: () => checks
  }
}

describe('request access memo', () => {
  it.effect("shares an actor's concurrent membership checks within the request that opts in", () =>
    Effect.gen(function* () {
      const membership = counted()

      yield* Effect.forEach([1, 2, 3], () => sharedMembership(ada, 'workspace-1', membership.lookup), {
        concurrency: 'unbounded'
      }).pipe(withRequestAccessMemo(ada))

      expect(membership.checks()).toBe(1)
    })
  )

  it.effect('checks again outside the request, for another actor and for another Workspace', () =>
    Effect.gen(function* () {
      const membership = counted()

      yield* Effect.all([
        sharedMembership(ada, 'workspace-1', membership.lookup),
        sharedMembership(bob, 'workspace-1', membership.lookup),
        sharedMembership(ada, 'workspace-2', membership.lookup)
      ]).pipe(withRequestAccessMemo(ada))
      yield* sharedMembership(ada, 'workspace-1', membership.lookup)
      yield* sharedMembership(ada, 'workspace-1', membership.lookup)

      expect(membership.checks()).toBe(5)
    })
  )

  it.effect('answers a later Task read with the row the request already read, and only inside it', () =>
    Effect.gen(function* () {
      // SAFETY: test double; the memo only keys the row by its id.
      const row = { id: 'task-1' } as never
      let reads = 0

      const lookup = Effect.sync(() => {
        reads += 1

        return row
      })

      expect(
        yield* Effect.andThen(rememberTaskRow(row), sharedTaskRow('task-1', lookup)).pipe(withRequestAccessMemo(ada))
      ).toBe(row)
      expect(reads).toBe(0)

      yield* rememberTaskRow(row)
      yield* sharedTaskRow('task-1', lookup)

      expect(reads).toBe(1)
    })
  )
})
