import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { agentStepsOn, agentWork, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const helperPrompt = 'Count the files here.'

realEngineTests(it => {
  it.effect(
    'reports the tokens the model reported for a Step and its helper agent',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const work = agentWork(origin)

        const { outcome, reportedTokens } = yield* run(
          { ...work, brief: { ...work.brief, tools: ['subagents'] } },
          {
            calls: [
              {
                tool: 'Agent',
                input: {
                  description: 'Count files',
                  prompt: helperPrompt,
                  subagent_type: 'general-purpose'
                }
              },
              // The helper works in the background, and says something once its last command is done.
              runsInShell('until [ -e /tmp/counted ]; do sleep 0.2; done; sleep 2'),
              submitsOutput
            ],
            helpers: { [helperPrompt]: [runsInShell('ls | wc -l'), runsInShell('touch /tmp/counted')] }
          }
        )

        expect(outcome).toEqual(Exit.succeed(expect.objectContaining({ status: 'completed', tokens: reportedTokens })))
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
