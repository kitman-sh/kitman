import { RunSandbox } from '@kitman/core/execution-backend'
import { RunStatuses, RunSteerInput } from '@kitman/core/loop'
import { runSettledEvent } from '@kitman/core/event-reads'
import { PinnedHarnessId, type PinnedHarnessId as PinnedHarnessIdType } from '@kitman/core/runner'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { DecisionDeclaration, OptionDraft } from '@kitman/core/decision-question'
import type { AskerWritingState, DecisionRef } from '@kitman/core/decision-ref'
import type { RecordedEvent } from './activities'
import { defineStep } from './host-step'
import type { DecisionOpenedInTest } from './decision-double'
import type { OpenedInTest } from './open-question'
import { type CallOptions, type LoopById, StepFailed, toJson, type TypedLoop } from './steps'

export { runSettledEvent }

/** A Child Run as its parent lists it: `step` is the parent's Step that started it. */
export const ChildRun = Schema.Struct({
  runId: Schema.String,
  loop: Schema.String,
  step: Schema.optionalKey(Schema.String),
  status: Schema.Literals(RunStatuses),
  paused: Schema.Boolean,
  /** Where a person or a Loop had its agents and checks run; absent when its Runner's settings decide. */
  sandbox: Schema.optionalKey(RunSandbox)
})

export type ChildRun = typeof ChildRun.Type

export const SettledStatuses = ['completed', 'failed', 'canceled', 'expired'] as const

/**
 * What a `run.settled` Event carries: `output` only when the child produced one, left out with `outputTooLarge` when it
 * is too large for an Event, and `failure` with what Kitman recorded of why it did not complete.
 */
export const ChildSettled = Schema.Struct({
  runId: Schema.String,
  parentRunId: Schema.String,
  loop: Schema.String,
  status: Schema.Literals(SettledStatuses),
  step: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.Json),
  outputTooLarge: Schema.optionalKey(Schema.Boolean),
  failure: Schema.optionalKey(
    Schema.Struct({
      summary: Schema.optionalKey(Schema.String),
      code: Schema.optionalKey(Schema.String)
    })
  )
})

export type ChildSettled = typeof ChildSettled.Type

/** What any Run's `run.settled` carries: a Child Run's has `parentRunId`, a Run `startRun` started `startedByRunId`. */
export const RunSettled = Schema.Struct({
  ...ChildSettled.fields,
  parentRunId: Schema.optionalKey(Schema.String),
  startedByRunId: Schema.optionalKey(Schema.String)
})

export type RunSettled = typeof RunSettled.Type

/** How a test Run's Child Run settles, by the Step that starts it, the next time the parent reads Events. */
export type ScriptedSettlement = {
  readonly status: ChildSettled['status']
  readonly output?: Schema.Json
  /** The Output was too large to carry, so `output` is left out. */
  readonly outputTooLarge?: boolean
  readonly failure?: { readonly summary?: string; readonly code?: string }
  /** What `runResult` says of a Child Run besides. */
  readonly handledThrough?: number
  readonly newerVersion?: string
}

/** The parent Run's id in a test Run. */
export const testParentRunId = 'test-run'

/** A message recorded in a Question's conversation during a `testLoop` Run. */
export type QuestionMessageRecord = {
  readonly questionId: string
  readonly step: string
  readonly author: 'person' | 'asker'
  readonly words: string
  readonly draftedOptionId?: string
  readonly questionOpen: boolean
}

/** A `decision.asker_writing` state recorded during a `testLoop` Run. */
export type AskerWritingRecord = {
  readonly decision: DecisionRef
  readonly state: AskerWritingState
  readonly step: string
}

/** A drafted option stored on an open decision `ask` during a `testLoop` Run. */
export type DraftedOptionInTest = { readonly id: string } & OptionDraft

/** A pending scripted person reply queued for a decision `ask` in `testLoop`. */
export type PendingScriptedReply = {
  readonly words: string
  readonly userId?: string
  readonly reply: unknown
}

/** An open `ask` tracked in `testLoop` so `withdraw`, `askerReply`, `askerWriting` and scripted replies share it. */
export type AskInTest = {
  readonly close: () => Effect.Effect<void>
  readonly settle?: () => Effect.Effect<void>
  readonly questionId?: string
  readonly step?: string
  readonly optionIds: readonly string[]
  readonly drafts?: DecisionDeclaration['drafts']
  readonly draftedOptions: DraftedOptionInTest[]
  askerWriting?: boolean
  settled: boolean
}

