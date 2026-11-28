import type { Mutable } from 'effect/Types'
import { describe, expect, expectTypeOf, it } from '@effect/vitest'
import {
  JournalStepFailed,
  JournalWaitTimedOut,
  journalFailure,
  journalSuccess,
  type OrchestrationWorkUnit,
  RunFileRefused,
  type RunFileRecord,
  type RunJournal
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { TestFailure } from '@kitman/core/test-failure'
import { ApprovedCheck } from '@kitman/core/work-unit'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import type { ProgramRpcClient } from '@kitman/live/rpc/runner-client'
import {
  agentWork,
  artifact,
  ask,
  call,
  comment,
  createTasks,
  CreateTasksResult,
  defineLoop,
  file,
  note,
  waitFor
} from '../loop'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Schema from 'effect/Schema'
import { Activity, DurableClock } from 'effect/workflow'
import {
  requested,
  runProgram as runOnRunner,
  type ProgramCapabilities,
  type ProgramJournal,
  type ProgramPorts
} from './engine'

const runProgram = <In, Out, E>(...args: Parameters<typeof runOnRunner<In, Out, E>>) =>
  runOnRunner(...args).pipe(Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer)))

const greeted: string[] = []

const hello = defineLoop({
  id: 'hello-test',
  title: 'Hello test',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ greeting: Schema.String, proceed: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: ['ask'],
  run: ({ name }) =>
    Effect.gen(function* () {
      const greeting = yield* Activity.make({
        name: 'greet',
        success: Schema.String,
        execute: Effect.sync(() => {
          greeted.push(name)

          return name.length > 1_000 ? name : `Hello, ${name}`
        })
      })

      const proceed = yield* ask('proceed', {
        prompt: `${greeting}. Proceed?`,
        options: ['yes', 'no'],
        recommended: 'yes',
        recommendationReason: 'Nothing stands in the way.'
      })

      yield* DurableClock.sleep({ name: 'nap', duration: '1 hour', inMemoryThreshold: 0 })

      return { greeting, proceed }
    })
})

type Write = { readonly kind: string; readonly name?: string; readonly detail?: unknown }

const runFileRecord: RunFileRecord = {
  id: 'run-file-1',
  runId: 'run-1',
  step: 'log',
  name: 'build.log',
  contentType: 'text/plain',
  kind: 'text',
  byteSize: 10,
  sha256: 'sha',
  status: 'available'
}

