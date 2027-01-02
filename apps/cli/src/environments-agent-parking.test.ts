import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { agentStepsOn, agentWork, asksPerson, edits, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const deferred = Exit.succeed(expect.objectContaining({ status: 'deferred' }))

/** Among the files the Step MCP saves for the agent. */
const logFile = '/var/tmp/kitman-checks/step/tmp/log.txt'

const answer = 'You asked “Which one?”. The answer: “The blue one.”'

/** Prints how many sessions there are, and how often they say the answer, which the command itself does not. */
const readsSessions =
  'sleep 2; ls ~/.claude/projects/*/*.jsonl | wc -l; cat ~/.claude/projects/*/*.jsonl | grep -c "blue [o]ne"'

realEngineTests(it => {
  it.effect(
    'pauses the Environment of a Step that asks a person, and carries on in its session with the answer',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, environments, runnerId } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const work = agentWork(origin)
        const unfetched = agentWork({ ...origin, url: 'http://127.0.0.1:9/demo.git' }, { id: work.id })

        const { outcome } = yield* run(work, {
          calls: [runsInShell(`echo logged >${logFile}`), ...edits('feature.txt', 'new', 'edited'), asksPerson]
        })

        // The Runner gives the slot of a Step back as its attempt ends.
        expect(outcome).toEqual(deferred)
        const [paused, ...others] = yield* engine.list({ runnerId })
        expect(paused).toMatchObject({ state: 'paused', work: { workUnitId: work.id } })
        expect(others).toEqual([])

        yield* environments.sweep(() =>
          Effect.succeed([{ workUnitId: work.id, state: 'unclaimed', unclaimedMillis: 60 * 60_000 }])
        )

        // An attempt that ends before its agent starts leaves the work where it is.
        const unstarted = yield* run(unfetched, { calls: [] })
        expect(Exit.isFailure(unstarted.outcome)).toBe(true)
        expect(yield* engine.list({ runnerId })).toMatchObject([{ id: paused?.id, state: 'paused' }])

        // A VM's clock stands still while it is paused.
        yield* Effect.sleep('5 seconds')
        const resumedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000)

        const answered = yield* run(
          { ...work, resumeNotes: [answer] },
          {
            calls: [
              runsInShell(`echo later >later.txt; date +%s; cat ${logFile} feature.txt; ${readsSessions}`),
              submitsOutput
            ],
            before: (_call, environment) => Effect.sync(() => expect(environment).toBe(paused?.id))
          }
        )

        expect(answered.outcome).toEqual(
          Exit.succeed(expect.objectContaining({ status: 'completed', tokens: answered.reportedTokens }))
        )
        const { ranAt } = /(?<ranAt>\d{10})/u.exec(answered.toolOutputs[0] ?? '')?.groups ?? {}
        expect(Number(ranAt)).toBeGreaterThanOrEqual(resumedAt)
        expect(answered.toolOutputs[0]).toMatch(/logged\\nedited\\n1\\n[1-9]/u)
        expect(answered.entries).toContainEqual({ kind: 'lifecycle', state: 'resumed' })
        expect(yield* origin.changed('worked')).toEqual(['M\tfeature.txt', 'A\tlater.txt'])
        expect(yield* origin.git('show', 'worked:feature.txt')).toBe('edited')
        // The completed Step's Environment stays idle for the Run until the Run settles.
        expect(yield* engine.list({ runnerId })).toMatchObject([{ id: paused?.id, state: 'running' }])
        yield* environments.sweep(
          () => Effect.succeed([{ workUnitId: work.id, state: 'settled' }]),
          () => Effect.succeed([work.runId])
        )
        expect(yield* engine.list({ runnerId })).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
