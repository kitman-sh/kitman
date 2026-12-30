import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { StartChildRequest } from './child-runs'
import {
  call,
  childRuns,
  defineLoop,
  nextEvents,
  pauseChild,
  resumeChild,
  runSettledEvent,
  startChild,
  StepFailed,
  stopChild,
  testLoop,
  type LoopServices
} from './index'

const build = defineLoop({
  id: 'build',
  title: 'Build',
  agents: {},
  checkout: 'none',
  capabilities: [],
  input: Schema.Struct({ taskId: Schema.String }),
  output: Schema.Struct({ merged: Schema.Boolean }),
  run: () => Effect.succeed({ merged: true })
})

const supervisor = <A, E>(run: () => Effect.Effect<A, E, LoopServices>) =>
  defineLoop({
    id: 'supervisor',
    title: 'Supervisor',
    agents: {},
    checkout: 'none',
    capabilities: ['call'],
    input: Schema.Struct({}),
    output: Schema.Unknown,
    run
  })

const settledOf = (parentRunId: string, after: number, name: string) =>
  nextEvents(name, {
    types: [runSettledEvent],
    correlate: { parentRunId },
    after
  })

describe('startChild', () => {
  it.effect('starts two Child Runs; stopping one leaves the other running until its run.settled arrives', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        supervisor(() =>
          Effect.gen(function* () {
            const first = yield* startChild('build-a', build, {
              taskId: 'task-a'
            })

            const second = yield* startChild('build-b', build, {
              taskId: 'task-b'
            })

            const stopped = yield* stopChild('stop-a', first.runId, 'Superseded')
            const listed = yield* childRuns('after-stop')
            const settled = yield* settledOf(first.parentRunId, 0, 'settled')

            return {
              second: second.runId,
              stopped,
              listed: listed.children,
              settled: settled.events
            }
          })
        ),
        {
          input: {},
          childSettlements: {
            'build-b': { status: 'completed', output: { merged: true } }
          }
        }
      )

      expect(ran.result).toEqual(
        Exit.succeed({
          second: 'test-child/build/build-b',
          stopped: {
            runId: 'test-child/build/build-a',
            loop: 'build',
            step: 'build-a',
            status: 'canceled',
            paused: false
          },
          listed: [
            {
              runId: 'test-child/build/build-a',
              loop: 'build',
              step: 'build-a',
              status: 'canceled',
              paused: false
            },
            {
              runId: 'test-child/build/build-b',
              loop: 'build',
              step: 'build-b',
              status: 'running',
              paused: false
            }
          ],
          settled: [
            expect.objectContaining({
              type: 'run.settled',
              correlation: { runId: 'test-child/build/build-a', parentRunId: 'test-run' },
              data: {
                runId: 'test-child/build/build-a',
                parentRunId: 'test-run',
                loop: 'build',
                status: 'canceled',
                step: 'build-a',
                failure: { summary: 'Superseded' }
              }
            }),
            expect.objectContaining({
              data: {
                runId: 'test-child/build/build-b',
                parentRunId: 'test-run',
                loop: 'build',
                status: 'completed',
                step: 'build-b',
                output: { merged: true }
              }
            })
          ]
        })
      )
      expect(ran.childRuns.map(child => child.status)).toEqual(['canceled', 'completed'])
    })
  )

  it.effect('records the sandbox chosen for each Child Run, started or called', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        supervisor(() =>
          Effect.gen(function* () {
            yield* startChild('old', build, { taskId: 'task-a' }, { sandbox: 'current' })
            yield* startChild('new', build, { taskId: 'task-a' }, { sandbox: 'vm' })
            yield* startChild('left', build, { taskId: 'task-a' })
            yield* call('called', build, { taskId: 'task-a' }, { sandbox: 'vm' })

            return (yield* childRuns('listed')).children.map(child => child.sandbox)
          })
        ),
        { input: {}, children: { called: { merged: true } } }
      )

      expect(ran.result).toEqual(Exit.succeed(['current', 'vm', undefined]))
      expect(ran.childRuns.map(({ step, sandbox }) => [step, sandbox])).toEqual([
        ['old', 'current'],
        ['new', 'vm'],
        ['left', undefined]
      ])
      expect(ran.childLaunches).toEqual([{ step: 'called', loop: 'build', input: { taskId: 'task-a' }, sandbox: 'vm' }])
    })
  )

  it.effect('replayed after startChild, returns the same Child Run and starts no second one', () =>
    Effect.gen(function* () {
      const starter = supervisor(() => startChild('build', { id: 'build' }, { taskId: 'task-a' }))
      const ran = yield* testLoop(starter, { input: {} })

      const replayed = yield* testLoop(starter, {
        input: {},
        journal: ran.journal
      })

      expect(ran.result).toEqual(Exit.succeed({ runId: 'test-child/build/build', parentRunId: 'test-run' }))
      expect(replayed.result).toEqual(ran.result)
      expect(replayed.activities).toEqual([])
      expect(replayed.childRuns).toEqual(ran.childRuns)
      expect(replayed.childRuns).toHaveLength(1)
    })
  )

  it.effect('replayed after startChild, still stops and lists the Child Run it started', () =>
    Effect.gen(function* () {
      const started = yield* testLoop(
        supervisor(() => startChild('build', build, { taskId: 'task-a' })),
        { input: {} }
      )

      const replayed = yield* testLoop(
        supervisor(() =>
          Effect.gen(function* () {
            const child = yield* startChild('build', build, { taskId: 'task-a' })
            const stopped = yield* stopChild('stop', child.runId, 'Superseded')
            const listed = yield* childRuns('listed')

            return { stopped: stopped.status, listed: listed.children }
          })
        ),
        { input: {}, journal: started.journal }
      )

      expect(replayed.result).toEqual(
        Exit.succeed({
          stopped: 'canceled',
          listed: [{ runId: 'test-child/build/build', loop: 'build', step: 'build', status: 'canceled', paused: false }]
        })
      )
      expect(replayed.activities).toEqual(['stop_child/stop', 'child_runs/listed'])
    })
  )

  it.effect("refuses to stop a Run that is not one of this Run's Child Runs", () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        supervisor(() =>
          Effect.andThen(
            startChild('build', build, { taskId: 'task-a' }),
            stopChild('stop', 'run-elsewhere', 'Mine now')
          )
        ),
        { input: {} }
      )

      expect(Exit.isFailure(ran.result) && Cause.squash(ran.result.cause)).toEqual(
        new StepFailed({
          step: 'stop',
          code: 'run_not_child',
          reason: 'Run run-elsewhere is not a Child Run this Run started'
        })
      )
      expect(ran.childRuns.map(child => child.status)).toEqual(['running'])
    })
  )

  it.effect('pauses one of two Child Runs, which settles only once resumed, while the other runs on', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        supervisor(() =>
          Effect.gen(function* () {
            const held = yield* startChild('build-a', build, {
              taskId: 'task-a'
            })

            yield* startChild('build-b', build, { taskId: 'task-b' })
            const paused = yield* pauseChild('pause-a', held.runId, 'Waiting on a decision')
            const whilePaused = yield* settledOf(held.parentRunId, 0, 'while-paused')
            const resumed = yield* resumeChild('resume-a', held.runId, 'Decided')
            const afterResume = yield* settledOf(held.parentRunId, whilePaused.cursor, 'after-resume')

            return {
              paused: paused.paused,
              whilePaused: whilePaused.events.map(event => [event.data.runId, event.data.status]),
              resumed: resumed.paused,
              afterResume: afterResume.events.map(event => [event.data.runId, event.data.status])
            }
          })
        ),
        {
          input: {},
          childSettlements: {
            'build-a': { status: 'completed', output: { merged: true } },
            'build-b': {
              status: 'failed',
              failure: { summary: 'The agent gave up' }
            }
          }
        }
      )

      expect(ran.result).toEqual(
        Exit.succeed({
          paused: true,
          whilePaused: [['test-child/build/build-b', 'failed']],
          resumed: false,
          afterResume: [['test-child/build/build-a', 'completed']]
        })
      )
    })
  )

  it.effect('validates harness and model overrides on StartChildRequest', () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(StartChildRequest)

      expect(yield* decode({ loop: 'build', input: {}, harness: 'claude', model: 'claude-sonnet-4-6' })).toEqual({
        loop: 'build',
        input: {},
        harness: 'claude',
        model: 'claude-sonnet-4-6'
      })

      for (const bad of [
        { loop: 'build', input: {}, harness: 'unknown-harness' },
        { loop: 'build', input: {}, model: '' },
        { loop: 'build', input: {}, model: '  padded  ' },
        { loop: 'build', input: {}, model: 'x'.repeat(129) }
      ])
        expect(Exit.isFailure(yield* Effect.exit(decode(bad)))).toBe(true)
    })
  )
})