/** The control plane's side of the journal, in memory. */
const controlPlane = () => {
  const journal: WritableJournal = { activities: {}, deferreds: {} }

  const writes: Write[] = []
  let refuse = false

  const write = (entry: Write, apply: () => void = () => undefined) =>
    Effect.suspend(() => {
      if (refuse) return Effect.fail(new TestFailure({ message: 'stale lease' }))
      writes.push(entry)
      apply()

      return Effect.void
    })

  const journalPort: ProgramJournal = {
    recordActivity: entry =>
      write({ kind: 'activity', name: `${entry.name}/${entry.attempt}` }, () => {
        journal.activities[`${entry.name}/${entry.attempt}`] = entry.exit
      }),
    deferredDone: entry =>
      write({ kind: 'deferred', name: entry.name }, () => {
        journal.deferreds[entry.name] = entry.exit
      }),
    scheduleClock: clock => write({ kind: 'clock', name: clock.name, detail: clock.durationMillis }),
    suspend: write({ kind: 'suspend' }),
    finish: outcome => write({ kind: 'finish', detail: outcome })
  }

  const capabilities: ProgramCapabilities = {
    putQuestion: question =>
      write({ kind: 'question', name: question.step, detail: question.options }).pipe(
        Effect.as({ questionId: `question-${question.step}` })
      ),
    startAgentStep: step =>
      write({ kind: 'agent_step', name: step.step, detail: { agentId: step.agentId, prompt: step.prompt } }).pipe(
        Effect.as({ stepAttemptId: `attempt-${step.step}` })
      ),
    startVerification: verification =>
      write({ kind: 'verification', name: verification.step, detail: verification.revision }).pipe(
        Effect.as({ verificationId: `verification-${verification.step}` })
      ),
    admitChild: child =>
      write({ kind: 'child', name: child.step, detail: { loop: child.loop, input: child.input } }).pipe(
        Effect.as({ runId: `run-${child.step}` })
      ),
    storeArtifact: stored =>
      write({ kind: 'artifact', name: stored.step, detail: { title: stored.title } }).pipe(
        Effect.as({ artifactId: `artifact-${stored.step}` })
      ),
    createRunFile: created =>
      write({ kind: 'run_file', name: created.step, detail: created }).pipe(
        Effect.as({ file: { ...runFileRecord, step: created.step, name: created.name } })
      ),
    runFileParts: request => write({ kind: 'run_file_parts', detail: request.partNumbers }).pipe(Effect.as([])),
    completeRunFile: completed =>
      write({ kind: 'run_file_complete', detail: completed }).pipe(Effect.as(runFileRecord)),
    recordNote: note =>
      write({ kind: 'note', name: note.step, detail: { text: note.text, artifactId: note.artifactId } }),
    performHostEffect: request =>
      write({ kind: 'host_effect', name: request.step, detail: request.effect }).pipe(Effect.as(undefined)),
    createPlanTasks: (tickets, _projectId, options) =>
      write({ kind: 'host_effect', name: 'tasks', detail: options }).pipe(
        Effect.as(tickets.map(ticket => ({ key: ticket.key, taskId: `task-${ticket.key}` })))
      ),
    alertTask: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(Effect.as({ taskId: 'task-alert', created: true })),
    integrationBranch: repoBindingId =>
      write({ kind: 'host_effect', name: 'integration' }).pipe(
        Effect.as({ repoBindingId: repoBindingId ?? 'repo', branch: 'integration', revision: 'head' })
      ),
    readTranscripts: request => write({ kind: 'host_effect', name: request.step }).pipe(Effect.as({ runs: [] })),
    pipelineStatus: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(
        Effect.as({ head: 'head', status: 'none' as const, source: 'forge' as const, jobs: [] })
      ),
    reportPipeline: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(Effect.as({ head: 'head', status: 'success' as const })),
    reviewThreads: request => write({ kind: 'host_effect', name: request.step }).pipe(Effect.as({ threads: [] })),
    openChangeRequests: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(Effect.as({ changeRequests: [] })),
    ownChangeRequests: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(Effect.as({ changeRequests: [] })),
    propose: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(
        Effect.as({ kind: request.proposal.kind, id: `proposal-${request.step}` })
      ),
    readProject: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(
        Effect.as({ project: { id: request.projectId, name: request.projectId }, runs: [], taskChanges: [] })
      ),
    draftUpdate: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(Effect.as({ id: `draft-${request.step}` })),
    awaitEvent: wait =>
      write({
        kind: 'event_wait',
        name: wait.step,
        detail: { event: wait.event, filter: wait.filter, timeoutMillis: wait.timeoutMillis }
      }),
    claimResource: claim =>
      write({ kind: 'claim', name: claim.step, detail: { resource: claim.resource, action: claim.action } }),
    mergeChangeRequest: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(
        Effect.as({ status: 'merged' as const, revision: 'merged' })
      ),
    closeChangeRequest: request => write({ kind: 'host_effect', name: request.step }).pipe(Effect.as({ closed: true })),
    approveChangeRequest: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(
        Effect.as({ approved: true as const, reviewId: `review-${request.step}` })
      ),
    rerunPipeline: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(Effect.as({ head: 'head', pipelines: 1 })),
    publishRelease: request =>
      write({ kind: 'host_effect', name: request.step }).pipe(
        Effect.as({ tag: request.tag, revision: 'released', url: `test://releases/${request.tag}` })
      )
  }

  const port: ProgramPorts = { journal: journalPort, capabilities }

  return {
    port,
    writes,
    journal,
    fail: (name: string, error: Schema.Json) => {
      journal.deferreds[name] = journalFailure(error)
    },
    resolve: (name: string, value: Schema.Json) => {
      journal.deferreds[name] = journalSuccess(value)
    },
    refuseWrites: () => {
      refuse = true
    }
  }
}

