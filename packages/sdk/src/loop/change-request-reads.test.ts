import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  CapabilityDenied,
  defineLoop,
  pipelineStatus,
  reviewThreads,
  scriptedFailure,
  testLoop,
  waitFor,
  type PipelineStatus,
  type TestLoopScript
} from './index'

const conductor = (capabilities: readonly ['read_change_request'] | readonly []) =>
  defineLoop({
    id: 'conductor-sample',
    input: Schema.Struct({ changeRequestId: Schema.String, head: Schema.String }),
    output: Schema.Struct({ failed: Schema.Array(Schema.String), threads: Schema.Finite }),
    title: 'Sample',
    agents: {},
    checkout: 'none',
    capabilities,
    run: input =>
      Effect.gen(function* () {
        yield* waitFor('pipeline', {
          event: 'change_request.pipeline',
          filter: { changeRequestId: input.changeRequestId, head: input.head },
          timeout: '1 hour'
        })

        const pipeline = yield* pipelineStatus('pipeline-status', { changeRequestId: input.changeRequestId })
        const open = yield* reviewThreads('threads', { changeRequestId: input.changeRequestId })

        return {
          failed: pipeline.jobs.filter(job => job.status === 'failed').map(job => `${job.name}: ${job.logTail}`),
          threads: open.threads.length
        }
      })
  })

describe('ChangeRequest reads', () => {
  it.effect('reads what a pipeline Event points at once the wait resumes', () =>
    Effect.gen(function* () {
      const read = yield* testLoop(conductor(['read_change_request']), {
        input: { changeRequestId: 'cr-1', head: 'abc1234' },
        events: { pipeline: { type: 'change_request.pipeline', payload: { head: 'abc1234', status: 'failed' } } },
        activities: {
          changeRequestRead: {
            pipeline: request =>
              Effect.succeed({
                head: 'abc1234',
                status: 'failed',
                source: 'forge',
                jobs: [
                  { name: 'build', status: 'success' },
                  { name: `test (${request.changeRequestId})`, status: 'failed', logTail: 'FAIL a.test.ts' }
                ]
              }),
            reviewThreads: () => Effect.succeed({ threads: [{ id: 't-1', comments: [{ body: 'Rename this' }] }] })
          }
        }
      })

      expect(read.result).toEqual(Exit.succeed({ failed: ['test (cr-1): FAIL a.test.ts'], threads: 1 }))
      expect(read.steps.map(step => step.kind)).toEqual(['wait_for', 'pipeline_status', 'review_threads'])
    })
  )

  describe('at a target head no Runner has read kitman.config.ts at', () => {
    const sample = defineLoop({
      id: 'profile-sample',
      input: Schema.Struct({}),
      output: Schema.Struct({ runnerChecks: Schema.Array(Schema.String) }),
      title: 'Sample',
      agents: {},
      checkout: 'none',
      capabilities: ['read_change_request'],
      run: () =>
        Effect.map(pipelineStatus('pipeline', { changeRequestId: 'cr-1' }), ({ runnerChecks = [] }) => ({
          runnerChecks: [...runnerChecks]
        }))
    })

    const readWith = (profiles?: TestLoopScript['profiles']) => {
      const unread: PipelineStatus = {
        head: 'h1',
        status: 'none',
        source: 'forge',
        jobs: [],
        targetBranch: 'main',
        repository: 'repo-1',
        runnerChecks: ['older'],
        profileUnread: 'base2'
      }

      const { profileUnread: _, ...known } = unread

      return testLoop(sample, {
        input: {},
        ...(profiles === undefined ? undefined : { profiles }),
        activities: {
          changeRequestRead: {
            pipeline: (_request, step) =>
              Effect.succeed(step === 'pipeline' ? unread : { ...known, runnerChecks: ['newer'] })
          }
        }
      })
    }

    it.effect('has a Runner read it there, then reads the pipeline again', () =>
      Effect.gen(function* () {
        const { result, steps, verifyLaunches } = yield* readWith()

        expect(result).toEqual(Exit.succeed({ runnerChecks: ['newer'] }))
        expect(steps.map(step => step.name)).toEqual(['pipeline', 'pipeline:profile', 'pipeline:again'])
        expect(verifyLaunches).toEqual([])
      })
    )

    it.effect('gives the read it has when the file cannot be read there', () =>
      Effect.gen(function* () {
        const { result } = yield* readWith({
          'pipeline:profile': scriptedFailure('kitman.config.ts does not evaluate')
        })

        expect(result).toEqual(Exit.succeed({ runnerChecks: ['older'] }))
      })
    )
  })

  it.effect('refuses the reads to a Loop that did not declare read_change_request', () =>
    Effect.gen(function* () {
      const denied = yield* testLoop(conductor([]), {
        input: { changeRequestId: 'cr-1', head: 'abc1234' },
        events: { pipeline: { type: 'change_request.pipeline', payload: { head: 'abc1234' } } }
      })

      const failure = Exit.isFailure(denied.result) ? Cause.squash(denied.result.cause) : undefined

      expect(failure).toBeInstanceOf(CapabilityDenied)
      expect(failure).toMatchObject({ step: 'pipeline-status', capability: 'read_change_request' })
    })
  )
})
