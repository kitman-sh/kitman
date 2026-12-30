import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { agentStepsOn, agentWork, edits, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const completed = Exit.succeed(expect.objectContaining({ status: 'completed' }))

const calls = [
  ...edits('feature.txt', 'new', 'edited'),
  runsInShell('git show HEAD:feature.txt | tr a-z A-Z >shell.txt; cat shell.txt feature.txt'),
  submitsOutput
]

realEngineTests(it => {
  it.effect(
    'runs a Claude Code Step that edits a file, uses the shell and submits its Output, and pushes the edit',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const { outcome, outputs, toolOutputs } = yield* run(agentWork(origin), { calls })

        expect(toolOutputs[2]).toContain('NEW\\nedited')
        expect(outcome).toEqual(completed)
        expect(outputs).toEqual(['{"output":{"done":true}}'])
        expect(yield* origin.changed('worked')).toEqual(['M\tfeature.txt', 'A\tshell.txt'])
        expect(yield* origin.git('show', 'worked:feature.txt')).toBe('edited')
        expect(yield* origin.git('show', 'worked:shell.txt')).toBe('NEW')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'has the same kinds of entries in its Transcript as the same script has in srt',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const inSrt = yield* run(agentWork(origin, { branch: 'in-srt' }), { in: 'srt', calls })
        const inVm = yield* run(agentWork(origin, { branch: 'in-vm' }), { calls })

        const kindsOf = ({ entries }: typeof inVm) =>
          entries.map(entry => (entry.kind === 'tool_call' ? `${entry.kind} ${entry.name}` : entry.kind))

        expect(inSrt.outcome).toEqual(completed)
        expect(inVm.outcome).toEqual(completed)
        expect(kindsOf(inVm)).toEqual(kindsOf(inSrt))
        expect(kindsOf(inVm)).toContain('tool_call Edit')
        expect(kindsOf(inVm)).toContain('tool_call mcp__kitman__submit_output')
        expect(kindsOf(inVm)).toContain('tool_result')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