const work = (
  journal: RunJournal,
  input: Schema.Json = { name: 'Ada' },
  granted: readonly string[] = ['ask', 'agent_work', 'call']
): OrchestrationWorkUnit => ({
  kind: 'orchestration',
  id: 'work-1',
  teamId: 'team-1',
  runId: 'run-1',
  loopDigest: 'a'.repeat(64),
  input,
  granted: [...granted],
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  journal: { activities: { ...journal.activities }, deferreds: { ...journal.deferreds } },
  program: { loopId: 'hello', credential: 'credential-1' }
})

/** A RunJournal the test double writes into as the engine runs. */
type WritableJournal = { -readonly [Key in keyof RunJournal]: Mutable<RunJournal[Key]> }

describe('program ports', () => {
  it('keep the journal to the five writes the engine needs and give the Loop only domain calls', () => {
    expectTypeOf<keyof ProgramJournal>().toEqualTypeOf<
      'recordActivity' | 'deferredDone' | 'scheduleClock' | 'suspend' | 'finish'
    >()
    expectTypeOf<keyof ProgramCapabilities>().toEqualTypeOf<
      | 'putQuestion'
      | 'startVerification'
      | 'startAgentStep'
      | 'awaitEvent'
      | 'claimResource'
      | 'admitChild'
      | 'storeArtifact'
      | 'createRunFile'
      | 'runFileParts'
      | 'completeRunFile'
      | 'recordNote'
      | 'performHostEffect'
      | 'createPlanTasks'
      | 'alertTask'
      | 'integrationBranch'
      | 'readTranscripts'
      | 'pipelineStatus'
      | 'reportPipeline'
      | 'reviewThreads'
      | 'openChangeRequests'
      | 'ownChangeRequests'
      | 'propose'
      | 'readProject'
      | 'draftUpdate'
      | 'mergeChangeRequest'
      | 'closeChangeRequest'
      | 'approveChangeRequest'
      | 'rerunPipeline'
      | 'publishRelease'
    >()
    expectTypeOf<ProgramRpcClient>().not.toHaveProperty('claim')
    expectTypeOf<ProgramRpcClient>().toHaveProperty('recordActivity')
  })
})