/** A test Run's recorded Events and Child Runs, which `testLoop` seeds and the doubles share. */
export type TestRunEvents = {
  readonly recorded: RecordedEvent[]
  readonly children: Map<string, ChildRun>
  /** The top-level Runs `startRun` started, by id, with how each settled. */
  readonly started: Map<string, StartedInTest>
  readonly settlements: { readonly [step: string]: ScriptedSettlement }
  /** The Questions `openQuestion` opened, by id, and the answers scripted for them by Step. */
  readonly questions: Map<string, OpenedInTest>
  readonly answers: { readonly [step: string]: string }
  /** The decisions `openQuestion` opened, by id. */
  readonly decisions: Map<string, DecisionOpenedInTest>
  /** Open `ask` deferreds that `withdraw(name)` may close with `QuestionClosed`. */
  readonly asks: Map<string, AskInTest>
  /** Scripted person replies queued by `ask` Step name. */
  readonly pendingReplies: Map<string, PendingScriptedReply[]>
  /** Scripted replier agent outputs keyed by reply Step name (`<ask>/reply:<n>`). */
  readonly scriptedReplies: Map<string, unknown>
  /** Messages recorded in Question conversations during the test Run, in order. */
  readonly questionMessages: QuestionMessageRecord[]
  /** `asker_writing` transitions recorded during the test Run, in order. */
  readonly askerWriting: AskerWritingRecord[]
  /** Deduplication cache for `askerReply` calls by `${questionId}:${idempotencyKey}`. */
  readonly askerRepliesByKey: Map<string, { readonly messageId: string; readonly draftedOptionId?: string }>
  /** A person attends the Run, so an unanswered Question's default is not taken. */
  readonly attended: boolean
  /** Its Team delivers in full auto. */
  readonly fullAuto: boolean
  /** What the script gets wrong, which fails the test. */
  readonly scriptProblems: string[]
}

/** A top-level Run a test Run started, by the Step that started it. */
export type StartedInTest = {
  readonly runId: string
  readonly loop: string
  readonly step: string
  readonly status: ChildRun['status']
  readonly settlement?: ScriptedSettlement
  /** What `startRun` asked for; none for a Run a replayed journal started. */
  readonly request?: Schema.Json
}

export const testRunEvents = (): TestRunEvents => ({
  recorded: [],
  children: new Map(),
  started: new Map(),
  settlements: {},
  questions: new Map(),
  answers: {},
  decisions: new Map(),
  asks: new Map(),
  pendingReplies: new Map(),
  scriptedReplies: new Map(),
  questionMessages: [],
  askerWriting: [],
  askerRepliesByKey: new Map(),
  attended: false,
  fullAuto: false,
  scriptProblems: []
})

/** Records a `run.settled` in a test Run, correlated as Kitman correlates it. */
export const recordSettledInTest = (
  test: TestRunEvents,
  run: { readonly runId: string; readonly loop: string; readonly step?: string },
  related: { readonly parentRunId: string } | { readonly startedByRunId: string },
  settlement: ScriptedSettlement
) =>
  test.recorded.push({
    sequence: Math.max(0, ...test.recorded.map(event => event.sequence)) + 1,
    id: `${runSettledEvent}:${run.runId}`,
    type: runSettledEvent,
    occurredAt: '1970-01-01T00:00:00.000Z',
    correlation: { runId: run.runId, ...related },
    data: {
      runId: run.runId,
      ...related,
      loop: run.loop,
      status: settlement.status,
      ...(run.step === undefined ? undefined : { step: run.step }),
      ...(settlement.output === undefined ? undefined : { output: settlement.output }),
      ...(settlement.outputTooLarge === true ? { outputTooLarge: true } : undefined),
      ...(settlement.failure === undefined ? undefined : { failure: settlement.failure })
    }
  })

const settleInTest = (test: TestRunEvents, child: ChildRun, settlement: ScriptedSettlement) => {
  test.children.set(child.runId, {
    ...child,
    status: settlement.status,
    paused: false
  })
  recordSettledInTest(test, child, { parentRunId: testParentRunId }, settlement)
}

/**
 * Settles each running, unpaused Child Run, and each running Run `startRun` started, of a test Run that has a scripted
 * settlement, as time passes on a read.
 */
export const settleScriptedChildren = (test: TestRunEvents) => {
  for (const child of test.children.values()) {
    const settlement = child.step === undefined ? undefined : test.settlements[child.step]

    if (settlement !== undefined && child.status === 'running' && !child.paused) settleInTest(test, child, settlement)
  }

  for (const started of test.started.values()) {
    const settlement = test.settlements[started.step]

    if (settlement !== undefined && started.status === 'running') {
      test.started.set(started.runId, { ...started, status: settlement.status, settlement })
      recordSettledInTest(
        test,
        { runId: started.runId, loop: started.loop },
        { startedByRunId: testParentRunId },
        settlement
      )
    }
  }
}

