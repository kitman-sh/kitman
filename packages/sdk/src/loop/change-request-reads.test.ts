import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { CapabilityDenied, defineLoop, pipelineStatus, reviewThreads, testLoop, waitFor } from './index'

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