describe('runProgram', () => {
  it.effect('suspends on each wait and finishes from the journal, running its Activity once', () =>
    Effect.gen(function* () {
      greeted.length = 0
      const plane = controlPlane()

      expect(yield* runProgram(hello, work(plane.journal), plane.port)).toBe('suspended')
      expect(plane.writes).toEqual([
        { kind: 'activity', name: 'greet/1' },
        { kind: 'question', name: 'proceed', detail: ['yes', 'no'] },
        { kind: 'activity', name: 'ask/proceed/1' },
        { kind: 'suspend' }
      ])

      plane.resolve('ask/proceed', 'yes')
      plane.writes.length = 0
      expect(yield* runProgram(hello, work(plane.journal), plane.port)).toBe('suspended')
      expect(plane.writes).toEqual([{ kind: 'clock', name: 'nap', detail: 3_600_000 }, { kind: 'suspend' }])

      plane.resolve('DurableClock/nap', null)
      plane.writes.length = 0
      expect(yield* runProgram(hello, work(plane.journal), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        { kind: 'finish', detail: { status: 'completed', output: { greeting: 'Hello, Ada', proceed: 'yes' } } }
      ])
      expect(greeted).toEqual(['Ada'])
    })
  )

  it.effect('tells Kitman that plan review passed the tickets a Loop files', () =>
    Effect.gen(function* () {
      const filing = defineLoop({
        id: 'filing',
        title: 'Filing',
        input: Schema.Struct({ name: Schema.String }),
        output: CreateTasksResult,
        agents: {},
        checkout: 'none',
        capabilities: ['create_tasks'],
        run: () => createTasks('tasks', { tickets: [], planReviewed: true })
      })

      const plane = controlPlane()

      expect(yield* runProgram(filing, work(plane.journal, { name: 'Ada' }, ['create_tasks']), plane.port)).toBe(
        'completed'
      )
      expect(plane.writes).toContainEqual({ kind: 'host_effect', name: 'tasks', detail: { planReviewed: true } })
    })
  )

  it.effect('fails the Run with a clear error when a result is over the journal cap', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      expect(yield* runProgram(hello, work(plane.journal, { name: 'x'.repeat(300 * 1024) }), plane.port)).toBe('failed')
      expect(plane.writes).toEqual([
        {
          kind: 'finish',
          detail: {
            status: 'failed',
            failureSummary: expect.stringContaining('"greet" result is over the 262144-byte')
          }
        }
      ])
    })
  )

  it.effect('fails the Run when its Input does not decode', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      expect(yield* runProgram(hello, work(plane.journal, { name: 3 }), plane.port)).toBe('failed')
      expect(plane.writes).toEqual([
        { kind: 'finish', detail: { status: 'failed', failureSummary: expect.stringContaining('InputInvalid') } }
      ])
    })
  )

  it.effect(
    'fails the Run when Kitman refuses a request, but reports nothing when the lease is gone or Kitman fails',
    () =>
      Effect.gen(function* () {
        const caller = defineLoop({
          id: 'caller-test',
          title: 'Caller test',
          input: Schema.Struct({}),
          output: Schema.String,
          agents: {},
          checkout: 'none',
          capabilities: ['call'],
          run: () => Effect.map(call('greet', hello, { name: 'x' }), ({ greeting }) => greeting)
        })

        const refusing = (error: RunnerRpcError) => {
          const plane = controlPlane()

          return {
            plane,
            port: { ...plane.port, capabilities: { ...plane.port.capabilities, admitChild: () => Effect.fail(error) } }
          }
        }

        const unpublished = refusing(
          new RunnerRpcError({ code: 'loop_not_published', message: 'Loop "hello-test" is not published', status: 404 })
        )

        expect(yield* runProgram(caller, work(unpublished.plane.journal, {}), unpublished.port)).toBe('failed')
        expect(unpublished.plane.writes.at(-1)).toEqual({
          kind: 'finish',
          detail: { status: 'failed', failureSummary: expect.stringContaining('Loop "hello-test" is not published') }
        })

        for (const error of [
          new RunnerRpcError({ code: 'stale_lease', message: 'Orchestration lease does not match', status: 409 }),
          new RunnerRpcError({ code: 'runner_internal_error', message: 'Kitman failed this Runner call', status: 500 })
        ]) {
          const gone = refusing(error)

          expect((yield* Effect.flip(runProgram(caller, work(gone.plane.journal, {}), gone.port)))._tag).toBe(
            'JournalWriteFailed'
          )
          expect(gone.plane.writes).toEqual([])
        }
      })
  )

  it.effect("fails the Step with Kitman's code when it refuses a child Run on a branch another Run holds", () =>
    Effect.gen(function* () {
      const caller = defineLoop({
        id: 'caller-test',
        title: 'Caller test',
        input: Schema.Struct({}),
        output: Schema.String,
        agents: {},
        checkout: 'none',
        capabilities: ['call'],
        run: () =>
          call('greet', hello, { name: 'x' }).pipe(
            Effect.map(({ greeting }) => greeting),
            Effect.catchTag('StepFailed', refused => Effect.succeed(refused.code ?? 'no code'))
          )
      })

      const plane = controlPlane()

      const port = {
        ...plane.port,
        capabilities: {
          ...plane.port.capabilities,
          admitChild: () =>
            Effect.fail(
              new RunnerRpcError({
                code: 'task_branch_busy',
                message: 'Run r-1 is still working on the branch feature/KIT-1; wait for it, or stop it first',
                status: 423
              })
            )
        }
      }

      expect(yield* runProgram(caller, work(plane.journal, {}), port)).toBe('completed')
      expect(plane.writes.at(-1)).toEqual({
        kind: 'finish',
        detail: { status: 'completed', output: 'task_branch_busy' }
      })
    })
  )

  it.effect('reports nothing when the journal refuses a write, since the lease is gone', () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      plane.refuseWrites()

      const error = yield* Effect.flip(runProgram(hello, work(plane.journal), plane.port))

      expect(error._tag).toBe('JournalWriteFailed')
      expect(plane.writes).toEqual([])
    })
  )

  it.effect('launches an agent Step once and decodes its Output, then stores an artifact and calls a child', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      expect(yield* runProgram(builder, work(plane.journal), plane.port)).toBe('suspended')
      expect(plane.writes).toEqual([
        { kind: 'agent_step', name: 'draft', detail: { agentId: 'agent-implementer', prompt: 'Draft a plan' } },
        { kind: 'activity', name: 'agent_work/draft/1' },
        { kind: 'suspend' }
      ])

      plane.resolve('agent_work/draft', { plan: 'Ship it' })
      plane.writes.length = 0
      expect(yield* runProgram(builder, work(plane.journal), plane.port)).toBe('suspended')
      expect(plane.writes).toEqual([
        { kind: 'artifact', name: 'plan', detail: { title: 'Plan' } },
        { kind: 'activity', name: 'artifact/plan/1' },
        { kind: 'child', name: 'greet', detail: { loop: 'hello-test', input: { name: 'Ship it' } } },
        { kind: 'activity', name: 'call/greet/1' },
        { kind: 'suspend' }
      ])

      plane.resolve('call/greet', { greeting: 'Hello, Ship it', proceed: 'yes' })
      plane.writes.length = 0
      expect(yield* runProgram(builder, work(plane.journal), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        { kind: 'finish', detail: { status: 'completed', output: { plan: 'Ship it', greeting: 'Hello, Ship it' } } }
      ])
    })
  )

  it.effect('fails the Step as Output invalid when the submitted Output does not decode', () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      yield* runProgram(builder, work(plane.journal), plane.port)
      plane.resolve('agent_work/draft', { plan: 42 })
      plane.writes.length = 0

      expect(yield* runProgram(builder, work(plane.journal), plane.port)).toBe('failed')
      expect(plane.writes).toEqual([
        { kind: 'finish', detail: { status: 'failed', failureSummary: expect.stringContaining('OutputInvalid') } }
      ])
    })
  )

  it.effect('fails the Step when Kitman fails it, or when its child fails', () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      yield* runProgram(builder, work(plane.journal), plane.port)
      plane.fail('agent_work/draft', JournalStepFailed.make({ step: 'draft', reason: 'Runner lost' }))

      expect(yield* runProgram(builder, work(plane.journal), plane.port)).toBe('failed')
      expect(plane.writes.at(-1)).toEqual({
        kind: 'finish',
        detail: { status: 'failed', failureSummary: 'StepFailed: Step "draft" failed: Runner lost' }
      })
    })
  )

  it.effect("fails a Step whose request Kitman's schema refuses, naming the field and never its value", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        requested(
          'verify:1',
          Effect.sync(() => ApprovedCheck.make({ name: 'not a check name', command: 'bun test' }))
        )
      )

      expect(refused).toMatchObject({ step: 'verify:1', reason: expect.stringContaining('invalid name') })
      expect(refused.reason).not.toContain('not a check name')
    })
  )

  it.effect('fails a declared Step the Run was not granted as capability denied, asking Kitman nothing', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      expect(yield* runProgram(builder, work(plane.journal, { name: 'Ada' }, ['ask']), plane.port)).toBe('failed')
      expect(plane.writes).toEqual([
        { kind: 'finish', detail: { status: 'failed', failureSummary: expect.stringContaining('CapabilityDenied') } }
      ])
    })
  )
})