const unsettled = (status: ChildRun['status']) => status === 'pending' || status === 'running' || status === 'blocked'

const ownChildInTest = (test: TestRunEvents, runId: string, step: string) => {
  const child = test.children.get(runId)

  return child === undefined
    ? Effect.fail(
        new StepFailed({
          step,
          code: 'run_not_child',
          reason: `Run ${runId} is not a Child Run this Run started`
        })
      )
    : Effect.succeed(child)
}

/** The first steer a started Run's agent reads, held to what a person's steer is. */
export const SteerText = RunSteerInput.fields.text

/** A non-empty trimmed model identifier override with bounded length. */
export const ModelOverride = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
  Schema.isPattern(/^\S(?:.*\S)?$/u)
)

export const StartChildRequest = Schema.Struct({
  loop: Schema.String,
  input: Schema.Json,
  /** The Loop is named by its id alone: Kitman checks the Input against its Input schema. */
  byId: Schema.optionalKey(Schema.Boolean),
  constraints: Schema.optionalKey(Schema.Array(Schema.String)),
  purpose: Schema.optionalKey(Schema.String),
  steer: Schema.optionalKey(SteerText),
  sandbox: Schema.optionalKey(RunSandbox),
  harness: Schema.optionalKey(PinnedHarnessId),
  model: Schema.optionalKey(ModelOverride)
})

/** The Child Run started, and the Run that started it, which its `run.settled` is correlated by. */
export const StartedChild = Schema.Struct({
  runId: Schema.String,
  parentRunId: Schema.String
})

export type StartedChild = typeof StartedChild.Type

const journaledSuccess = <S extends Schema.Top>(value: S) => Schema.is(Schema.TaggedStruct('Success', { value }))

const isJournaledStart = journaledSuccess(StartedChild)

const isJournaledChild = journaledSuccess(ChildRun)

const isJournaledChildren = journaledSuccess(Schema.Struct({ children: Schema.Array(ChildRun) }))

const testChildPrefix = 'test-child/'

/**
 * The Child Runs a replayed test Run started, as the journal last showed them, so the doubles find them as Kitman
 * would. A child is known by the id `startChild`'s double gave it, which names its Loop.
 */
