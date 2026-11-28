import { describe, expect, it } from '@effect/vitest'
import { TestFailure } from '@kitman/core/test-failure'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { TestClock } from 'effect/testing'
import {
  createCodeModeExecutionStore,
  type CodeModeExecutionInteraction,
  type CodeModeExecutionOwner,
  type CreateCodeModeExecutionStoreOptions
} from './code-mode-lifecycle'
import { McpPlatformLive, type McpPlatform } from './platform'

const owner: CodeModeExecutionOwner = {
  sessionId: 'mcp-session-1',
  actorDigest: 'actor-1',
  delegatedToolIdentity: 'opencode'
}

const otherOwner: CodeModeExecutionOwner = {
  sessionId: 'mcp-session-2',
  actorDigest: 'actor-2',
  delegatedToolIdentity: 'opencode'
}

function interaction() {
  return {
    kind: 'approval' as const,
    message: 'Approval required.',
    operationName: 'deprecateMemory',
    args: { taskId: 'task-1' },
    approvalPolicy: {
      mode: 'pause' as const,
      category: 'destructive' as const,
      reason: 'Deletes durable state.'
    }
  }
}

function pausedExecution(
  options: CreateCodeModeExecutionStoreOptions & {
    readonly continuation?: () => Effect.Effect<string, TestFailure>
    readonly onDecision?: (action: string) => Effect.Effect<string>
    readonly owner?: CodeModeExecutionOwner
    readonly interaction?: CodeModeExecutionInteraction
  } = {}
) {
  return Effect.gen(function* () {
    const store = createCodeModeExecutionStore<string>(options)

    const paused = yield* store.pause({
      owner: options.owner ?? owner,
      interaction: options.interaction ?? interaction(),
      continuation: options.continuation ?? (() => Effect.succeed('accepted')),
      onDecision: options.onDecision ?? (action => Effect.succeed(action))
    })

    return { store, paused }
  })
}

const live = <A, E>(effect: Effect.Effect<A, E, McpPlatform>) => Effect.provide(effect, McpPlatformLive)