const commenter = defineLoop({
  id: 'commenter-test',
  title: 'Commenter test',
  input: Schema.Struct({}),
  output: Schema.Struct({ posted: Schema.Boolean }),
  agents: {},
  checkout: 'none',
  capabilities: ['post_comment'],
  run: () => Effect.as(comment('post', { changeRequestId: 'cr-123', body: 'No findings.' }), { posted: true })
})

const noter = defineLoop({
  id: 'noter-test',
  title: 'Noter test',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () => Effect.as(note('summary', { text: 'It does.', artifactId: 'artifact-1' }), {})
})

describe('host effects', () => {
  it.effect("asks Kitman to note on the Run's Task once; a replay reads the journal instead", () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      const claim = () => work(structuredClone(plane.journal), {}, [])

      expect(yield* runProgram(noter, claim(), plane.port)).toBe('completed')
      expect(yield* runProgram(noter, claim(), plane.port)).toBe('completed')
      expect(plane.writes.filter(entry => entry.kind === 'note')).toEqual([
        { kind: 'note', name: 'summary', detail: { text: 'It does.', artifactId: 'artifact-1' } }
      ])
    })
  )

  it.effect(
    'waits on a durable clock while Kitman cannot confirm a comment, then asks again, never crashing the program',
    () =>
      Effect.gen(function* () {
        const plane = controlPlane()
        let asks = 0

        const port: ProgramPorts = {
          ...plane.port,
          capabilities: {
            ...plane.port.capabilities,
            performHostEffect: request =>
              Effect.suspend(() =>
                ++asks <= 2
                  ? Effect.fail(
                      new RunnerRpcError({
                        code: 'effect_unconfirmed',
                        message: 'Kitman could not confirm the post_comment on ChangeRequest "cr-123"',
                        status: 503
                      })
                    )
                  : plane.port.capabilities.performHostEffect(request)
              )
          }
        }

        const replay = () => runProgram(commenter, work(structuredClone(plane.journal), {}, ['post_comment']), port)

        const clocks = () =>
          plane.writes.flatMap(entry => (entry.kind === 'clock' ? [{ name: entry.name, millis: entry.detail }] : []))

        expect(yield* replay()).toBe('suspended')
        expect(clocks()).toEqual([{ name: 'post/unconfirmed/1', millis: 60_000 }])
        plane.resolve('DurableClock/post/unconfirmed/1', null)

        expect(yield* replay()).toBe('suspended')
        expect(clocks().at(-1)).toEqual({ name: 'post/unconfirmed/2', millis: 120_000 })
        plane.resolve('DurableClock/post/unconfirmed/2', null)

        expect(yield* replay()).toBe('completed')
        expect(asks).toBe(3)
        expect(plane.writes.filter(entry => entry.kind === 'host_effect')).toHaveLength(1)
        expect(plane.writes.at(-1)).toEqual({
          kind: 'finish',
          detail: { status: 'completed', output: { posted: true } }
        })
      })
  )

  it.effect('fails the Step once its waits for an unconfirmed effect run out, saying why', () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      let asks = 0

      const port: ProgramPorts = {
        ...plane.port,
        capabilities: {
          ...plane.port.capabilities,
          performHostEffect: () =>
            Effect.suspend(() => {
              asks++

              return Effect.fail(
                new RunnerRpcError({
                  code: 'effect_unconfirmed',
                  message: 'Kitman could not reach the forge for the post_comment',
                  status: 503
                })
              )
            })
        }
      }

      const replay = () => runProgram(commenter, work(structuredClone(plane.journal), {}, ['post_comment']), port)
      let outcome = yield* replay()
      let waits = 0

      while (outcome === 'suspended') {
        waits++
        plane.resolve(`DurableClock/post/unconfirmed/${waits}`, null)
        outcome = yield* replay()
      }

      expect(outcome).toBe('failed')
      expect(waits).toBe(10)
      expect(asks).toBe(11)
      expect(plane.writes.at(-1)).toEqual({
        kind: 'finish',
        detail: { status: 'failed', failureSummary: expect.stringContaining('could not reach the forge') }
      })
    })
  )

  it.effect('fails the Step at once when Kitman refuses the effect itself', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      const port: ProgramPorts = {
        ...plane.port,
        capabilities: {
          ...plane.port.capabilities,
          performHostEffect: () =>
            Effect.fail(
              new RunnerRpcError({
                code: 'step_refused',
                message: 'The forge refused the post_comment on ChangeRequest "cr-123": GITLAB_HTTP_403',
                status: 400
              })
            )
        }
      }

      expect(yield* runProgram(commenter, work(plane.journal, {}, ['post_comment']), port)).toBe('failed')
      expect(plane.writes.filter(entry => entry.kind === 'clock')).toEqual([])
      expect(plane.writes.at(-1)).toEqual({
        kind: 'finish',
        detail: { status: 'failed', failureSummary: expect.stringContaining('GITLAB_HTTP_403') }
      })
    })
  )

  it.effect('asks Kitman to post a comment once; a replay reads the journal instead', () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      const claim = () => work(structuredClone(plane.journal), {}, ['post_comment'])

      expect(yield* runProgram(commenter, claim(), plane.port)).toBe('completed')
      expect(yield* runProgram(commenter, claim(), plane.port)).toBe('completed')
      expect(plane.writes.filter(entry => entry.kind === 'host_effect')).toEqual([
        {
          kind: 'host_effect',
          name: 'post',
          detail: { kind: 'post_comment', changeRequestId: 'cr-123', body: 'No findings.' }
        }
      ])
    })
  )
})

