import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import type { SteerNote } from '@kitman/agent-runtime/agent-step-attempt'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Queue from 'effect/Queue'
import { agentStepsOn, agentWork, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const completed = Exit.succeed(expect.objectContaining({ status: 'completed' }))

realEngineTests(it => {
  it.effect(
    'gives a working agent a note in its session, and reports it delivered',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const notes = yield* Queue.unbounded<SteerNote>()
        const delivered = yield* Deferred.make<void>()
        const note = { messageId: 'message-1', text: 'Keep the public API unchanged' }

        const atCall = [Effect.asVoid(Queue.offer(notes, note)), Deferred.await(delivered)]

        const { outcome, entries, toolOutputs } = yield* run(agentWork(origin), {
          calls: [
            runsInShell('sleep 5'),
            // Claude Code takes a note given while it works at the end of its next call.
            runsInShell('true'),
            // The command does not itself say what it looks for.
            runsInShell('sleep 2; cat ~/.claude/projects/*/*.jsonl | grep -c "Keep the public [A]PI unchanged"'),
            submitsOutput
          ],
          before: call => atCall[call] ?? Effect.void,
          steering: {
            next: Queue.take(notes),
            undelivered: Effect.succeed([]),
            // herdr-core refuses it while the terminal's output has not settled, and a person sends it again then.
            report: (given, isDelivered) =>
              isDelivered
                ? Effect.asVoid(Deferred.succeed(delivered, undefined))
                : Effect.andThen(Effect.sleep('500 millis'), Queue.offer(notes, given))
          }
        })

        expect(outcome).toEqual(completed)
        expect(toolOutputs[2]).toMatch(/[1-9]/u)
        expect(entries).toContainEqual({ kind: 'steer', ...note })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'leaves no Environment of a Step that is canceled while its agent works',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, runnerId } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const isWorking = yield* Deferred.make<void>()

        const { outputs } = yield* run(agentWork(origin), {
          calls: [runsInShell('echo work >work.txt'), runsInShell('sleep 600')],
          before: call => (call === 1 ? Effect.asVoid(Deferred.succeed(isWorking, undefined)) : Effect.void),
          until: Deferred.await(isWorking)
        })

        expect(outputs).toEqual([])
        expect(yield* engine.list({ runnerId })).toEqual([])
        expect(yield* origin.branches).not.toContain('worked')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'fails a Step past its time budget, and leaves no Environment of it',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, runnerId } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const { outcome } = yield* run(agentWork(origin), {
          calls: [runsInShell('sleep 600')],
          executionTimeoutMs: 5_000
        })

        expect(outcome).toEqual(
          Exit.succeed(
            expect.objectContaining({
              status: 'failed',
              failureSummary: 'The agent did not submit its Output before the Step timed out.'
            })
          )
        )
        expect(yield* engine.list({ runnerId })).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