describe('Code Mode execution lifecycle', () => {
  it.effect('replays an idempotent resume and dispatches the continuation once', () =>
    live(
      Effect.gen(function* () {
        let calls = 0

        const { store, paused } = yield* pausedExecution({
          continuation: () => Effect.sync(() => (calls += 1)).pipe(Effect.as('accepted'))
        })

        const first = yield* store.resume({ owner, executionId: paused.executionId, action: 'accept' })
        const duplicate = yield* store.resume({ owner, executionId: paused.executionId, action: 'accept' })

        expect(first).toMatchObject({ status: 'settled', result: 'accepted', replayed: false })
        expect(duplicate).toEqual({ ...first, replayed: true })
        expect(calls).toBe(1)
        expect(yield* store.inspect(paused.executionId)).toMatchObject({ status: 'settled' })
        yield* TestClock.adjust(10 * 60_000 + 1)
        expect(yield* store.resume({ owner, executionId: paused.executionId, action: 'accept' })).toMatchObject({
          status: 'execution_expired'
        })
      })
    )
  )

  it.effect('rejects a different resume digest without consuming the settled replay', () =>
    live(
      Effect.gen(function* () {
        const { store, paused } = yield* pausedExecution()

        expect(yield* store.resume({ owner, executionId: paused.executionId, action: 'accept' })).toMatchObject({
          status: 'settled'
        })
        expect(
          yield* store.resume({
            owner,
            executionId: paused.executionId,
            action: 'cancel',
            content: { reason: 'changed' }
          })
        ).toMatchObject({ status: 'idempotency_conflict' })
        expect(yield* store.resume({ owner, executionId: paused.executionId, action: 'accept' })).toMatchObject({
          status: 'settled',
          replayed: true
        })
      })
    )
  )

  it.effect('does not reveal or resume another owner execution', () =>
    live(
      Effect.gen(function* () {
        const { store, paused } = yield* pausedExecution()

        expect(yield* store.resume({ owner: otherOwner, executionId: paused.executionId, action: 'accept' })).toEqual({
          status: 'execution_forbidden',
          executionId: paused.executionId
        })
      })
    )
  )

  it.effect('lists approvals for the owning actor and resumes through an authorized human decision', () =>
    live(
      Effect.gen(function* () {
        const { store, paused } = yield* pausedExecution({ onDecision: action => Effect.succeed(`decision:${action}`) })

        expect(yield* store.listForActor(owner.actorDigest)).toEqual([
          expect.objectContaining({ executionId: paused.executionId, status: 'paused' })
        ])
        expect(yield* store.listForActor(otherOwner.actorDigest)).toEqual([])
        expect(
          yield* store.resumeForActor({
            actorDigest: owner.actorDigest,
            executionId: paused.executionId,
            action: 'accept'
          })
        ).toMatchObject({ status: 'settled', result: 'accepted' })
        expect(yield* store.listForActor(owner.actorDigest)).toEqual([])
      })
    )
  )

  it.effect('uses the canonical delegating human identity for approval discovery and decisions', () =>
    live(
      Effect.gen(function* () {
        const { store, paused } = yield* pausedExecution({
          owner: {
            sessionId: 'delegated-session',
            actorDigest: 'delegated-agent:agent-1',
            approvalActorDigest: 'human:user-1',
            delegatedToolIdentity: 'opencode'
          }
        })

        expect(yield* store.listForActor('delegated-agent:agent-1')).toEqual([])
        expect(yield* store.listForActor('human:user-1')).toEqual([
          expect.objectContaining({ executionId: paused.executionId, status: 'paused' })
        ])
        expect(
          yield* store.resumeForActor({
            actorDigest: 'human:user-1',
            executionId: paused.executionId,
            action: 'accept'
          })
        ).toMatchObject({ status: 'settled', result: 'accepted' })
      })
    )
  )

  it.effect('expires a pause by server clock and never invokes its continuation', () =>
    live(
      Effect.gen(function* () {
        let calls = 0

        const { store, paused } = yield* pausedExecution({
          pauseTtlMs: 100,
          continuation: () => Effect.sync(() => (calls += 1)).pipe(Effect.as('accepted'))
        })

        yield* TestClock.adjust(101)
        expect(yield* store.resume({ owner, executionId: paused.executionId, action: 'accept' })).toMatchObject({
          status: 'execution_expired',
          executionId: paused.executionId
        })
        expect(calls).toBe(0)
      })
    )
  )

  it.effect('supports explicit cancellation and declines without invoking the continuation', () =>
    live(
      Effect.gen(function* () {
        let calls = 0

        const { store, paused } = yield* pausedExecution({
          continuation: () => Effect.sync(() => (calls += 1)).pipe(Effect.as('accepted')),
          onDecision: action => Effect.succeed(`decision:${action}`)
        })

        expect(yield* store.resume({ owner, executionId: paused.executionId, action: 'cancel' })).toMatchObject({
          status: 'settled',
          result: 'decision:cancel'
        })
        expect(calls).toBe(0)
      })
    )
  )

  it.effect('reports an unknown execution as reconciliation-required', () =>
    live(
      Effect.gen(function* () {
        const { store, paused } = yield* pausedExecution({
          interaction: { ...interaction(), args: { token: 'secret', nested: { password: 'hidden' } } }
        })

        expect(yield* store.inspect(paused.executionId)).toMatchObject({
          interaction: { args: { token: '<redacted>', nested: '{password}' } }
        })
        expect(store.markUnknown({ owner, executionId: paused.executionId, reason: 'host_restart' })).toBe(true)
        expect(yield* store.resume({ owner, executionId: paused.executionId, action: 'accept' })).toMatchObject({
          status: 'execution_unknown',
          recovery: 'reconcile'
        })
      })
    )
  )

  it.effect('coalesces concurrent identical resumes', () =>
    live(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<string>()
        let calls = 0

        const { store, paused } = yield* pausedExecution({
          continuation: () => Effect.sync(() => (calls += 1)).pipe(Effect.andThen(Deferred.await(gate)))
        })

        const first = yield* Effect.forkChild(
          store.resume({ owner, executionId: paused.executionId, action: 'accept' })
        )

        const duplicate = yield* Effect.forkChild(
          store.resume({ owner, executionId: paused.executionId, action: 'accept' })
        )

        yield* Effect.yieldNow
        yield* Deferred.succeed(gate, 'accepted')

        expect(yield* Fiber.joinAll([first, duplicate])).toEqual([
          { status: 'settled', executionId: paused.executionId, result: 'accepted', replayed: false },
          { status: 'settled', executionId: paused.executionId, result: 'accepted', replayed: false }
        ])
        expect(calls).toBe(1)
      })
    )
  )

  it.effect('coalesces concurrent identical decisions without invoking the decision twice', () =>
    live(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        let calls = 0

        const { store, paused } = yield* pausedExecution({
          onDecision: action =>
            Effect.sync(() => (calls += 1)).pipe(Effect.andThen(Deferred.await(gate)), Effect.as(`decision:${action}`))
        })

        const first = yield* Effect.forkChild(
          store.resume({ owner, executionId: paused.executionId, action: 'cancel' })
        )

        const duplicate = yield* Effect.forkChild(
          store.resume({ owner, executionId: paused.executionId, action: 'cancel' })
        )

        yield* Effect.yieldNow
        yield* Deferred.succeed(gate, undefined)

        expect(yield* Fiber.joinAll([first, duplicate])).toEqual([
          { status: 'settled', executionId: paused.executionId, result: 'decision:cancel', replayed: false },
          { status: 'settled', executionId: paused.executionId, result: 'decision:cancel', replayed: false }
        ])
        expect(calls).toBe(1)
      })
    )
  )

  it.effect('does not reject a duplicate resume when the continuation fails', () =>
    live(
      Effect.gen(function* () {
        const { store, paused } = yield* pausedExecution({
          continuation: () => Effect.fail(new TestFailure({ message: 'dispatch failed' }))
        })

        const first = yield* Effect.forkChild(
          store.resume({ owner, executionId: paused.executionId, action: 'accept' })
        )

        const duplicate = yield* Effect.forkChild(
          store.resume({ owner, executionId: paused.executionId, action: 'accept' })
        )

        const unknown = {
          status: 'execution_unknown',
          executionId: paused.executionId,
          recovery: 'reconcile',
          reason: 'continuation_failed'
        }

        expect(yield* Fiber.joinAll([first, duplicate])).toEqual([unknown, unknown])
      })
    )
  )

  it.effect('enforces the configured entry bound when paused executions accumulate', () =>
    Effect.gen(function* () {
      let nextId = 0
      const store = createCodeModeExecutionStore<string>({ maxEntries: 1, idFactory: () => `execution-${++nextId}` })

      const pause = (result: string) =>
        store.pause({
          owner,
          interaction: interaction(),
          continuation: () => Effect.succeed(result),
          onDecision: action => Effect.succeed(action)
        })

      const first = yield* pause('first')
      const second = yield* pause('second')

      expect(yield* store.inspect(first.executionId)).toBeUndefined()
      expect(yield* store.inspect(second.executionId)).toMatchObject({ status: 'paused' })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('does not settle an execution after it becomes unknown while resuming', () =>
    live(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<string>()
        const { store, paused } = yield* pausedExecution({ continuation: () => Deferred.await(gate) })

        const resumed = yield* Effect.forkChild(
          store.resume({ owner, executionId: paused.executionId, action: 'accept' })
        )

        yield* Effect.yieldNow
        expect(store.markUnknown({ owner, executionId: paused.executionId, reason: 'disconnect' })).toBe(true)
        yield* Deferred.succeed(gate, 'late result')

        expect(yield* Fiber.join(resumed)).toMatchObject({ status: 'execution_unknown', recovery: 'reconcile' })
        expect(yield* store.inspect(paused.executionId)).toMatchObject({ status: 'unknown', reason: 'disconnect' })
      })
    )
  )
})