const deployWatcher = defineLoop({
  id: 'deploy-watcher-test',
  title: 'Deploy watcher test',
  input: Schema.Struct({}),
  output: Schema.Struct({ environment: Schema.Json }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () =>
    Effect.gen(function* () {
      const deployed = yield* waitFor('deployed', {
        event: 'deploy.finished',
        filter: { environment: ['staging', 'production'] },
        timeout: '30 minutes'
      })

      return { environment: deployed.payload.environment ?? null }
    })
})

/** Storage that answers every PUT with an ETag naming its part, and records what it was sent. */
const recordingStorage = (received: { part: string | null; body: string }[]) =>
  HttpClient.make(request =>
    Effect.sync(() => {
      const part = new URL(request.url).searchParams.get('part')

      received.push({
        part,
        body: Predicate.isTagged(request.body, 'Uint8Array') ? new TextDecoder().decode(request.body.body) : ''
      })

      return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: `"etag-${part}"` } }))
    })
  )

const written = (name: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-engine-' })}/${name}`
    yield* fs.writeFileString(path, content)

    return path
  }).pipe(Effect.provide(BunServices.layer))

const keeping = (path: string) =>
  defineLoop({
    id: 'keeping',
    title: 'Keeping',
    input: Schema.Struct({}),
    output: Schema.String,
    agents: {},
    checkout: 'none',
    capabilities: [],
    run: () =>
      file('log', { path, caption: 'The build' }).pipe(
        Effect.map(kept => kept.id),
        Effect.catchTag('StepFailed', failed => Effect.succeed(failed.reason))
      )
  })

