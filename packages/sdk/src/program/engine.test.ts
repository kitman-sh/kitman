import type { Mutable } from 'effect/Types'
import { describe, expect, expectTypeOf, it } from '@effect/vitest'
import {
  decodeJournalExit,
  journalEntryBytes,
  JournalStepFailed,
  JournalWaitTimedOut,
  journalFailure,
  journalSuccess,
  type OrchestrationWorkUnit,
  RunFileRefused,
  isRunTicketsPart,
  runGraph,
  RunVisitRecord,
  type RunFileRecord,
  type RunJournal,
  type RunVisit,
  withRunTickets
} from '@kitman/core'
import { ticketWaves } from '@kitman/core/plan-waves'
import { digestSha256 } from '@kitman/core/crypto'
import { TestFailure } from '@kitman/core/test-failure'
import { ApprovedCheck } from '@kitman/core/work-unit'
import * as RuntimeType from '@kitman/core/runtime-type'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import type { ProgramRpcClient } from '@kitman/live/rpc/runner-client'
import {
  agent,
  artifact,
  ask,
  call,
  callableLoops,
  comment,
  createTasks,
  CreateTasksResult,
  defineLoop,
  deliveryBase,
  file,
  first,
  integrationBranch,
  note,
  openQuestion,
  runContext,
  step,
  waitFor
} from '../loop'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Cause from 'effect/Cause'
import * as Exit from 'effect/Exit'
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
  rpcProgramPorts,
  runProgram as runOnRunner,
  uploadRunFile,
  type ProgramCapabilities,
  type ProgramJournal,
  type ProgramPorts
} from './engine'
import type { HostStepPayload } from './host-steps'

