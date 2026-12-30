import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { CheckEnvironmentLost } from '@kitman/agent-runtime/environment-shell'
import { Compression } from '@kitman/core/compression'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schedule from 'effect/Schedule'
import { agentStepsOn, agentWork, edits, keptCheckpoints, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const leavesLinks =
  'echo new >added.txt; ln -s feature.txt inside; ln -s /etc/hostname outside; mkfifo pipe; echo "links are made"'

realEngineTests(it => {
  it.effect(
    'resumes a Step whose Environment is deleted with its edits and its session, on another Runner',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const first = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const work = agentWork(origin)
        const { checkpoints, last } = keptCheckpoints()

        const sessionSays = (text: string) =>
          Effect.gen(function* () {
            const content = last()?.session?.content

            if (content === undefined) return false

            return new TextDecoder().decode(yield* (yield* Compression).decompress(content)).includes(text)
          }).pipe(Effect.provide(Compression.layer), Effect.orDie)

        const lost = yield* first.run(work, {
          checkpoints,
          calls: [...edits('feature.txt', 'new', 'edited'), runsInShell(leavesLinks), runsInShell('true')],
          before: (call, environment) =>
            call === 3
              ? sessionSays('links are made').pipe(
                  Effect.repeat({ until: said => said, schedule: Schedule.spaced('200 millis') }),
                  Effect.andThen(Effect.orDie(first.engine.remove(environment)))
                )
              : Effect.void
        })

        expect(lost.outcome).toEqual(Exit.fail(expect.any(CheckEnvironmentLost)))
        expect(yield* origin.branches).not.toContain('worked')

        const checkpoint = last()?.revision ?? ''
        expect(yield* origin.changed(checkpoint)).toEqual(['A\tadded.txt', 'M\tfeature.txt', 'A\tinside'])

        const second = yield* agentStepsOn

        const resumed = yield* second.run(work, {
          checkpoints,
          calls: [
            runsInShell(
              'cat feature.txt added.txt; readlink inside; ls outside pipe; ls ~/.claude/projects/*/*.jsonl | wc -l'
            ),
            submitsOutput
          ]
        })

        expect(second.runnerId).not.toBe(first.runnerId)
        expect(resumed.outcome).toEqual(Exit.succeed(expect.objectContaining({ status: 'completed' })))
        expect(resumed.entries).toContainEqual({ kind: 'lifecycle', state: 'resumed' })
        expect(resumed.toolOutputs[0]).toMatch(/edited\\nnew\\nfeature\.txt\\n/u)
        expect(resumed.toolOutputs[0]).toMatch(/\\n1"/u)
        expect(yield* origin.changed('worked')).toEqual(['A\tadded.txt', 'M\tfeature.txt', 'A\tinside'])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