describe('file', () => {
  it.effect('uploads each part of the file straight to storage once; a replay uploads nothing', () =>
    Effect.gen(function* () {
      const received: { part: string | null; body: string }[] = []
      const loop = keeping(yield* written('build.log', '0123456789'))
      const plane = controlPlane()

      const port: ProgramPorts = {
        ...plane.port,
        capabilities: {
          ...plane.port.capabilities,
          createRunFile: created =>
            Effect.map(plane.port.capabilities.createRunFile(created), ({ file: slotted }) => ({
              file: { ...slotted, status: 'uploading' as const },
              upload: {
                kind: 'multipart' as const,
                partSize: 4,
                parts: [1, 2, 3].map(partNumber => ({
                  partNumber,
                  url: `https://storage.test/upload?part=${partNumber}`,
                  expiresAt: '2999-01-01T00:00:00.000Z'
                }))
              }
            }))
        }
      }

      const run = () =>
        runOnRunner(loop, work(plane.journal, {}), port).pipe(
          Effect.provideService(HttpClient.HttpClient, recordingStorage(received)),
          Effect.provide(BunServices.layer)
        )

      expect(yield* run()).toBe('completed')
      expect(received).toEqual([
        { part: '1', body: '0123' },
        { part: '2', body: '4567' },
        { part: '3', body: '89' }
      ])
      expect(plane.writes.filter(write => write.kind.startsWith('run_file'))).toEqual([
        {
          kind: 'run_file',
          name: 'log',
          detail: {
            step: 'log',
            name: 'build.log',
            caption: 'The build',
            contentType: 'text/x-log',
            byteSize: 10,
            sha256: digestSha256('0123456789', 'hex')
          }
        },
        {
          kind: 'run_file_complete',
          detail: {
            fileId: 'run-file-1',
            parts: [1, 2, 3].map(partNumber => ({ partNumber, etag: `"etag-${partNumber}"` }))
          }
        }
      ])

      received.length = 0
      plane.writes.length = 0

      expect(yield* run()).toBe('completed')
      expect(received).toEqual([])
      expect(plane.writes.map(write => write.kind)).toEqual(['finish'])
    }).pipe(Effect.scoped)
  )

  it.effect('fails the Step with the reason when Kitman refuses to keep the file', () =>
    Effect.gen(function* () {
      const loop = keeping(yield* written('result.json', '{}'))
      const plane = controlPlane()
      const refused = new RunFileRefused({ reason: 'type' })

      expect(
        yield* runProgram(loop, work(plane.journal, {}), {
          ...plane.port,
          capabilities: { ...plane.port.capabilities, createRunFile: () => Effect.fail(refused) }
        })
      ).toBe('completed')
      expect(plane.writes.at(-1)).toEqual({
        kind: 'finish',
        detail: { status: 'completed', output: refused.message }
      })
    }).pipe(Effect.scoped)
  )
})

