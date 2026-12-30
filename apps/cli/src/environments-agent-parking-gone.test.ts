import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { agentStepsOn, agentWork, asksPerson, edits, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const deferred = Exit.succeed(expect.objectContaining({ status: 'deferred' }))

const completed = Exit.succeed(expect.objectContaining({ status: 'completed' }))

const answer = 'You asked “Which one?”. The answer: “The blue one.”'

/** Prints how many sessions there are, and how often they say the answer, which the command itself does not. */
const readsSessions =
  'sleep 2; ls ~/.claude/projects/*/*.jsonl | wc -l; cat ~/.claude/projects/*/*.jsonl | grep -c "blue [o]ne"'

realEngineTests(it => {
  it.effect(
    'starts a Step over with the answer once the Environment it was parked in is gone',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, environments, runnerId } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const work = agentWork(origin)
        const { outcome } = yield* run(work, { calls: [...edits('feature.txt', 'new', 'edited'), asksPerson] })
        expect(outcome).toEqual(deferred)

        yield* environments.sweep(() =>
          Effect.succeed([{ workUnitId: work.id, state: 'unclaimed', unclaimedMillis: 24 * 60 * 60_000 }])
        )

        expect(yield* engine.list({ runnerId })).toEqual([])

        const answered = yield* run(
          { ...work, resumeNotes: [answer] },
          { calls: [runsInShell(`cat feature.txt; ${readsSessions}`), submitsOutput] }
        )

        expect(answered.outcome).toEqual(completed)
        expect(answered.toolOutputs[0]).toMatch(/new\\n1\\n[1-9]/u)
        expect(answered.entries).toContainEqual({ kind: 'lifecycle', state: 'started' })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