const implementer = agent('implementer')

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

  const hostEffect = (step: string, result: Schema.Json, detail?: Schema.Json) =>
    write({ kind: 'host_effect', name: step, ...(detail === undefined ? undefined : { detail }) }).pipe(
      Effect.as(result)
    )

  /** Kitman's answer to each host Step, as the control plane's handlers give it. */
  const hostStepDouble = ({ step, hostStep, request }: HostStepPayload): Effect.Effect<Schema.Json, Error> => {
    const asked = RuntimeType.isJsonObject(request) ? request : {}

    switch (hostStep) {
      case 'artifact':
        return write({ kind: 'artifact', name: step, detail: { title: asked.title ?? null } }).pipe(
          Effect.as({ artifactId: `artifact-${step}` })
        )
      case 'note':
        return write({
          kind: 'note',
          name: step,
          detail: {
            text: asked.text ?? null,
            ...(asked.artifactId === undefined ? undefined : { artifactId: asked.artifactId })
          }
        }).pipe(Effect.as(null))
      case 'comment':
        return hostEffect(step, null, { hostStep, request })
      case 'changeRequest':
        return hostEffect(
          step,
          { id: 'change-request-1', number: '1', url: 'test://change-requests/1' },
          { hostStep, request }
        )
      case 'writeBack':
        return hostEffect(step, null, { hostStep, request })
      case 'createTasks':
        return hostEffect(
          'tasks',
          {
            tasks: (Array.isArray(asked.tickets) ? asked.tickets : []).map(ticket => {
              const key = RuntimeType.isJsonObject(ticket) && RuntimeType.isString(ticket.key) ? ticket.key : ''

              return { key, taskId: `task-${key}` }
            })
          },
          asked.planReviewed === undefined ? undefined : { planReviewed: asked.planReviewed }
        )
      case 'alertTask':
        return hostEffect(step, { taskId: 'task-alert', created: true })
      case 'integrationBranch':
        return hostEffect('integration', {
          repoBindingId: RuntimeType.isString(asked.repoBindingId) ? asked.repoBindingId : 'repo',
          branch: 'integration',
          revision: 'head',
          created: false
        })
      case 'branch':
        return hostEffect(RuntimeType.isString(asked.branch) ? asked.branch : step, {
          repoBindingId: RuntimeType.isString(asked.repoBindingId) ? asked.repoBindingId : 'repo',
          branch: asked.branch ?? '',
          revision: 'head',
          created: true
        })
      case 'changeRequestBetween':
        return hostEffect(
          step,
          { status: 'open', id: 'change-request-1', number: '1', url: 'test://1', opened: true },
          { hostStep, request }
        )
      case 'transcripts':
        return hostEffect(step, { runs: [] })
      case 'pipelineStatus':
        return hostEffect(step, { head: 'head', status: 'none', source: 'forge', jobs: [] })
      case 'reportPipeline':
        return hostEffect(step, { head: 'head', status: 'success' })
      case 'reviewThreads':
        return hostEffect(step, { threads: [] })
      case 'openChangeRequests':
      case 'ownChangeRequests':
        return hostEffect(step, { changeRequests: [] })
      case 'propose':
        return hostEffect(step, { kind: asked.kind ?? 'memory', id: `proposal-${step}` })
      case 'projectActivity':
        return hostEffect(step, {
          project: { id: asked.projectId ?? '', name: asked.projectId ?? '' },
          runs: [],
          taskChanges: []
        })
      case 'draftUpdate':
        return hostEffect(step, { id: `draft-${step}` })
      case 'mergeChangeRequest':
        return hostEffect(step, { status: 'merged', revision: 'merged' })
      case 'closeChangeRequest':
        return hostEffect(step, { closed: true })
      case 'discardBranch':
        return hostEffect(step, { deleted: true })
      case 'approveChangeRequest':
        return hostEffect(step, { approved: true, reviewId: `review-${step}` })
      case 'rerunPipeline':
        return hostEffect(step, { head: 'head', pipelines: 1 })
      case 'release':
        return hostEffect(step, {
          tag: asked.tag ?? '',
          revision: 'released',
          url: `test://releases/${RuntimeType.isString(asked.tag) ? asked.tag : ''}`
        })
      case 'callableLoops':
        return hostEffect(step, { loops: [] })
      case 'recordDeploy':
        return hostEffect(step, {
          id: `deploy-${step}`,
          target: asked.target ?? '',
          tag: asked.tag ?? '',
          status: asked.status ?? '',
          deployedAt: '2026-01-01T00:00:00.000Z'
        })
      case 'deployTarget':
        return Effect.succeed({ target: asked.target ?? '' })
      default:
        return Effect.fail(new RunnerRpcError({ code: 'host_step_unknown', message: hostStep, status: 400 }))
    }
  }

  const capabilities: ProgramCapabilities = {
    putQuestion: question =>
      write({ kind: 'question', name: question.step, detail: question.options }).pipe(
        Effect.as({ questionId: `question-${question.step}` })
      ),
    putDecisionQuestion: ({ step, deferredName, decision }) =>
      write({ kind: 'decision', name: step, detail: { deferredName, decision } }).pipe(
        Effect.as({ questionId: `question-${step}`, runId: 'run-1' })
      ),
    startAgentStep: step =>
      write({ kind: 'agent_step', name: step.step, detail: { agentId: step.agentId, prompt: step.prompt } }).pipe(
        Effect.as({ stepAttemptId: `attempt-${step.step}` })
      ),
    startCapture: capture =>
      write({
        kind: 'capture',
        name: capture.step,
        detail: { surface: capture.surface.name, targets: capture.targets.map(({ id }) => id) }
      }).pipe(Effect.as({ stepAttemptId: `attempt-${capture.step}` })),
    startVerification: verification =>
      write({ kind: 'verification', name: verification.step, detail: verification.revision }).pipe(
        Effect.as({ verificationId: `verification-${verification.step}` })
      ),
    admitChild: child =>
      write({ kind: 'child', name: child.step, detail: { loop: child.loop, input: child.input } }).pipe(
        Effect.as({ runId: `run-${child.step}` })
      ),
    createRunFile: created =>
      write({ kind: 'run_file', name: created.step, detail: created }).pipe(
        Effect.as({ file: { ...runFileRecord, step: created.step, name: created.name } })
      ),
    runFileParts: request => write({ kind: 'run_file_parts', detail: request.partNumbers }).pipe(Effect.as([])),
    completeRunFile: completed =>
      write({ kind: 'run_file_complete', detail: completed }).pipe(Effect.as(runFileRecord)),
    runHostStep: payload => Effect.suspend(() => hostStepDouble(payload)),
    awaitEvent: wait =>
      write({
        kind: 'event_wait',
        name: wait.step,
        detail: { event: wait.event, filter: wait.filter, timeoutMillis: wait.timeoutMillis }
      }),
    claimResource: claim =>
      write({ kind: 'claim', name: claim.step, detail: { resource: claim.resource, action: claim.action } }),
    stopLaunches: stop => write({ kind: 'stop', name: stop.step, detail: stop.deferredNames })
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
      | 'putDecisionQuestion'
      | 'startVerification'
      | 'startAgentStep'
      | 'startCapture'
      | 'awaitEvent'
      | 'claimResource'
      | 'stopLaunches'
      | 'admitChild'
      | 'createRunFile'
      | 'runFileParts'
      | 'completeRunFile'
      | 'runHostStep'
    >()
    expectTypeOf<ProgramRpcClient>().not.toHaveProperty('claim')
    expectTypeOf<ProgramRpcClient>().toHaveProperty('recordActivity')
  })

  it.effect('send a child called by id alone to Kitman to check, and a typed one as it is', () =>
    Effect.gen(function* () {
      const sent: (readonly [string, object])[] = []

      const rpc: Pick<ProgramRpcClient, 'suspend' | 'admitChild' | 'admitChildById' | 'runHostStep'> = {
        suspend: () => Effect.void,
        admitChild: request => Effect.sync(() => sent.push(['AdmitChild', request])).pipe(Effect.as({ runId: 'c-1' })),
        admitChildById: request =>
          Effect.sync(() => sent.push(['AdmitChildById', request])).pipe(Effect.as({ runId: 'c-1' })),
        runHostStep: request => Effect.sync(() => sent.push(['RunHostStep', request])).pipe(Effect.as({ loops: [] }))
      }

      // SAFETY: an RPC double; building the ports and these calls reach only what it gives.
      const { capabilities } = rpcProgramPorts(rpc as ProgramRpcClient, work({ activities: {}, deferreds: {} }))
      const child = { step: 'run', loop: 'build', input: { taskId: 'KIT-1' }, deferredName: 'call/run' }

      yield* capabilities.admitChild({ ...child, byId: true })
      yield* capabilities.admitChild(child)
      yield* capabilities.runHostStep({ step: 'catalog', hostStep: 'callableLoops', request: { taskId: 'KIT-1' } })

      expect(sent).toEqual([
        ['AdmitChildById', expect.objectContaining({ loop: 'build', input: { taskId: 'KIT-1' } })],
        ['AdmitChild', expect.objectContaining({ loop: 'build' })],
        ['RunHostStep', expect.objectContaining({ hostStep: 'callableLoops', request: { taskId: 'KIT-1' } })]
      ])
    })
  )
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

  it.effect('asks and opens a decision through PutDecisionQuestion, and gives ask the option id chosen', () =>
    Effect.gen(function* () {
      const decision = {
        question: 'Merge it?',
        options: [
          { id: 'merge', label: 'Merge it', consequence: 'It lands.' },
          { id: 'wait', label: 'Wait', consequence: 'Nothing lands.' }
        ],
        recommendation: { option: 'merge', why: 'The checks pass.' },
        holds: ['task-1']
      } as const

      const deciding = defineLoop({
        id: 'deciding',
        title: 'Deciding',
        input: Schema.Struct({ name: Schema.String }),
        output: Schema.Struct({ opened: Schema.String, chosen: Schema.Literals(['merge', 'wait']) }),
        agents: {},
        checkout: 'none',
        capabilities: ['ask'],
        run: () =>
          Effect.gen(function* () {
            const { questionId } = yield* openQuestion('later', decision)

            return { opened: questionId, chosen: yield* ask('merge', decision) }
          })
      })

      const { question: _question, ...declared } = decision
      const plane = controlPlane()

      expect(yield* runProgram(deciding, work(plane.journal), plane.port)).toBe('suspended')
      expect(plane.writes.filter(({ kind }) => kind === 'decision' || kind === 'question')).toEqual([
        { kind: 'decision', name: 'later', detail: { deferredName: undefined, decision: declared } },
        { kind: 'decision', name: 'merge', detail: { deferredName: 'ask/merge', decision: declared } }
      ])

      plane.resolve('ask/merge', 'wait')
      plane.writes.length = 0
      expect(yield* runProgram(deciding, work(plane.journal), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        { kind: 'finish', detail: { status: 'completed', output: { opened: 'question-later', chosen: 'wait' } } }
      ])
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

  it.effect('completes a Run whose defined Step takes and gives more than a journal entry holds', () =>
    Effect.gen(function* () {
      const echo = step('echo', {
        payload: { said: Schema.String },
        success: Schema.String,
        run: ({ said }) => Effect.succeed(said)
      })

      const loop = defineLoop({
        ...hello,
        run: ({ name }) => Effect.map(echo({ said: name }), said => ({ greeting: String(said.length), proceed: 'yes' }))
      })

      const plane = controlPlane()

      expect(yield* runProgram(loop, work(plane.journal, { name: 'x'.repeat(300 * 1024) }), plane.port)).toBe(
        'completed'
      )
      expect(plane.writes).toEqual([
        { kind: 'activity', name: 'step/echo/1' },
        { kind: 'finish', detail: { status: 'completed', output: { greeting: '307200', proceed: 'yes' } } }
      ])
    })
  )

  class Told extends Schema.TaggedClass<Told>()('Told', { text: Schema.String }) {}

  const told = step('toldForJournal', {
    payload: { words: Schema.String },
    success: Told,
    run: ({ words }) =>
      Effect.gen(function* () {
        const { report } = yield* implementer('tell', {
          prompt: `Tell of ${words.length}`,
          output: Schema.Struct({ report: Schema.String })
        })

        return new Told({ text: report })
      })
  })

  const telling = defineLoop({
    id: 'telling-test',
    title: 'Telling test',
    input: Schema.Struct({ words: Schema.String }),
    output: Schema.Struct({ told: Schema.Int }),
    agents: { implementer: 'implementer' },
    checkout: 'none',
    capabilities: ['agent_work'],
    run: ({ words }) => Effect.map(told({ words }), ({ text }) => ({ told: text.length }))
  })

  const leftOut = expect.stringContaining('Left out')
  const cap = 256 * 1024

  it.effect.each([
    { of: 'a payload over the cap', words: 270_000, report: 10, kept: ['result'] },
    { of: 'a result that fits its own entry', words: 10, report: cap - 100, kept: ['payload'] },
    { of: 'a payload and a result that fit only apart', words: 140_000, report: 130_000, kept: ['result'] },
    { of: 'a payload over the cap beside a result at it', words: 300_000, report: cap - 100, kept: [] },
    { of: 'a payload and a result that fit', words: 10, report: 10, kept: ['payload', 'result'] }
  ])('completes a Run whose visit has $of, leaving out only what its entry cannot hold', ({ words, report, kept }) =>
    Effect.gen(function* () {
      const plane = controlPlane()
      const input = { words: 'w'.repeat(words) }
      const text = 'r'.repeat(report)

      expect(yield* runProgram(telling, work(plane.journal, input), plane.port)).toBe('suspended')
      plane.resolve('agent_work/toldForJournal/tell', { report: text })
      expect(yield* runProgram(telling, work(plane.journal, input), plane.port)).toBe('completed')

      expect(plane.writes.at(-1)).toEqual({
        kind: 'finish',
        detail: { status: 'completed', output: { told: report } }
      })

      const entry = plane.journal.activities['step/toldForJournal/1']

      expect(entry).toMatchObject({
        value: {
          payload: kept.includes('payload') ? input : leftOut,
          outcome: 'Told',
          result: kept.includes('result') ? { text } : leftOut
        }
      })
    })
  )

  class Labelled extends Schema.TaggedClass<Labelled>()('t'.repeat(cap + 8_000), {}) {}

  class Refused extends Schema.TaggedError<Refused>()('f'.repeat(cap + 8_000), {}) {}

  const labelled = step('labelledForJournal', {
    payload: { refuse: Schema.Boolean },
    success: Labelled,
    error: Refused,
    run: ({ refuse }) => (refuse ? Effect.fail(new Refused({})) : Effect.succeed(new Labelled({})))
  })

  const labelling = defineLoop({
    id: 'labelling-test',
    title: 'Labelling test',
    input: Schema.Struct({ refuse: Schema.Boolean }),
    output: Schema.Struct({ ended: Schema.String }),
    agents: {},
    checkout: 'none',
    capabilities: [],
    run: ({ refuse }) =>
      Effect.match(labelled({ refuse }), {
        onSuccess: ({ _tag }) => ({ ended: `succeeded ${_tag.length}` }),
        onFailure: error => ({ ended: `caught ${error._tag.length}` })
      })
  })

  it.effect.each([
    { of: 'result', refuse: false, ended: `succeeded ${cap + 8_000}` },
    { of: 'error', refuse: true, ended: `caught ${cap + 8_000}` }
  ])("keeps a visit's exit when the tag of its $of is larger than its entry", ({ of, refuse, ended }) =>
    Effect.gen(function* () {
      const plane = controlPlane()

      yield* runProgram(labelling, work(plane.journal, { refuse }), plane.port)

      expect(plane.writes.at(-1)).toEqual({ kind: 'finish', detail: { status: 'completed', output: { ended } } })
      expect(plane.journal.activities['step/labelledForJournal/1']).toMatchObject({
        value: { payload: { refuse }, outcome: leftOut, [of]: leftOut }
      })
    })
  )

  const PlannedTicket = Schema.Struct({
    key: Schema.String,
    title: Schema.String,
    body: Schema.String,
    acceptanceCriteria: Schema.Array(Schema.String),
    blockedBy: Schema.Array(Schema.String)
  })

  const FiledAs = Schema.TaggedStruct('Filed', { tasks: Schema.Array(Schema.String) })

  const Skipped = Schema.TaggedStruct('Skipped', { reason: Schema.String, failed: Schema.optionalKey(Schema.Boolean) })

  const Chose = Schema.Union([Schema.TaggedStruct('FileAsTasks', {}), Schema.TaggedStruct('ImplementNow', {})])

  const chosen = step('chosen', {
    payload: {
      title: Schema.String,
      filed: Schema.Boolean,
      implement: Schema.Boolean,
      tickets: Schema.optionalKey(Schema.Array(PlannedTicket))
    },
    success: Chose,
    run: ({ implement }) => Effect.succeed(implement ? Chose.members[1].make({}) : Chose.members[0].make({}))
  })

  const filed = step('filed', {
    payload: { tickets: Schema.Array(PlannedTicket), revision: Schema.Int },
    success: FiledAs,
    run: ({ tickets }) => Effect.succeed(FiledAs.make({ tasks: tickets.map(ticket => ticket.body) }))
  })

  const skippedAs = (name: 'ticketBuilt' | 'retried') =>
    step(name, {
      payload: { key: Schema.String, reason: Schema.String, failed: Schema.Boolean },
      success: Skipped,
      key: ({ key }) => key,
      run: ({ reason, failed }) => Effect.succeed(Skipped.make({ reason, ...(failed ? { failed } : undefined) }))
    })

  const ticketBuilt = skippedAs('ticketBuilt')
  const retried = skippedAs('retried')

  const planning = defineLoop({
    id: 'planning-test',
    title: 'Planning test',
    input: Schema.Struct({
      filler: Schema.Int,
      titles: Schema.Int,
      implement: Schema.Boolean,
      longKey: Schema.optionalKey(Schema.Boolean)
    }),
    output: Schema.Struct({}),
    agents: {},
    checkout: 'none',
    capabilities: [],
    run: ({ filler, titles, implement, longKey = false }) =>
      Effect.gen(function* () {
        const text = 'x'.repeat(filler)

        const ticket = (key: string, ...blockedBy: string[]) => ({
          key,
          title: `Build ${key}${'\u{1F9EA}'.repeat(titles)}`,
          body: text,
          acceptanceCriteria: [],
          blockedBy
        })

        yield* chosen({ title: 'First', filed: false, implement: false })
        yield* filed({ tickets: [{ ...ticket('dropped'), title: 'Dropped', body: '' }], revision: 1 })
        yield* chosen({
          title: text,
          filed: false,
          implement: true,
          ...(longKey ? { tickets: [ticket('k'.repeat(filler))] } : undefined)
        })

        if (!implement) return {}

        yield* filed({ tickets: [ticket('api'), ticket('cli'), ticket('web', 'api')], revision: 2 })
        yield* ticketBuilt({ key: 'api', reason: text, failed: true })
        yield* ticketBuilt({ key: 'cli', reason: text, failed: false })
        yield* retried({ key: 'web', reason: text, failed: true })

        return {}
      })
  })

  const drawn = (journal: RunJournal) =>
    Effect.gen(function* () {
      const records: RunVisit[] = []
      const parts = new Map<string, string>()

      for (const [key, exit] of Object.entries(journal.activities)) {
        const name = key.slice(0, -'/1'.length)
        const ended = yield* decodeJournalExit(exit)
        const value = Exit.isSuccess(ended) ? ended.value : undefined

        if (isRunTicketsPart(name)) parts.set(name, RuntimeType.isString(value) ? value : '')
        else if (name.startsWith('step/'))
          records.push({
            ...(yield* Schema.decodeUnknownEffect(RunVisitRecord)(value)),
            name: name.slice('step/'.length),
            at: '2026-11-25T00:00:00.000Z'
          })
      }

      const visits = records.map(visit => withRunTickets(visit, parts))

      return runGraph({ status: 'running', output: null }, [], [], visits).waves
    })

  it.effect.each([
    { of: 'entries that fit', filler: 10, titles: 0 },
    { of: 'entries over the cap', filler: 270_000, titles: 0 },
    { of: 'entries over the cap, titles too', filler: 270_000, titles: 70_000 }
  ])('draws the waves of a Run that implements tickets from $of', ({ filler, titles }) =>
    Effect.gen(function* () {
      const plane = controlPlane()

      yield* runProgram(planning, work(plane.journal, { filler, titles, implement: true }), plane.port)

      expect(plane.writes.at(-1)).toMatchObject({ kind: 'finish', detail: { status: 'completed' } })
      expect(yield* drawn(plane.journal)).toMatchObject([
        [
          { key: 'api', title: expect.stringMatching(/^Build api/u), outcome: 'failed' },
          { key: 'cli', title: expect.stringMatching(/^Build cli/u), outcome: 'skipped' }
        ],
        [{ key: 'web', title: expect.stringMatching(/^Build web/u), outcome: 'failed' }]
      ])
    })
  )

  it.effect.each([
    { of: 'a long title', longKey: false },
    { of: 'a ticket key that does not fit either', longKey: true }
  ])('draws no earlier tickets once a revision not yet filed is chosen, whose entry has $of', ({ longKey }) =>
    Effect.gen(function* () {
      const plane = controlPlane()
      const input = { filler: 270_000, titles: 0, implement: false, longKey }

      yield* runProgram(planning, work(plane.journal, input), plane.port)

      expect(yield* drawn(plane.journal)).toBeUndefined()
    })
  )

  const plannedTicket = (key: string, more: Partial<typeof PlannedTicket.Type> = {}): typeof PlannedTicket.Type => ({
    key,
    title: key,
    body: '',
    acceptanceCriteria: [],
    blockedBy: [],
    ...more
  })

  const numbered = (count: number, of: (key: string, index: number) => typeof PlannedTicket.Type) =>
    Array.from({ length: count }, (_, index) => of(`t${index}`, index))

  const planBytes = (tickets: readonly (typeof PlannedTicket.Type)[]) =>
    journalEntryBytes(journalSuccess({ title: '', spec: '', outOfScope: [], afterMerge: [], tickets }))

  /** Tickets whose last body or key makes the planner's own entry exactly as large as the journal allows. */
  const atCap = (tickets: readonly (typeof PlannedTicket.Type)[], padded: 'body' | 'key') => {
    const pad = 'p'.repeat(cap - planBytes(tickets))

    return tickets.map((ticket, index) =>
      index === tickets.length - 1 ? { ...ticket, [padded]: `${ticket[padded]}${pad}` } : ticket
    )
  }

  const filedWhole = step('filed', {
    payload: { tickets: Schema.Array(PlannedTicket), tasks: Schema.Array(Schema.String), echoes: Schema.Boolean },
    success: Schema.TaggedStruct('Filed', {
      tasks: Schema.Array(Schema.String),
      tickets: Schema.optionalKey(Schema.Array(PlannedTicket))
    }),
    run: ({ tickets, tasks, echoes }) =>
      Effect.succeed({ _tag: 'Filed' as const, ...(echoes ? { tasks: [], tickets } : { tasks }) })
  })

  const filing = defineLoop({
    id: 'filing-test',
    title: 'Filing test',
    input: Schema.Struct(filedWhole.payloadSchema.fields),
    output: Schema.Struct({}),
    agents: {},
    checkout: 'none',
    capabilities: [],
    run: payload =>
      Effect.gen(function* () {
        yield* chosen({ title: 'Plan', filed: false, implement: true })
        yield* filedWhole(payload)

        return {}
      })
  })

  const blockers = numbered(40, key => plannedTicket(key))
  const blockerKeys = blockers.map(ticket => ticket.key)

  it.effect.each([
    {
      of: 'nothing but keys',
      tickets: atCap(
        numbered(3_000, key => plannedTicket(key, { title: '' })),
        'key'
      )
    },
    {
      of: 'titles',
      tickets: atCap(
        numbered(1_000, key => plannedTicket(key, { title: `${key} ${'t'.repeat(150)}` })),
        'key'
      )
    },
    { of: 'a body', tickets: atCap([...blockers, plannedTicket('last', { blockedBy: blockerKeys })], 'body') },
    { of: 'one key', tickets: atCap([plannedTicket('first'), plannedTicket('last')], 'key') },
    {
      of: 'blockers named again and again',
      tickets: atCap(
        [...blockers, plannedTicket('last', { blockedBy: Array.from({ length: 1_070 }, () => blockerKeys).flat() })],
        'body'
      )
    }
  ])('draws the waves of a filing made of $of, whose plan just fits its own entry', ({ tickets }) =>
    Effect.gen(function* () {
      for (const echoes of [false, true]) {
        const plane = controlPlane()

        yield* runProgram(
          filing,
          work(plane.journal, { tickets, tasks: tickets.map((_, index) => `task-${index}`.padEnd(100)), echoes }),
          plane.port
        )

        expect(plane.writes.at(-1)).toMatchObject({ kind: 'finish', detail: { status: 'completed' } })
        expect(yield* drawn(plane.journal)).toEqual(
          ticketWaves(tickets).waves.map(wave => wave.map(({ key }) => expect.objectContaining({ key })))
        )
      }
    })
  )

  const dense = numbered(1_000, (key, index) =>
    plannedTicket(key, {
      title: `${key} "${'\u{1F9EA}'.repeat(50)}\n`,
      blockedBy: index < 500 ? [] : Array.from({ length: 500 }, (_, blocker) => `t${blocker}`)
    })
  )

  it.effect.each([
    { of: 'blockers', tickets: dense },
    {
      of: 'keys',
      tickets: [plannedTicket('k'.repeat(cap)), plannedTicket('last', { blockedBy: ['k'.repeat(cap)] })]
    }
  ])('draws the waves of a filing whose $of alone are over the cap, after a replay too', ({ tickets }) =>
    Effect.gen(function* () {
      const plane = controlPlane()
      const filings = work(plane.journal, { tickets, tasks: [], echoes: false })

      const waves = ticketWaves(tickets).waves.map(wave =>
        wave.map(({ key, title }) => expect.objectContaining({ key, title }))
      )

      yield* runProgram(filing, filings, plane.port)

      expect(plane.writes.at(-1)).toMatchObject({ kind: 'finish', detail: { status: 'completed' } })
      expect(yield* drawn(plane.journal)).toEqual(waves)

      const recorded = structuredClone(plane.journal)

      yield* runProgram(filing, work(plane.journal, { tickets, tasks: [], echoes: false }), plane.port)

      expect(plane.journal).toEqual(recorded)
      expect(yield* drawn(plane.journal)).toEqual(waves)
    })
  )

  it.effect('draws nothing of a filing whose tickets the journal holds only a part of', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      yield* runProgram(filing, work(plane.journal, { tickets: dense, tasks: [], echoes: false }), plane.port)

      const last = Object.keys(plane.journal.activities).findLast(isRunTicketsPart) ?? ''
      const { [last]: _, ...activities } = plane.journal.activities

      expect(Object.keys(activities).length).toBe(Object.keys(plane.journal.activities).length - 1)
      expect(yield* drawn({ ...plane.journal, activities })).toBeUndefined()
    })
  )

  const contextual = defineLoop({
    id: 'contextual-test',
    title: 'Contextual test',
    input: Schema.Struct({}),
    output: Schema.Struct({ task: Schema.String, release: Schema.String }),
    agents: {},
    checkout: 'none',
    capabilities: [],
    run: () =>
      Effect.gen(function* () {
        const { task, releaseTrigger } = yield* runContext

        return { task: task?.title ?? 'none', release: `${releaseTrigger.trigger}/${releaseTrigger.layer}` }
      })
  })

  it.effect('gives the program the context its Work Unit carries', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      const contextualWork = {
        ...work(plane.journal, {}),
        context: {
          task: { id: 'task-1', key: 'KIT-1', title: 'Read the context', type: { id: 'type-1', name: 'Feature' } },
          branch: 'kitman/KIT-1/run-1',
          startedBy: { kind: 'person' as const, userId: 'user-1', attended: true },
          releaseTrigger: { trigger: 'milestone' as const, layer: 'mission' as const }
        }
      }

      expect(yield* runProgram(contextual, contextualWork, plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        {
          kind: 'finish',
          detail: { status: 'completed', output: { task: 'Read the context', release: 'milestone/mission' } }
        }
      ])
    })
  )

  it.effect('fails a program that reads the context of a Run admitted without one, naming the field', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      expect(yield* runProgram(contextual, work(plane.journal, {}), plane.port)).toBe('failed')
      expect(plane.writes).toEqual([
        {
          kind: 'finish',
          detail: {
            status: 'failed',
            failureSummary: expect.stringContaining('admitted without a context, so it has no "task"')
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

  it.effect('fails the Step instead of replaying when Kitman answers 409 cursor_expired', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        requested(
          'similar',
          Effect.fail(
            new RunnerRpcError({
              code: 'cursor_expired',
              message: 'The similar continuation cursor has expired',
              status: 409
            })
          )
        )
      )

      expect({ tag: error._tag, step: error.step, code: error.code }).toEqual({
        tag: 'StepFailed',
        step: 'similar',
        code: 'cursor_expired'
      })
    })
  )

  it.effect("asks for a Task's Loops and marks a child called by id, so Kitman checks it", () =>
    Effect.gen(function* () {
      const asked: HostStepPayload[] = []
      const admitted: Parameters<ProgramCapabilities['admitChild']>[0][] = []

      const router = defineLoop({
        id: 'router-test',
        title: 'Router test',
        input: Schema.Struct({}),
        output: Schema.Json,
        agents: {},
        checkout: 'none',
        capabilities: ['call'],
        run: () =>
          Effect.gen(function* () {
            yield* callableLoops('catalog', { taskId: 'KIT-1' })

            return yield* call('picked', { id: 'build' }, { taskId: 'KIT-1' })
          })
      })

      const plane = controlPlane()

      const port = {
        ...plane.port,
        capabilities: {
          ...plane.port.capabilities,
          runHostStep: (payload: HostStepPayload) =>
            Effect.sync(() => asked.push(payload)).pipe(Effect.as({ loops: [] })),
          admitChild: (child: (typeof admitted)[number]) =>
            Effect.sync(() => admitted.push(child)).pipe(Effect.as({ runId: `run-${child.step}` }))
        }
      }

      expect(yield* runProgram(router, work(plane.journal, {}), port)).toBe('suspended')
      expect(asked).toEqual([{ step: 'catalog', hostStep: 'callableLoops', request: { taskId: 'KIT-1' } }])
      expect(admitted).toEqual([expect.objectContaining({ step: 'picked', loop: 'build', byId: true })])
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

  it.effect('sends an Output that does not decode back once, then fails the Step as Output invalid', () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      yield* runProgram(builder, work(plane.journal), plane.port)
      plane.resolve('agent_work/draft', { plan: 42 })
      plane.writes.length = 0

      expect(yield* runProgram(builder, work(plane.journal), plane.port)).toBe('suspended')
      expect(plane.writes).toEqual([
        {
          kind: 'agent_step',
          name: 'draft',
          detail: { agentId: 'agent-implementer', prompt: expect.stringContaining('Your last Output was refused') }
        },
        { kind: 'activity', name: 'agent_work#2/draft/1' },
        { kind: 'suspend' }
      ])

      plane.resolve('agent_work#2/draft', { plan: 42 })
      plane.writes.length = 0

      expect(yield* runProgram(builder, work(plane.journal), plane.port)).toBe('failed')
      expect(plane.writes).toEqual([
        { kind: 'activity', name: 'output_invalid/agent_work#2/draft/1' },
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

const integrates = defineLoop({
  id: 'integrates-test',
  title: 'Integrates test',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: ['create_branch'],
  run: () => Effect.as(integrationBranch('base', {}), {})
})

const startsFromBase = defineLoop({
  id: 'base-test',
  title: 'Base test',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: ['change_request'],
  run: () => Effect.as(deliveryBase('base'), {})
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
            runHostStep: request =>
              Effect.suspend(() =>
                ++asks <= 2
                  ? Effect.fail(
                      new RunnerRpcError({
                        code: 'effect_unconfirmed',
                        message: 'Kitman could not confirm the post_comment on ChangeRequest "cr-123"',
                        status: 503
                      })
                    )
                  : plane.port.capabilities.runHostStep(request)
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
          runHostStep: () =>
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

  it.effect.each([
    ['its work', startsFromBase],
    ['its integration branch', integrates]
  ] as const)('waits a week, not three hours, for the branch %s starts from', ([, loop]) =>
    Effect.gen(function* () {
      const plane = controlPlane()

      const port: ProgramPorts = {
        ...plane.port,
        capabilities: {
          ...plane.port.capabilities,
          runHostStep: () =>
            Effect.fail(
              new RunnerRpcError({
                code: 'effect_unconfirmed',
                message: 'integration/inbox is behind main, so work waits until Kitman has taken it in',
                status: 503
              })
            )
        }
      }

      const replay = () => runProgram(loop, work(structuredClone(plane.journal), {}, [...loop.capabilities]), port)

      const waits = () => plane.writes.flatMap(entry => (entry.kind === 'clock' ? [Number(entry.detail)] : []))
      let outcome = yield* replay()

      while (outcome === 'suspended') {
        plane.resolve(`DurableClock/base/unconfirmed/${waits().length}`, null)
        outcome = yield* replay()
      }

      const waited = waits().reduce((total, millis) => total + millis, 0)

      expect(outcome).toBe('failed')
      expect(Math.max(...waits())).toBe(30 * 60_000)
      expect(Math.floor(waited / (24 * 60 * 60_000))).toBe(7)
    })
  )

  it.effect('fails the Step at once when Kitman refuses the effect itself', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      const port: ProgramPorts = {
        ...plane.port,
        capabilities: {
          ...plane.port.capabilities,
          runHostStep: () =>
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
          detail: { hostStep: 'comment', request: { changeRequestId: 'cr-123', body: 'No findings.' } }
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
      // An archive is stored as made, so its parts are its own bytes.
      const loop = keeping(yield* written('build.tar', '0123456789'))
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
            name: 'build.tar',
            caption: 'The build',
            contentType: 'application/x-tar',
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

/** A turbo check log as Kitman's checks write it: coloured, column-padded prefixes and the same warnings again and again. */
const turboCheckLog = (lines: number) => {
  const tasks = ['@kitman/web:test', '@kitman/api:test', '@kitman/application:test', '@kitman/sdk:typecheck']

  const messages = [
    '[Vue warn]: Failed to resolve component: UButton',
    'WARN runner_transcript_unsent {"attempt":"attempt-1","bytes":4096}',
    ' ✓ src/run-files.test.ts (12 tests) 41ms',
    ' ✓ src/storage-settings.test.ts (8 tests) 17ms'
  ]

  return Array.from({ length: lines }, (_, index) => {
    const task = tasks[index % tasks.length] ?? ''

    return `\u001b[36m${task.padEnd(48)} > ${'test'.padEnd(24)}|\u001b[0m ${messages[index % messages.length]} ${index % 48}`
  }).join('\n')
}

describe('uploadRunFile', () => {
  it.effect('stores a check log at least 10x smaller than its raw bytes', () =>
    Effect.gen(function* () {
      const log = turboCheckLog(20_000)
      const path = yield* written('platform-quality.log', log)
      const plane = controlPlane()
      const stored: number[] = []

      const storage = HttpClient.make(request =>
        Effect.sync(() => {
          stored.push(Predicate.isTagged(request.body, 'Uint8Array') ? request.body.body.byteLength : 0)

          return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: '"etag"' } }))
        })
      )

      yield* uploadRunFile(
        {
          ...plane.port.capabilities,
          createRunFile: created =>
            Effect.map(plane.port.capabilities.createRunFile(created), ({ file: slotted }) => ({
              file: { ...slotted, status: 'uploading' as const },
              upload: {
                kind: 'single' as const,
                url: 'https://storage.test/upload',
                expiresAt: '2999-01-01T00:00:00.000Z'
              }
            }))
        },
        { step: 'platform-quality', name: 'platform-quality.log', path }
      ).pipe(Effect.provideService(HttpClient.HttpClient, storage), Effect.provide(BunServices.layer))

      const rawBytes = new TextEncoder().encode(log).byteLength
      const storedBytes = stored.reduce((total, bytes) => total + bytes, 0)

      expect(storedBytes).toBeGreaterThan(0)
      expect(storedBytes * 10).toBeLessThanOrEqual(rawBytes)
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

const sideBySide = defineLoop({
  id: 'side-by-side-test',
  title: 'Side by side test',
  input: Schema.Struct({}),
  output: Schema.String,
  agents: { drafter: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'call'],
  run: () =>
    Effect.gen(function* () {
      const [checked, reviewed] = yield* Effect.all(
        [
          Effect.result(
            agent('drafter')('check', { prompt: 'Check it', output: Schema.Struct({ ok: Schema.Boolean }) })
          ),
          Effect.gen(function* () {
            yield* note('told', { text: 'Reviewing' })

            return yield* call('review', hello, { name: 'Ada' })
          })
        ],
        { concurrency: 'unbounded' }
      )

      return `${checked._tag}, ${reviewed.greeting}`
    })
})

describe('Steps side by side', () => {
  it.effect('take every Step they can before the program suspends, though one waits from the start', () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      const granted = ['agent_work', 'call']
      const launched = () => plane.writes.flatMap(({ kind }) => (kind === 'activity' ? [] : [kind]))

      expect(yield* runProgram(sideBySide, work(plane.journal, {}, granted), plane.port)).toBe('suspended')
      expect(launched()).toEqual(['agent_step', 'note', 'child', 'suspend'])

      plane.fail('agent_work/check', JournalStepFailed.make({ step: 'check', reason: 'It broke' }))
      plane.writes.length = 0
      expect(yield* runProgram(sideBySide, work(plane.journal, {}, granted), plane.port)).toBe('suspended')
      expect(launched()).toEqual(['suspend'])

      plane.resolve('call/review', { greeting: 'Hello, Ada', proceed: 'yes' })
      plane.writes.length = 0
      expect(yield* runProgram(sideBySide, work(plane.journal, {}, granted), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([{ kind: 'finish', detail: { status: 'completed', output: 'Failure, Hello, Ada' } }])
    })
  )
})

const ticketMerged = step('ticketMerged', {
  payload: { ticket: Schema.String },
  success: Schema.String,
  key: ({ ticket }) => ticket,
  run: ({ ticket }) => Effect.as(note('merged', { text: `Merged ${ticket}` }), ticket)
})

const ticketBuilt = step('ticketBuilt', {
  payload: { ticket: Schema.String },
  success: Schema.String,
  key: ({ ticket }) => ticket,
  run: ({ ticket }) =>
    Effect.gen(function* () {
      yield* call('build', hello, { name: ticket })

      return yield* ticketMerged({ ticket })
    })
})

const wave = defineLoop({
  id: 'wave-test',
  title: 'Wave test',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.String),
  agents: {},
  checkout: 'none',
  capabilities: ['call'],
  run: () => Effect.forEach(['a', 'b', 'c'], ticket => ticketBuilt({ ticket }), { concurrency: 'unbounded' })
})

describe('Child Runs side by side', () => {
  it.effect.each(['a', 'b', 'c'])(
    'let the parent go on with what follows %s as soon as it ends, while the others run',
    ended =>
      Effect.gen(function* () {
        const plane = controlPlane()
        const execute = () => runProgram(wave, work(plane.journal, {}), plane.port)
        const notes = () => plane.writes.filter(write => write.kind === 'note').map(write => write.name)

        expect(yield* execute()).toBe('suspended')
        const calls = plane.writes.flatMap(write => (write.kind === 'child' ? [write.name ?? ''] : []))
        expect(calls).toHaveLength(3)
        expect(notes()).toEqual([])

        const callOf = (ticket: string) => calls.find(name => name.includes(`[${ticket}]`)) ?? ''

        plane.resolve(`call/${callOf(ended)}`, { greeting: `Hello, ${ended}`, proceed: 'yes' })
        plane.writes.length = 0
        expect(yield* execute()).toBe('suspended')
        expect(notes()).toEqual([expect.stringContaining(`[${ended}]`)])

        for (const ticket of ['a', 'b', 'c'])
          plane.resolve(`call/${callOf(ticket)}`, { greeting: `Hello, ${ticket}`, proceed: 'yes' })
        plane.writes.length = 0
        expect(yield* execute()).toBe('completed')
        expect(notes()).toHaveLength(2)
      })
  )
})

const gateOf = (order: readonly ('built' | 'approved')[]) => {
  const entries = {
    built: call('built', hello, { name: 'Ada' }),
    approved: waitFor('approved', { event: 'change_request.approval', timeout: '1 day' })
  }

  return defineLoop({
    id: 'gate-test',
    title: 'Gate test',
    input: Schema.Struct({}),
    output: Schema.String,
    agents: {},
    checkout: 'none',
    capabilities: ['call'],
    run: () =>
      Effect.map(first('gate', Object.fromEntries(order.map(entry => [entry, entries[entry]]))), won => won._tag)
  })
}

const gate = gateOf(['built', 'approved'])

describe('first', () => {
  it.effect('suspends on every entry, then journals the one that settled first and stops the rest', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      expect(yield* runProgram(gate, work(plane.journal, {}), plane.port)).toBe('suspended')
      expect(plane.writes.map(write => write.kind)).toEqual(['child', 'activity', 'event_wait', 'activity', 'suspend'])

      plane.resolve('wait_for/approved', { type: 'change_request.approval', payload: {} })
      plane.writes.length = 0
      expect(yield* runProgram(gate, work(plane.journal, {}), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        { kind: 'deferred', name: 'first/gate' },
        { kind: 'stop', name: 'gate', detail: ['call/built'] },
        { kind: 'activity', name: 'stop/gate/1' },
        { kind: 'finish', detail: { status: 'completed', output: 'approved' } }
      ])

      plane.resolve('call/built', { greeting: 'Hello, Ada', proceed: 'yes' })
      plane.writes.length = 0
      expect(yield* runProgram(gate, work(plane.journal, {}), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([{ kind: 'finish', detail: { status: 'completed', output: 'approved' } }])
    })
  )

  it.effect('stops a losing entry listed after the winner, which launched in an earlier execution', () =>
    Effect.gen(function* () {
      const plane = controlPlane()
      const approvedFirst = gateOf(['approved', 'built'])

      expect(yield* runProgram(approvedFirst, work(plane.journal, {}), plane.port)).toBe('suspended')
      expect(plane.writes.map(write => write.kind)).toEqual(['event_wait', 'activity', 'child', 'activity', 'suspend'])

      plane.resolve('wait_for/approved', { type: 'change_request.approval', payload: {} })
      plane.writes.length = 0
      expect(yield* runProgram(approvedFirst, work(plane.journal, {}), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        { kind: 'deferred', name: 'first/gate' },
        { kind: 'stop', name: 'gate', detail: ['call/built'] },
        { kind: 'activity', name: 'stop/gate/1' },
        { kind: 'finish', detail: { status: 'completed', output: 'approved' } }
      ])
    })
  )

  it.effect.each(['an earlier execution', 'the same execution'])(
    'takes the same Step names on replay of a first inside a losing entry of another, the inner settled in %s',
    settledIn =>
      Effect.gen(function* () {
        const plane = controlPlane()

        const nested = defineLoop({
          id: 'nested-first-test',
          title: 'Nested first test',
          input: Schema.Struct({}),
          output: Schema.String,
          agents: {},
          checkout: 'none',
          capabilities: ['call'],
          run: () =>
            Effect.gen(function* () {
              const won = yield* first('outer', {
                inner: Effect.andThen(
                  first(
                    'inner',
                    {
                      built: call('built', hello, { name: 'Ada' }),
                      answered: waitFor('answered', { event: 'change_request.comment', timeout: '1 day' })
                    },
                    { keep: ['built'] }
                  ),
                  waitFor('more', { event: 'change_request.pipeline', timeout: '1 day' })
                ),
                approved: waitFor('approved', { event: 'change_request.approval', timeout: '1 day' })
              })

              const built = yield* Effect.exit(call('built', hello, { name: 'Ada' }))

              return `${won._tag} ${Exit.isSuccess(built) ? built.value.greeting : String(Cause.squash(built.cause))}`
            })
        })

        const execute = () => runProgram(nested, work(plane.journal, {}), plane.port)

        expect(yield* execute()).toBe('suspended')
        plane.resolve('wait_for/answered', { type: 'change_request.comment', payload: {} })

        if (settledIn === 'an earlier execution') expect(yield* execute()).toBe('suspended')
        plane.resolve('wait_for/approved', { type: 'change_request.approval', payload: {} })
        plane.writes.length = 0
        expect(yield* execute()).toBe('suspended')
        expect(plane.writes.filter(write => write.kind === 'stop')).toEqual([
          { kind: 'stop', name: 'outer', detail: ['call/built', 'wait_for/answered', 'wait_for/more'] }
        ])

        plane.resolve('call/built', { greeting: 'Hello, Ada', proceed: 'yes' })
        plane.writes.length = 0
        expect(yield* execute()).toBe('completed')
        expect(plane.writes).toEqual([
          { kind: 'finish', detail: { status: 'completed', output: 'approved Hello, Ada' } }
        ])
        plane.writes.length = 0
        expect(yield* execute()).toBe('completed')
        expect(plane.writes).toEqual([
          { kind: 'finish', detail: { status: 'completed', output: 'approved Hello, Ada' } }
        ])
      })
  )

  it.effect('makes no new launch for a losing entry it runs after the winner settled, and still stops it', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      const settledFirst = defineLoop({
        id: 'settled-first-test',
        title: 'Settled first test',
        input: Schema.Struct({}),
        output: Schema.String,
        agents: {},
        checkout: 'none',
        capabilities: ['call'],
        run: () =>
          Effect.map(
            first('gate', { ready: Effect.succeed('ready'), built: call('built', hello, { name: 'Ada' }) }),
            won => won._tag
          )
      })

      expect(yield* runProgram(settledFirst, work(plane.journal, {}), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        { kind: 'deferred', name: 'first/gate' },
        { kind: 'stop', name: 'gate', detail: ['call/built'] },
        { kind: 'activity', name: 'stop/gate/1' },
        { kind: 'finish', detail: { status: 'completed', output: 'ready' } }
      ])
    })
  )

  it.effect('posts, notes and schedules nothing for a losing entry it runs after the winner settled', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      const quietLosers = defineLoop({
        id: 'quiet-losers-test',
        title: 'Quiet losers test',
        input: Schema.Struct({}),
        output: Schema.String,
        agents: {},
        checkout: 'none',
        capabilities: ['post_comment'],
        run: () =>
          Effect.map(
            first('gate', {
              ready: Effect.succeed('ready'),
              posted: comment('post', {
                changeRequestId: 'cr-123',
                body: 'No findings.'
              }),
              noted: note('summary', {
                text: 'It does.',
                artifactId: 'artifact-1'
              }),
              napped: DurableClock.sleep({
                name: 'nap',
                duration: '1 day',
                inMemoryThreshold: 0
              })
            }),
            won => won._tag
          )
      })

      expect(yield* runProgram(quietLosers, work(plane.journal, {}, ['post_comment']), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        { kind: 'deferred', name: 'first/gate' },
        { kind: 'finish', detail: { status: 'completed', output: 'ready' } }
      ])
    })
  )

  it.effect('posts nothing for a losing entry whose wait came in, once an earlier entry wins', () =>
    Effect.gen(function* () {
      const plane = controlPlane()

      const replied = defineLoop({
        id: 'replied-test',
        title: 'Replied test',
        input: Schema.Struct({}),
        output: Schema.String,
        agents: {},
        checkout: 'none',
        capabilities: ['post_comment'],
        run: () =>
          Effect.map(
            first('gate', {
              approved: waitFor('approved', {
                event: 'change_request.approval',
                timeout: '1 day'
              }),
              replied: Effect.andThen(
                waitFor('commented', {
                  event: 'change_request.comment',
                  timeout: '1 day'
                }),
                comment('reply', {
                  changeRequestId: 'cr-123',
                  body: 'Thanks.'
                })
              )
            }),
            won => won._tag
          )
      })

      expect(yield* runProgram(replied, work(plane.journal, {}, ['post_comment']), plane.port)).toBe('suspended')
      plane.resolve('wait_for/approved', {
        type: 'change_request.approval',
        payload: {}
      })
      plane.resolve('wait_for/commented', {
        type: 'change_request.comment',
        payload: {}
      })
      plane.writes.length = 0
      expect(yield* runProgram(replied, work(plane.journal, {}, ['post_comment']), plane.port)).toBe('completed')
      expect(plane.writes).toEqual([
        { kind: 'deferred', name: 'first/gate' },
        { kind: 'stop', name: 'gate', detail: ['wait_for/commented'] },
        { kind: 'activity', name: 'stop/gate/1' },
        {
          kind: 'finish',
          detail: { status: 'completed', output: 'approved' }
        }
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
      const { plan } = yield* implementer('draft', {
        prompt: 'Draft a plan',
        output: Schema.Struct({ plan: Schema.String })
      })

      yield* artifact('plan', { kind: 'plan', title: 'Plan', text: plan })
      const { greeting } = yield* call('greet', hello, { name: plan })

      return { plan, greeting }
    })
})