describe('waitFor', () => {
  it.effect('asks Kitman to watch for the Event once and resumes with the Event Kitman matched', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      expect(yield* runProgram(deployWatcher, work(plane.journal, {}, []), plane.port)).toBe('suspended')
      expect(plane.writes).toEqual([
        {
          kind: 'event_wait',
          name: 'deployed',
          detail: {
            event: 'deploy.finished',
            filter: { environment: ['staging', 'production'] },
            timeoutMillis: 1_800_000
          }
        },
        { kind: 'activity', name: 'wait_for/deployed/1' },
        { kind: 'suspend' }
      ])

      plane.resolve('wait_for/deployed', { type: 'deploy.finished', payload: { environment: 'production' } })
      plane.writes.length = 0
      expect(yield* runProgram(deployWatcher, work(plane.journal, {}, []), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        { kind: 'finish', detail: { status: 'completed', output: { environment: 'production' } } }
      ])
    })
  )

  it.effect('fails as wait timed out when Kitman fires its timeout first', () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      yield* runProgram(deployWatcher, work(plane.journal, {}, []), plane.port)
      plane.fail('wait_for/deployed', JournalWaitTimedOut.make({ step: 'deployed', event: 'deploy.finished' }))
      plane.writes.length = 0

      expect(yield* runProgram(deployWatcher, work(plane.journal, {}, []), plane.port)).toBe('failed')
      expect(plane.writes).toEqual([
        { kind: 'finish', detail: { status: 'failed', failureSummary: expect.stringContaining('WaitTimedOut') } }
      ])
    })
  )
})

const builder = defineLoop({
  id: 'builder-test',
  title: 'Builder test',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ plan: Schema.String, greeting: Schema.String }),
  agents: { implementer: 'agent-implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'call'],
  run: () =>
    Effect.gen(function* () {
      const { plan } = yield* agentWork('draft', {
        agent: 'implementer',
        prompt: 'Draft a plan',
        output: Schema.Struct({ plan: Schema.String })
      })

      yield* artifact('plan', { kind: 'plan', title: 'Plan', text: plan })
      const { greeting } = yield* call('greet', hello, { name: plan })

      return { plan, greeting }
    })
})
