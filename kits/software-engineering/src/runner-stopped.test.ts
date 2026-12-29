import { describe, expect, it } from 'bun:test'
import { defineLoop, testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { timedOutAt } from './overload.test-support'
import { failuresJudged, matchInfrastructureFailure, RunnerStopped, stoppedAmong } from './runner-stopped'

const judgeLoop = defineLoop({
  id: 'judge-runner-stopped',
  title: 'Judge runner stopped',
  description: 'Test wrapper around stoppedAmong',
  input: Schema.Struct({
    revision: Schema.String,
    logs: Schema.Array(Schema.Struct({ name: Schema.String, log: Schema.String }))
  }),
  output: Schema.Struct({
    stopped: Schema.Array(Schema.String),
    summary: Schema.String
  }),
  agents: { reviewer: 'reviewer' },
  checkout: 'read',
  capabilities: ['agent_work'],
  run: ({ revision, logs }) => stoppedAmong(revision, logs)
})

describe('matchInfrastructureFailure', () => {
  it.each([
    'Cannot connect to the Docker daemon at unix:///var/run/docker.sock',
    'Error response from daemon: No such container: abc123',
    'failed to start service containers for postgres',
    'container kitman-db-1 was removed unexpectedly',
    'Killed (OOM-killed by cgroup)',
    'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
    'Process exited with code 137',
    'received SIGKILL while running suite',
    'ENOSPC: no space left on device, write'
  ])('matches unmistakable infra failure: %s', log => {
    expect(matchInfrastructureFailure(log)).toBeDefined()
  })

  it.each([
    '',
    'error TS2345: Argument of type string is not assignable to number',
    'AssertionError: expected 1 to equal 2',
    'FAIL src/app.test.ts',
    'TypeError: Cannot read properties of undefined',
    'exit status 1',
    'FAIL src/disk.test.ts\nENOSPC: no space left on device'
  ])('ignores non-infra or code failure log: %s', log => {
    expect(matchInfrastructureFailure(log)).toBeUndefined()
  })
})

describe('failuresJudged', () => {
  it('keeps what stopped one check and slowed another within a Step result, the overload first', async () => {
    const failed = (name: string) => ({
      name,
      command: `bun run ${name}`,
      status: 'failed' as const,
      preExisting: false,
      durationMs: 1,
      evidenceId: name
    })

    const loop = defineLoop({
      id: 'judge-failures',
      version: '1.0.0',
      title: 'Judge',
      description: 'Judges failures.',
      intent: { goal: 'Judge.', doneWhen: ['It says what stopped them.'] },
      input: Schema.Struct({}),
      output: RunnerStopped,
      checkout: 'none',
      agents: { reviewer: 'reviewer' },
      capabilities: ['agent_work'],
      run: () => {
        const slowed = timedOutAt(60, { revision: 'r1', tree: 'r1', passed: false, checks: [failed('test')] })
        const checks = [...slowed.checks, { ...failed('e2e'), outputTail: 'It hung' }]

        return Effect.map(failuresJudged(slowed, checks), ({ stopped, summary }) => ({ stopped, summary }))
      }
    })

    const run = await Effect.runPromise(
      testLoop(loop, {
        input: {},
        outputs: { 'runnerStopped/runner-stopped': { stopped: ['e2e'], summary: 'x'.repeat(300) } }
      })
    )

    expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
      stopped: ['test', 'e2e'],
      summary: expect.stringMatching(/^its tests only ran past their time limits.+load of 60 on 24 cores; x+…$/u)
    })
    expect(Exit.isSuccess(run.result) && run.result.value.summary).toHaveLength(300)
  })
})

describe('stoppedAmong', () => {
  it('returns unmistakable infra failures without calling the LLM', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(judgeLoop, {
          input: {
            revision: 'rev-1',
            logs: [
              { name: 'integration', log: 'Cannot connect to the Docker daemon' },
              { name: 'e2e', log: 'ENOSPC: no space left on device' }
            ]
          }
        })

        expect(run.agentLaunches).toEqual([])
        expect(Exit.isSuccess(run.result) && run.result.value).toEqual({
          stopped: ['integration', 'e2e'],
          summary: 'Docker failed to start or keep the job container running; the Runner ran out of disk space'
        })
      })
    ))

  it('calls the agent only for ambiguous logs and merges deterministic matches', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(judgeLoop, {
          input: {
            revision: 'rev-1',
            logs: [
              { name: 'integration', log: 'process exited with code 137' },
              { name: 'unit', log: 'unexpected hang with no exit line' }
            ]
          },
          outputs: {
            'runnerStopped/runner-stopped': {
              stopped: ['unit'],
              summary: 'The Runner terminated the worker.'
            }
          }
        })

        expect(run.agentLaunches).toHaveLength(1)
        expect(run.agentLaunches[0]?.prompt).toContain('### unit')
        expect(run.agentLaunches[0]?.prompt).not.toContain('### integration')
        expect(Exit.isSuccess(run.result) && run.result.value).toEqual({
          stopped: ['integration', 'unit'],
          summary: 'the job process was killed with SIGKILL (exit 137); The Runner terminated the worker.'
        })
      })
    ))
})