export const childRunsOfJournal = (activities: { readonly [key: string]: Schema.Json }) => {
  const children = new Map<string, ChildRun>()

  for (const [key, recorded] of Object.entries(activities)) {
    const step = /^start_child\/(.+)\/\d+$/.exec(key)?.[1]

    if (step !== undefined && isJournaledStart(recorded)) {
      const { runId } = recorded.value
      const suffix = `/${step}`

      if (runId.startsWith(testChildPrefix) && runId.endsWith(suffix))
        children.set(runId, {
          runId,
          loop: runId.slice(testChildPrefix.length, -suffix.length),
          step,
          status: 'running',
          paused: false
        })
    } else if (/^(stop|pause|resume)_child\//.test(key) && isJournaledChild(recorded))
      children.set(recorded.value.runId, recorded.value)
    else if (key.startsWith('child_runs/') && isJournaledChildren(recorded))
      for (const child of recorded.value.children) children.set(child.runId, child)
  }

  return children
}

export const StartChildStep = defineStep({
  id: 'startChild',
  kind: 'start_child',
  capability: 'call',
  request: StartChildRequest,
  result: StartedChild,
  doubleEachRun: shared => (request, step) =>
    Effect.sync(() => {
      const runId = `${testChildPrefix}${request.loop}/${step}`

      shared(testRunEvents).children.set(runId, {
        runId,
        loop: request.loop,
        step,
        status: 'running',
        paused: false,
        ...(request.sandbox === undefined ? undefined : { sandbox: request.sandbox })
      })

      return { runId, parentRunId: testParentRunId }
    })
})

/** A Child Run the calling Run started, and why the parent stops, pauses or resumes it. */
export const ChildControlRequest = Schema.Struct({
  runId: Schema.String,
  reason: Schema.String
})

export const StopChildStep = defineStep({
  id: 'stopChild',
  kind: 'stop_child',
  capability: 'call',
  request: ChildControlRequest,
  result: ChildRun,
  doubleEachRun: shared => (request, step) =>
    Effect.gen(function* () {
      const test = shared(testRunEvents)
      const child = yield* ownChildInTest(test, request.runId, step)

      if (unsettled(child.status))
        settleInTest(test, child, {
          status: 'canceled',
          failure: { summary: request.reason }
        })

      return test.children.get(child.runId) ?? child
    })
})

export const PauseChildStep = defineStep({
  id: 'pauseChild',
  kind: 'pause_child',
  capability: 'call',
  request: ChildControlRequest,
  result: ChildRun,
  doubleEachRun: shared => (request, step) =>
    Effect.gen(function* () {
      const test = shared(testRunEvents)
      const child = yield* ownChildInTest(test, request.runId, step)

      if (!unsettled(child.status))
        return yield* new StepFailed({
          step,
          code: 'run_not_pausable',
          reason: `A ${child.status} Run cannot be paused`
        })

      const paused = { ...child, paused: true }

      test.children.set(child.runId, paused)

      return paused
    })
})

export const ResumeChildStep = defineStep({
  id: 'resumeChild',
  kind: 'resume_child',
  capability: 'call',
  request: ChildControlRequest,
  result: ChildRun,
  doubleEachRun: shared => (request, step) =>
    Effect.gen(function* () {
      const test = shared(testRunEvents)
      const child = yield* ownChildInTest(test, request.runId, step)

      if (!unsettled(child.status))
        return yield* new StepFailed({
          step,
          code: 'run_not_resumable',
          reason: `A ${child.status} Run cannot be resumed`
        })

      const resumed = { ...child, paused: false }

      test.children.set(child.runId, resumed)

      return resumed
    })
})

export const ChildRunsStep = defineStep({
  id: 'childRuns',
  kind: 'child_runs',
  capability: 'call',
  request: Schema.Struct({}),
  result: Schema.Struct({ children: Schema.Array(ChildRun) }),
  doubleEachRun: shared => () =>
    Effect.sync(() => ({
      children: [...shared(testRunEvents).children.values()]
    }))
})

export type StartChildOptions = CallOptions & {
  /** Why the child was started, such as `pm:takeover`; its `run.failed` and `run.partial` carry it. */
  readonly purpose?: string
  /** What the child's first agent Step reads as a steer. */
  readonly steer?: string
  /** Optional Harness override shared by the child and its descendants. */
  readonly harness?: PinnedHarnessIdType
  /** Optional model override shared by the child and its descendants. */
  readonly model?: string
}

/**
 * Starts a Child Run of `loop` and returns its id at once, with the calling Run's own id, without waiting for its
 * Output; a replay returns the same ids and starts nothing. Read its terminal transition as a `run.settled` Event with
 * `nextEvents`, correlated by `parentRunId`. Its Input is encoded, or checked, as `call` does.
 */
export function startChild<In, Out>(
  name: string,
  loop: TypedLoop<In, Out>,
  input: In,
  options?: StartChildOptions
): ReturnType<typeof StartChildStep.step>
export function startChild(
  name: string,
  loop: LoopById,
  input: Schema.Json,
  options?: StartChildOptions
): ReturnType<typeof StartChildStep.step>
export function startChild<In, Out>(
  name: string,
  loop: TypedLoop<In, Out> | LoopById,
  input: In | Schema.Json,
  options?: StartChildOptions
) {
  const constraints = options?.constraints ?? []

  return Effect.gen(function* () {
    const byId = !('input' in loop && 'output' in loop)

    const json = byId
      ? yield* Schema.decodeUnknownEffect(Schema.Json)(input).pipe(
          Effect.mapError(error => new StepFailed({ step: name, reason: error.message }))
        )
      : // SAFETY: the first overload pairs a typed Loop with its own Input.
        yield* toJson(name, loop.input, input as In)

    return yield* StartChildStep.step(name, {
      loop: loop.id,
      input: json,
      ...(byId ? { byId: true } : undefined),
      ...(constraints.length === 0 ? undefined : { constraints }),
      ...(options?.purpose === undefined ? undefined : { purpose: options.purpose }),
      ...(options?.steer === undefined ? undefined : { steer: options.steer }),
      ...(options?.sandbox === undefined ? undefined : { sandbox: options.sandbox }),
      ...(options?.harness === undefined ? undefined : { harness: options.harness }),
      ...(options?.model === undefined ? undefined : { model: options.model })
    })
  })
}

/** Cancels a Child Run this Run started, with `reason` on the child; refused for any other Run, and a no-op once it settled. */
export const stopChild = (name: string, runId: string, reason: string) => StopChildStep.step(name, { runId, reason })

/** Pauses a Child Run this Run started, keeping its checkpoints, open waits and pending handlers; refused for any other Run. */
export const pauseChild = (name: string, runId: string, reason: string) => PauseChildStep.step(name, { runId, reason })

/** Resumes a Child Run this Run paused, from where it was held; refused for any other Run. */
export const resumeChild = (name: string, runId: string, reason: string) =>
  ResumeChildStep.step(name, { runId, reason })

/** This Run's Child Runs with their status, oldest first, read when the Step runs. */
export const childRuns = (name: string) => ChildRunsStep.step(name, {})
