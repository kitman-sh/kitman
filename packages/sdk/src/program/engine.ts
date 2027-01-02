import {
  decodeJournalExit,
  encodeJournalExit,
  journalEntryBytes,
  journalEntryMaxBytes,
  type OrchestrationWorkUnit,
  type ProgramWorkUnit,
  isStoredCompressed,
  RunFileRefused,
  runFileContentType,
  type RunFileEncoding,
  type RunFilePartUrl,
  type RunFileRecord,
  type RunFileUpload,
  type RunJournal,
  type WorkDomain
} from '@kitman/core'
import { Compression, CompressionError, makeCompression } from '@kitman/core/compression'
import { sha256Hasher } from '@kitman/core/crypto'
import { unconfirmedClockName } from '@kitman/core/unconfirmed-clock'
import { needsDecisionCode } from '@kitman/core/needs-decision'
import { programFailureSummary } from '@kitman/core/program-failure'
import type { RunSandbox } from '@kitman/core/execution-backend'
import type { ResourceClass } from '@kitman/core/resource-class'
import type { VerifyTier } from '@kitman/core/work-unit'
import { type QuestionAdvice, questionAdvice } from '@kitman/core/question-recommendation'
import type { QuestionEvidence } from '@kitman/core/loop'
import type { AnswerSchema } from '@kitman/core/question-answer'
import type { CaptureRequest, SurfaceRef } from '@kitman/core/surface'
import type { ChangeToApply } from '../loop/steps'
import {
  StepFailed,
  DeliveryBaseStep,
  IntegrationBranchStep,
  type EventFilter,
  type FileRequest,
  type HostStepImplementations,
  type LoopDefinition,
  type RunFile,
  type SuggestedVerification,
  capabilitiesOf
} from '../loop'
import {
  AskerReplyStep,
  AskerWritingStep,
  type CommandLaunch,
  type CompareLaunch,
  type SurfacesLaunch,
  type ProfileChangeLaunch,
  type TrainLaunch,
  type DecisionAsked,
  decisionDeferred,
  type DeployLaunch,
  effectUnconfirmed,
  type LoopHost,
  type MeasureLaunch,
  type OtherEvent,
  type ProfileLaunch,
  type ReleaseBuildLaunch,
  type ResolveLaunch,
  type VersionsLaunch,
  answerDeferred,
  childDeferred,
  eventDeferred,
  executeLoop,
  hostStepImplementations,
  loopWorkflow,
  verifyDeferred,
  measureDeferred,
  profileDeferred,
  resolveDeferred,
  deployDeferred,
  versionsDeferred,
  compareDeferred,
  profileChangeDeferred,
  releaseBuildDeferred,
  trainDeferred,
  surfacesDeferred,
  captureDeferred,
  changedSurfacesDeferred,
  deletedFilesDeferred,
  commandDeferred,
  claimDeferred,
  letGoDeferred,
  OpenConversationStep,
  partialRunContext
} from '../loop/internal'
import { journalLoss, JournalWriteFailed, ParkSinks } from '../loop/unfinished'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Latch from 'effect/Latch'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { isPlatformError } from 'effect/PlatformError'
import * as Schema from 'effect/Schema'
import * as SchemaIssue from 'effect/SchemaIssue'
import * as Stream from 'effect/Stream'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { RunnerRpcError, type ProgramLease } from '@kitman/live/rpc/runner'
import type { ProgramRpcClient } from '@kitman/live/rpc/runner-client'
import { hostStepCall, type HostStepPayload } from './host-steps'
import { DurableClock, Workflow, WorkflowEngine } from 'effect/workflow'

/** The journal writes one orchestration lease may make; the control plane fences each one. */
export type ProgramJournal = {
  readonly recordActivity: (entry: {
    readonly name: string
    readonly attempt: number
    readonly exit: Schema.Json
  }) => Effect.Effect<void, Error>
  readonly deferredDone: (entry: { readonly name: string; readonly exit: Schema.Json }) => Effect.Effect<void, Error>
  readonly scheduleClock: (clock: {
    readonly name: string
    readonly deferredName: string
    readonly durationMillis: number
  }) => Effect.Effect<void, Error>
  readonly suspend: Effect.Effect<void, Error>
  readonly finish: (
    outcome:
      | { readonly status: 'completed'; readonly output: Schema.Json }
      | { readonly status: 'failed'; readonly failureSummary: string }
  ) => Effect.Effect<void, Error>
}

/** The domain calls a program's Loop makes under its orchestration lease. */
export type ProgramCapabilities = {
  readonly putQuestion: (
    question: QuestionAdvice & {
      readonly step: string
      readonly prompt: string
      readonly options?: readonly string[]
      readonly answerSchema?: AnswerSchema
      readonly humanOnly?: true
      readonly default?: string
      readonly auto?: string
      readonly unattendedAuto?: string
      readonly evidence?: QuestionEvidence
      readonly timeoutMillis?: number
      readonly deferredName: string
      readonly questions?: 'refuse'
      readonly to?: string
    }
  ) => Effect.Effect<{ readonly questionId: string }, Error>
  /** Asks in the decision schema; without `deferredName`, its settling is recorded as `question.settled`. */
  readonly putDecisionQuestion: (
    question: DecisionAsked & { readonly deferredName?: string }
  ) => Effect.Effect<{ readonly questionId: string; readonly runId: string }, Error>
  readonly startVerification: (verification: {
    readonly step: string
    readonly deferredName: string
    readonly revision?: string
    readonly repoBindingId?: string
    readonly checks?: readonly string[]
    readonly tier?: VerifyTier
    readonly suggested?: readonly SuggestedVerification[]
    readonly extra?: readonly SuggestedVerification[]
    readonly rerunFailed?: boolean
    readonly reuseProof?: boolean
    readonly resourceClass?: ResourceClass
    readonly changedSince?: string
    readonly measure?: MeasureLaunch
    readonly profile?: ProfileLaunch
    readonly resolve?: ResolveLaunch
    readonly deploy?: DeployLaunch
    readonly versions?: VersionsLaunch
    readonly compare?: CompareLaunch
    readonly profileChange?: ProfileChangeLaunch
    readonly releaseBuild?: ReleaseBuildLaunch
    readonly train?: TrainLaunch
    readonly surfaces?: SurfacesLaunch
    readonly command?: Omit<CommandLaunch, 'revision'>
  }) => Effect.Effect<{ readonly verificationId: string }, Error>
  readonly startAgentStep: (step: {
    readonly step: string
    readonly deferredName: string
    readonly role: string
    readonly agentId: string
    readonly prompt: string
    readonly skill?: string
    readonly outputSchema: Schema.Json
    readonly secrets?: readonly string[]
    readonly timeoutMillis?: number
    readonly mergeTarget?: string
    readonly leavesConflicts?: true
    readonly applyChange?: ChangeToApply
    readonly surfaces?: readonly SurfaceRef[]
    readonly questions?: 'refuse'
    readonly steers?: 'leave'
    readonly domain?: WorkDomain
    readonly resourceClass?: ResourceClass
    readonly round?: number
  }) => Effect.Effect<{ readonly stepAttemptId: string }, Error>
  readonly startCapture: (
    capture: CaptureRequest & { readonly step: string; readonly deferredName: string }
  ) => Effect.Effect<{ readonly stepAttemptId: string }, Error>
  readonly awaitEvent: (wait: {
    readonly step: string
    readonly deferredName: string
    readonly event: string
    readonly filter?: EventFilter
    readonly timeoutMillis: number
    readonly since?: string
    readonly or?: readonly OtherEvent[]
  }) => Effect.Effect<void, Error>
  readonly claimResource: (claim: {
    readonly step: string
    readonly deferredName: string
    readonly resource: string
    readonly action: 'claim' | 'take_over' | 'let_go'
    readonly changeRequestId?: string
    /** The claim deferreds a let-go ends. */
    readonly claims?: readonly string[]
    /** What a claim shows the Run holding the resource. */
    readonly offer?: Schema.Json
    /** What a let-go gives the Run granted the resource next. */
    readonly hand?: Schema.Json
  }) => Effect.Effect<void, Error>
  readonly admitChild: (child: {
    readonly step: string
    readonly loop: string
    readonly input: Schema.Json
    readonly constraints?: readonly string[]
    readonly deferredName: string
    readonly byId?: true
    readonly sandbox?: RunSandbox
  }) => Effect.Effect<{ readonly runId: string }, Error>
  /** Stops the waits, claims, Questions, Child Runs, agent Steps and verifications these deferreds belong to, if unsettled. */
  readonly stopLaunches: (stop: {
    readonly step: string
    readonly deferredNames: readonly string[]
  }) => Effect.Effect<void, Error>
  readonly createRunFile: (file: {
    readonly step: string
    readonly name: string
    readonly caption?: string
    readonly contentType: string
    readonly byteSize: number
    readonly sha256: string
    readonly encoding?: RunFileEncoding
    readonly contentBytes?: number
  }) => Effect.Effect<{ readonly file: RunFileRecord; readonly upload?: RunFileUpload | undefined }, Error>
  readonly runFileParts: (request: {
    readonly fileId: string
    readonly partNumbers: readonly number[]
  }) => Effect.Effect<readonly (typeof RunFilePartUrl.Type)[], Error>
  readonly completeRunFile: (request: {
    readonly fileId: string
    readonly parts?: readonly { readonly partNumber: number; readonly etag: string }[]
  }) => Effect.Effect<RunFileRecord, Error>
  /** Takes a host Step a Loop's SDK defines, by its definition's id. */
  readonly runHostStep: (payload: HostStepPayload) => Effect.Effect<Schema.Json, Error>
}

export type ProgramPorts = { readonly journal: ProgramJournal; readonly capabilities: ProgramCapabilities }

const written = <A>(effect: Effect.Effect<A, Error>) =>
  effect.pipe(Effect.catch(cause => Effect.die(new JournalWriteFailed({ cause }))))

/** An encoded Exit as a journal entry, or a clear failure when it is over the cap. */
const entryFor = (name: string, exit: Exit.Exit<unknown, unknown>) =>
  Effect.gen(function* () {
    const entry = yield* Effect.orDie(encodeJournalExit(exit))
    const bytes = journalEntryBytes(entry)

    if (bytes > journalEntryMaxBytes)
      return yield* Effect.die(
        `"${name}" result is over the ${journalEntryMaxBytes}-byte journal cap (${bytes} bytes); store large content as a Run artifact`
      )

    return entry
  })

const decoded = (entry: Schema.Json) => Effect.orDie(decodeJournalExit(entry))

const JournalEntries = Schema.Record(Schema.String, Schema.Json)

const isSuspended = Schema.is(Workflow.Suspended)

/** Whether an Activity's body is running, whose own wait must not wait for that Activity to end. */
const InActivity = Context.Reference('@kitman-sh/sdk/program/InActivity', { defaultValue: () => false })

/** A turn of the event loop, on the machine's own clock, in which every fiber that can run does. */
const turn = Effect.provideService(Effect.sleep(0), Clock.Clock, Clock.Clock.defaultValue())

/**
 * What the program's fibers are doing. Effect stops them all once one reaches a wait that has not settled and no
 * Activity runs at that instant, which would stop a fiber beside it between two of its Steps. So a wait is quiet first:
 * no Activity has run for a turn, and every other fiber waits too.
 */
const makeQuiet = () => {
  const latch = Latch.makeUnsafe(true)
  let running = 0
  let started = 0

  const quiet: Effect.Effect<void> = Effect.gen(function* () {
    let seen: number

    do {
      yield* latch.await
      seen = started
      yield* turn
    } while (running > 0 || seen !== started)
  })

  return {
    beforeWaiting: Effect.flatMap(InActivity, inActivity => (inActivity ? Effect.void : quiet)),
    during: <A, E, R>(activity: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          running++
          started++
          latch.closeUnsafe()
        }),
        () => Effect.provideService(activity, InActivity, true),
        () =>
          Effect.sync(() => {
            running--

            if (running === 0) latch.openUnsafe()
          })
      )
  }
}

/**
 * Effect's encoded engine interface for one orchestration lease. Replay reads the journal the claim carried; every
 * write goes through `journal`. A resolution from outside reaches the program as a new Work Unit, not a wake-up.
 */
const makeEncodedEngine = (recorded: RunJournal, journal: ProgramJournal) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope

    const entries = (journalPart: RunJournal['activities']) =>
      Effect.map(Effect.orDie(Schema.decodeUnknownEffect(JournalEntries)(journalPart)), Object.entries)

    const activities = new Map(yield* entries(recorded.activities))
    const deferreds = new Map(yield* entries(recorded.deferreds))
    const { beforeWaiting, during } = makeQuiet()

    type Registered = Parameters<WorkflowEngine.Encoded['register']>[1]

    const workflows = new Map<string, Registered>()

    type Execution = {
      readonly workflow: Workflow.Any
      readonly payload: object
      fiber: Fiber.Fiber<Workflow.Result<unknown, unknown>> | undefined
    }

    const executions = new Map<string, Execution>()

    const start = (executionId: string, execution: Execution): Effect.Effect<void> =>
      Effect.gen(function* () {
        const execute = workflows.get(execution.workflow._tag)

        if (execute === undefined) return yield* Effect.die(`Workflow ${execution.workflow._tag} is not registered`)
        const instance = WorkflowEngine.WorkflowInstance.initial(execution.workflow, executionId)

        execution.fiber = yield* execute(execution.payload, executionId).pipe(
          Workflow.intoResult,
          Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
          Effect.provideService(WorkflowEngine.WorkflowInstance, instance),
          Effect.forkIn(scope)
        )
      })

    const encoded: WorkflowEngine.Encoded = {
      register: (workflow, execute) => Effect.sync(() => void workflows.set(workflow._tag, execute)),
      execute: (workflow, options) =>
        Effect.gen(function* () {
          let execution = executions.get(options.executionId)

          if (execution === undefined) {
            execution = { workflow, payload: options.payload, fiber: undefined }
            executions.set(options.executionId, execution)
            yield* start(options.executionId, execution)
          }

          if (options.discard || execution.fiber === undefined)
            // SAFETY: `Encoded.execute` returns nothing when discarding and the run's result otherwise.
            return undefined as never

          // SAFETY: as above.
          return (yield* Fiber.join(execution.fiber)) as never
        }),
      poll: (_workflow, executionId) =>
        Effect.sync(() => {
          const exit = executions.get(executionId)?.fiber?.pollUnsafe()

          return exit !== undefined && Exit.isSuccess(exit) ? Option.some(exit.value) : Option.none()
        }),
      interrupt: (_workflow, executionId) => interrupt(executionId),
      interruptUnsafe: (_workflow, executionId) => interrupt(executionId),
      resume: (_workflow, executionId) =>
        Effect.suspend(() => {
          const execution = executions.get(executionId)
          const exit = execution?.fiber?.pollUnsafe()

          return execution !== undefined && exit !== undefined && Exit.isSuccess(exit) && isSuspended(exit.value)
            ? start(executionId, execution)
            : Effect.void
        }),
      activityExecute: (activity, attempt) =>
        Effect.gen(function* () {
          const key = `${activity.name}/${attempt}`
          const replayed = activities.get(key)

          if (replayed !== undefined) return new Workflow.Complete({ exit: yield* decoded(replayed) })
          const instance = yield* WorkflowEngine.WorkflowInstance

          const result = yield* activity.executeEncoded.pipe(
            Workflow.intoResult,
            Effect.provideService(
              WorkflowEngine.WorkflowInstance,
              WorkflowEngine.WorkflowInstance.initial(instance.workflow, instance.executionId)
            )
          )

          // An activity cut short by a lost lease or a failure of Kitman's is not its result: recorded, the replay would
          // read it back rather than ask again.
          if (result instanceof Workflow.Complete && !(Exit.isFailure(result.exit) && journalLoss(result.exit.cause))) {
            const entry = yield* entryFor(activity.name, result.exit)
            yield* written(journal.recordActivity({ name: activity.name, attempt, exit: entry }))
            activities.set(key, entry)
          }

          return result
        }).pipe(
          during,
          Effect.tap(result => (isSuspended(result) ? beforeWaiting : Effect.void))
        ),
      deferredResult: deferred =>
        Effect.suspend(() => {
          const entry = deferreds.get(deferred.name)

          return entry === undefined ? Effect.as(beforeWaiting, Option.none()) : Effect.asSome(decoded(entry))
        }),
      deferredDone: options =>
        Effect.gen(function* () {
          if (deferreds.has(options.deferredName)) return
          const entry = yield* entryFor(options.deferredName, options.exit)
          yield* written(journal.deferredDone({ name: options.deferredName, exit: entry }))
          deferreds.set(options.deferredName, entry)
          yield* encoded.resume(executions.get(options.executionId)?.workflow ?? emptyWorkflow, options.executionId)
        }),
      scheduleClock: (_workflow, { clock }) =>
        deferreds.has(clock.deferred.name)
          ? Effect.void
          : written(
              journal.scheduleClock({
                name: clock.name,
                deferredName: clock.deferred.name,
                durationMillis: Duration.toMillis(clock.duration)
              })
            )
    }

    const interrupt = (executionId: string) =>
      Effect.suspend(() => {
        const fiber = executions.get(executionId)?.fiber

        return fiber === undefined ? Effect.void : Fiber.interrupt(fiber)
      })

    const made = WorkflowEngine.makeUnsafe(encoded)

    const engine = WorkflowEngine.WorkflowEngine.of({
      ...made,
      // As for an Activity, a replay must run what was cut short again rather than read this back.
      deferredDone: (deferred, options) => {
        const lost = Exit.isFailure(options.exit) ? journalLoss(options.exit.cause) : undefined

        return lost === undefined ? made.deferredDone(deferred, options) : Effect.die(lost)
      }
    })

    return { engine, encoded }
  })

const emptyWorkflow = Workflow.make('kitman-loop/none', { payload: {}, idempotencyKey: () => 'none' })

/** Answers that end this turn for a replay: the lease is gone (401, 403, 409), or Kitman is busy. */
const replayStatuses = new Set([401, 403, 409, 429])

const isRunnerRpcError = Schema.is(RunnerRpcError)

const isRunFileRefused = Schema.is(RunFileRefused)

const issues = SchemaIssue.makeFormatterStandardSchemaV1()

/**
 * The fields a request's schema refused. Only their paths: a failure summary is durable, and the values can be
 * anything a Loop sent.
 */
const refusedFields = (issue: SchemaIssue.Issue) =>
  [...new Set(issues(issue).issues.map(({ path }) => (path ?? []).map(String).join('.')))].join(', ')

const unconfirmedEffect = (cause: Error) => 'code' in cause && cause.code === effectUnconfirmed

/** Refusals of the request whose status would otherwise read as a lost lease. */
const refusedCodes = new Set<unknown>([
  'capability_denied',
  'step_refused',
  needsDecisionCode,
  'not_the_pm',
  'child_run_settled',
  'question_not_open',
  'run_file_unavailable',
  'cursor_expired',
  'HumanOnly'
])

/** A refusal of the request itself, as opposed to a lost lease or a failure of Kitman's. */
export const refusedStep = (cause: Error) => {
  if (isRunFileRefused(cause)) return true

  if ('code' in cause && refusedCodes.has(cause.code)) return true

  return isRunnerRpcError(cause) && cause.status >= 400 && cause.status < 500 && !replayStatuses.has(cause.status)
}

/** Minutes a Step waits before each new ask for an effect Kitman could not confirm, about three hours in all. */
const unconfirmedWaits: readonly number[] = [1, 2, 4, 8, 15, 30, 30, 30, 30, 30]

/** The same for a branch work starts from, which may wait days for a person to settle its conflicts: a week in all. */
const baseBranchWaits: readonly number[] = [...unconfirmedWaits, ...Array.from({ length: 7 * 24 * 2 }, () => 30)]

const unconfirmedClocks = (step: string, waits: readonly number[]) =>
  waits.map((minutes, wait) =>
    DurableClock.make({ name: unconfirmedClockName(step, wait + 1), duration: `${minutes} minutes` })
  )

/**
 * A Step's durable waits, inside its Activity: the program suspends rather than crashes, and the replay asks once, past
 * the waits already over.
 */
const unconfirmedWaiting = (step: string, waits: readonly number[]) =>
  Effect.gen(function* () {
    const engine = yield* Effect.serviceOption(WorkflowEngine.WorkflowEngine)
    const instance = yield* Effect.serviceOption(WorkflowEngine.WorkflowInstance)

    if (Option.isNone(engine) || Option.isNone(instance))
      return {
        over: 0,
        wait: () => Effect.die(new Error(`Step "${step}" asked Kitman outside its Activity`))
      }

    const inWorkflow = <A, E>(
      effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance>
    ) =>
      effect.pipe(
        Effect.provideService(WorkflowEngine.WorkflowEngine, engine.value),
        Effect.provideService(WorkflowEngine.WorkflowInstance, instance.value)
      )

    const clocks = unconfirmedClocks(step, waits)
    let over = 0

    for (const clock of clocks) {
      // A look at what is over already, which parks nothing.
      const result = yield* inWorkflow(engine.value.deferredResult(clock.deferred)).pipe(
        Effect.provideService(ParkSinks, [])
      )

      if (Option.isNone(result)) break
      over++
    }

    return {
      over,
      wait: (wait: number) => {
        const clock = clocks[wait]

        return clock === undefined
          ? undefined
          : inWorkflow(DurableClock.sleep({ name: clock.name, duration: clock.duration, inMemoryThreshold: 0 }))
      }
    }
  })

type UnconfirmedWaiting = Effect.Success<ReturnType<typeof unconfirmedWaiting>>

/**
 * A refused capability or request (a 4xx such as an unpublished child Loop) fails the Step; a lost lease or a failure
 * of Kitman's means this turn ends, and a replay asks again. An effect Kitman could not confirm is asked for again
 * after a wait, once per replay, and fails the Step once the waits run out.
 */
export const requested = <A, R>(
  step: string,
  request: Effect.Effect<A, Error, R>,
  waits: readonly number[] = unconfirmedWaits
) => {
  const ask = (waiting: UnconfirmedWaiting, wait: number): Effect.Effect<A, StepFailed, R> =>
    request.pipe(
      Effect.catch(cause =>
        unconfirmedEffect(cause)
          ? askAfterWait(waiting, wait, cause)
          : refusedStep(cause)
            ? Effect.fail(
                new StepFailed({
                  step,
                  reason: cause.message,
                  ...(isRunnerRpcError(cause) ? { code: cause.code } : undefined)
                })
              )
            : Effect.die(new JournalWriteFailed({ cause }))
      )
    )

  const askAfterWait = (waiting: UnconfirmedWaiting, wait: number, cause: Error) => {
    const waited = waiting.wait(wait)

    return waited === undefined
      ? Effect.fail(new StepFailed({ step, reason: cause.message, code: effectUnconfirmed }))
      : Effect.andThen(
          waited,
          Effect.suspend(() => ask(waiting, wait + 1))
        )
  }

  return Effect.flatMap(unconfirmedWaiting(step, waits), waiting => ask(waiting, waiting.over)).pipe(
    // An RPC client dies on a payload its schema refuses, with the issue as the cause.
    Effect.catchDefect(defect =>
      defect instanceof Error && SchemaIssue.isIssue(defect.cause)
        ? Effect.fail(
            new StepFailed({
              step,
              reason: `Kitman cannot take this Step's request: invalid ${refusedFields(defect.cause)}`
            })
          )
        : Effect.die(defect)
    )
  )
}

/** What a Runner lends a program: each launch asks Kitman, which resolves the Step's deferred later. */
const runnerHost = (capabilities: ProgramCapabilities): LoopHost['Service'] => ({
  putQuestion: launch =>
    requested(
      launch.step,
      capabilities.putQuestion({
        step: launch.step,
        prompt: launch.prompt,
        deferredName: answerDeferred(launch.step).name,
        ...questionAdvice(launch),
        ...(launch.options === undefined ? undefined : { options: launch.options }),
        ...(launch.answerSchema === undefined ? undefined : { answerSchema: launch.answerSchema }),
        ...(launch.humanOnly === true ? { humanOnly: true } : undefined),
        ...(launch.default === undefined ? undefined : { default: launch.default }),
        ...(launch.auto === undefined ? undefined : { auto: launch.auto }),
        ...(launch.unattendedAuto === undefined ? undefined : { unattendedAuto: launch.unattendedAuto }),
        ...(launch.evidence === undefined ? undefined : { evidence: launch.evidence }),
        ...(launch.timeoutMillis === undefined ? undefined : { timeoutMillis: launch.timeoutMillis }),
        ...(launch.questions === undefined ? undefined : { questions: launch.questions }),
        ...(launch.to === undefined ? undefined : { to: launch.to })
      })
    ).pipe(Effect.asVoid),
  putDecision: ({ token: _token, ...asked }) =>
    requested(
      asked.step,
      capabilities.putDecisionQuestion({ ...asked, deferredName: decisionDeferred(asked.step).name })
    ),
  recordAskerReply: ({ step, ...reply }) =>
    hostStepCall(AskerReplyStep, payload => requested(payload.step, capabilities.runHostStep(payload)))(reply, step),
  recordAskerWriting: ({ step, ...writing }) =>
    hostStepCall(AskerWritingStep, payload => requested(payload.step, capabilities.runHostStep(payload)))(
      writing,
      step
    ).pipe(Effect.asVoid),
  openDecision: asked => requested(asked.step, capabilities.putDecisionQuestion(asked)),
  startVerification: ({ command: commandLaunch, ...launch }) => {
    const { revision: commandRevision, ...command } = commandLaunch ?? {}
    const revision = commandRevision ?? launch.revision

    return requested(
      launch.step,
      capabilities.startVerification({
        step: launch.step,
        deferredName: (commandLaunch !== undefined
          ? commandDeferred
          : launch.surfaces !== undefined
            ? { describe: surfacesDeferred, changed: changedSurfacesDeferred, deleted: deletedFilesDeferred }[
                launch.surfaces.kind
              ]
            : launch.releaseBuild !== undefined
              ? releaseBuildDeferred
              : launch.train !== undefined
                ? trainDeferred
                : launch.profileChange !== undefined
                  ? profileChangeDeferred
                  : launch.compare !== undefined
                    ? compareDeferred
                    : launch.versions !== undefined
                      ? versionsDeferred
                      : launch.deploy !== undefined
                        ? deployDeferred
                        : launch.resolve !== undefined
                          ? resolveDeferred
                          : launch.profile !== undefined
                            ? profileDeferred
                            : launch.measure === undefined
                              ? verifyDeferred
                              : measureDeferred)(launch.step).name,
        ...(revision === undefined ? undefined : { revision }),
        ...(launch.repoBindingId === undefined ? undefined : { repoBindingId: launch.repoBindingId }),
        ...(launch.checks === undefined ? undefined : { checks: launch.checks }),
        ...(launch.tier === undefined ? undefined : { tier: launch.tier }),
        ...(launch.suggested === undefined ? undefined : { suggested: launch.suggested }),
        ...(launch.extra === undefined ? undefined : { extra: launch.extra }),
        ...(launch.rerunFailed === undefined ? undefined : { rerunFailed: launch.rerunFailed }),
        ...(launch.reuseProof === undefined ? undefined : { reuseProof: launch.reuseProof }),
        ...(launch.resourceClass === undefined ? undefined : { resourceClass: launch.resourceClass }),
        ...(launch.changedSince === undefined ? undefined : { changedSince: launch.changedSince }),
        ...(launch.measure === undefined ? undefined : { measure: launch.measure }),
        ...(launch.profile === undefined ? undefined : { profile: launch.profile }),
        ...(launch.resolve === undefined ? undefined : { resolve: launch.resolve }),
        ...(launch.deploy === undefined ? undefined : { deploy: launch.deploy }),
        ...(launch.versions === undefined ? undefined : { versions: launch.versions }),
        ...(launch.compare === undefined ? undefined : { compare: launch.compare }),
        ...(launch.profileChange === undefined ? undefined : { profileChange: launch.profileChange }),
        ...(launch.releaseBuild === undefined ? undefined : { releaseBuild: launch.releaseBuild }),
        ...(launch.train === undefined ? undefined : { train: launch.train }),
        ...(launch.surfaces === undefined ? undefined : { surfaces: launch.surfaces }),
        ...(commandLaunch === undefined ? undefined : { command: { run: commandLaunch.run, ...command } })
      })
    ).pipe(Effect.asVoid)
  },
  startAgentWork: launch =>
    requested(
      launch.step,
      capabilities.startAgentStep({
        step: launch.step,
        deferredName: launch.deferredName,
        role: launch.role,
        agentId: launch.agent,
        prompt: launch.prompt,
        ...(launch.skill === undefined ? undefined : { skill: launch.skill }),
        outputSchema: launch.output,
        ...(launch.secrets === undefined ? undefined : { secrets: launch.secrets }),
        ...(launch.timeoutMillis === undefined ? undefined : { timeoutMillis: launch.timeoutMillis }),
        ...(launch.mergeTarget === undefined ? undefined : { mergeTarget: launch.mergeTarget }),
        ...(launch.leavesConflicts === undefined ? undefined : { leavesConflicts: launch.leavesConflicts }),
        ...(launch.applyChange === undefined ? undefined : { applyChange: launch.applyChange }),
        ...(launch.surfaces === undefined ? undefined : { surfaces: launch.surfaces }),
        ...(launch.questions === undefined ? undefined : { questions: launch.questions }),
        ...(launch.steers === undefined ? undefined : { steers: launch.steers }),
        ...(launch.domain === undefined ? undefined : { domain: launch.domain }),
        ...(launch.resourceClass === undefined ? undefined : { resourceClass: launch.resourceClass }),
        ...(launch.round === undefined ? undefined : { round: launch.round })
      })
    ).pipe(Effect.asVoid),
  startCapture: launch =>
    requested(
      launch.step,
      capabilities.startCapture({
        step: launch.step,
        deferredName: captureDeferred(launch.step).name,
        surface: launch.surface,
        targets: launch.targets,
        ...(launch.variants === undefined ? undefined : { variants: launch.variants }),
        ...(launch.baseline === undefined ? undefined : { baseline: launch.baseline })
      })
    ).pipe(Effect.asVoid),
  admitChild: launch =>
    requested(
      launch.step,
      capabilities.admitChild({
        step: launch.step,
        loop: launch.loop,
        input: launch.input,
        ...(launch.constraints === undefined ? undefined : { constraints: launch.constraints }),
        ...(launch.byId === true ? { byId: true } : undefined),
        ...(launch.sandbox === undefined ? undefined : { sandbox: launch.sandbox }),
        deferredName: childDeferred(launch.step).name
      })
    ).pipe(Effect.asVoid),
  claimResource: launch =>
    requested(
      launch.step,
      capabilities.claimResource({
        step: launch.step,
        deferredName:
          launch.deferredName ?? (launch.action === 'let_go' ? letGoDeferred : claimDeferred)(launch.step).name,
        resource: launch.resource,
        action: launch.action,
        ...(launch.changeRequestId === undefined ? undefined : { changeRequestId: launch.changeRequestId }),
        ...(launch.claims === undefined ? undefined : { claims: launch.claims.map(step => claimDeferred(step).name) }),
        ...(launch.offer === undefined ? undefined : { offer: launch.offer }),
        ...(launch.hand === undefined ? undefined : { hand: launch.hand })
      })
    ),
  openConversation: launch =>
    hostStepCall(OpenConversationStep, payload => requested(payload.step, capabilities.runHostStep(payload)))(
      {
        role: launch.role,
        agent: launch.agent,
        prompt: launch.prompt,
        output: launch.output,
        ...(launch.grants === undefined ? undefined : { grants: launch.grants })
      },
      launch.step
    ).pipe(Effect.asVoid),
  stopLaunches: stop =>
    requested(
      stop.step,
      capabilities.stopLaunches({
        step: stop.step,
        deferredNames: stop.launches.map(launch => launch.deferredName)
      })
    ),
  awaitEvent: launch =>
    requested(
      launch.step,
      capabilities.awaitEvent({
        step: launch.step,
        deferredName: eventDeferred(launch.step).name,
        event: launch.event,
        ...(launch.filter === undefined ? undefined : { filter: launch.filter }),
        timeoutMillis: launch.timeoutMillis,
        ...(launch.since === undefined ? undefined : { since: launch.since }),
        ...(launch.or === undefined ? undefined : { or: launch.or })
      })
    )
})

type PresignedPut = { readonly url: string; readonly headers?: { readonly [name: string]: string } | undefined }

const put = (target: PresignedPut, contentType: string, body: Uint8Array) =>
  Effect.gen(function* () {
    const response = yield* (yield* HttpClient.HttpClient).execute(
      HttpClientRequest.put(target.url).pipe(
        HttpClientRequest.bodyUint8Array(body, contentType),
        HttpClientRequest.setHeaders(target.headers ?? {})
      )
    )

    return (yield* HttpClientResponse.filterStatusOk(response)).headers.etag ?? ''
  })

const readRange = (path: string, offset: number, size: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const file = yield* (yield* FileSystem.FileSystem).open(path)

      return Option.getOrElse(yield* file.readAlloc(size, { position: BigInt(offset) }), () => new Uint8Array())
    })
  )

/** A part URL this close to expiry is asked for again before its PUT. */
const partUrlMarginMillis = 60_000

/** What uploading a Run File asks of Kitman, under whichever lease its maker holds. */
export type RunFileClient = Pick<ProgramCapabilities, 'createRunFile' | 'runFileParts' | 'completeRunFile'>

const uploadParts = (
  files: RunFileClient,
  path: string,
  contentType: string,
  fileId: string,
  upload: Extract<RunFileUpload, { readonly kind: 'multipart' }>
) =>
  Effect.forEach(upload.parts, part =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis

      const fresh =
        Date.parse(part.expiresAt) - now > partUrlMarginMillis
          ? part
          : ((yield* files.runFileParts({ fileId, partNumbers: [part.partNumber] }))[0] ?? part)

      const body = yield* readRange(path, (part.partNumber - 1) * upload.partSize, upload.partSize)

      return { partNumber: part.partNumber, etag: yield* put(fresh, contentType, body) }
    })
  )

type FileServices = FileSystem.FileSystem | HttpClient.HttpClient

type StoredForm = {
  readonly path: string
  readonly byteSize: number
  readonly encoding?: { readonly encoding: RunFileEncoding; readonly contentBytes: number }
}

/** The file as Kitman stores it: text as framed zstd in a temporary file, which readers decompress at any offset. */
const storedForm = (path: string, contentType: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const byteSize = Number((yield* fs.stat(path)).size)

    if (byteSize === 0 || !isStoredCompressed(contentType)) return { path, byteSize } satisfies StoredForm

    const compression = Option.getOrElse(yield* Effect.serviceOption(Compression), () => makeCompression())
    const compressed = yield* fs.makeTempFileScoped({ prefix: 'kitman-run-file-' })
    let contentBytes = 0

    yield* fs.stream(path).pipe(
      Stream.tap(chunk => Effect.sync(() => (contentBytes += chunk.byteLength))),
      compression.zstd.compressFramed(),
      Stream.run(fs.sink(compressed))
    )

    return {
      path: compressed,
      byteSize: Number((yield* fs.stat(compressed)).size),
      encoding: { encoding: 'zstd', contentBytes }
    } satisfies StoredForm
  })

/** Hashes the file at `path` as stored, uploads it straight to storage and completes it; its status says whether Kitman kept it. */
export const uploadRunFile = (
  files: RunFileClient,
  file: {
    readonly step: string
    readonly name: string
    readonly path: string
    readonly caption?: string | undefined
    /** What its name says when left out. */
    readonly contentType?: string | undefined
  }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const contentType = file.contentType ?? runFileContentType(file.name)
    const stored: StoredForm = yield* storedForm(file.path, contentType)
    const hash = sha256Hasher()

    yield* Stream.runForEach(fs.stream(stored.path), chunk => Effect.sync(() => hash.update(chunk)))

    const { file: slotted, upload } = yield* files.createRunFile({
      step: file.step,
      name: file.name,
      ...(file.caption === undefined ? undefined : { caption: file.caption }),
      contentType,
      byteSize: stored.byteSize,
      sha256: hash.digest('hex'),
      ...stored.encoding
    })

    if (upload === undefined) return slotted

    return yield* upload.kind === 'single'
      ? readRange(stored.path, 0, stored.byteSize).pipe(
          Effect.flatMap(body => put(upload, contentType, body)),
          Effect.andThen(files.completeRunFile({ fileId: slotted.id }))
        )
      : Effect.flatMap(uploadParts(files, stored.path, contentType, slotted.id, upload), parts =>
          files.completeRunFile({ fileId: slotted.id, parts })
        )
  }).pipe(Effect.scoped)

/** Reads and hashes a file the program wrote, uploads it straight to storage, and keeps it on the Run. */
const keepFile = (
  files: RunFileClient,
  step: string,
  { path, caption }: typeof FileRequest.Type
): Effect.Effect<RunFile, StepFailed, FileServices> =>
  Effect.gen(function* () {
    const kept = yield* uploadRunFile(files, { step, name: path.split('/').at(-1) ?? path, path, caption }).pipe(
      Effect.catch(cause =>
        isPlatformError(cause) || Schema.is(CompressionError)(cause)
          ? Effect.fail(new StepFailed({ step, reason: `Could not read ${path}: ${cause.message}` }))
          : requested(step, Effect.fail(cause))
      )
    )

    if (kept.status !== 'available')
      return yield* new StepFailed({
        step,
        reason: `Kitman rejected ${path}: storage holds bytes that do not match its size, digest or type`
      })

    return { id: kept.id }
  })

const startsFromBase: ReadonlySet<string> = new Set([DeliveryBaseStep.id, IntegrationBranchStep.id])

/** Each host Step asks Kitman through the Runner RPC, but a file, which the program reads and uploads itself. */
const runnerHostSteps = (
  capabilities: ProgramCapabilities,
  services: Context.Context<FileServices>
): HostStepImplementations => ({
  ...hostStepImplementations(step =>
    hostStepCall(step, payload =>
      requested(
        payload.step,
        capabilities.runHostStep(payload),
        startsFromBase.has(step.id) ? baseBranchWaits : unconfirmedWaits
      )
    )
  ),
  file: (request, step) => keepFile(capabilities, step, request).pipe(Effect.provideContext(services))
})

const describeFailure = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)

  const summary =
    error instanceof Error
      ? '_tag' in error
        ? programFailureSummary(String(error._tag), error.message)
        : error.message
      : String(error)

  return summary.slice(0, 4_000) || 'Program failed'
}

/**
 * Runs or replays a Run's program for one orchestration lease, and reports what became of it: suspended, with the
 * lease given back; completed; or failed. A refused journal write means the lease is gone, so nothing is reported.
 */
export const runProgram = <In, Out, E>(
  loop: LoopDefinition<In, Out, E>,
  work: ProgramWorkUnit,
  { journal, capabilities }: ProgramPorts
): Effect.Effect<'suspended' | 'completed' | 'failed', JournalWriteFailed, FileServices> =>
  Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Effect.context<FileServices>()
      const { engine, encoded } = yield* makeEncodedEngine(work.journal, journal)
      const workflow = loopWorkflow(loop)

      const execute = executeLoop(loop, {
        host: runnerHost(capabilities),
        hostSteps: runnerHostSteps(capabilities, services),
        granted: new Set(capabilitiesOf(loop).filter(capability => work.granted.includes(capability))),
        context:
          work.context ??
          partialRunContext({}, field => `The Run was admitted without a context, so it has no "${field}"`)
      })

      yield* Layer.build(
        workflow.toLayer(execute).pipe(Layer.provide(Layer.succeed(WorkflowEngine.WorkflowEngine)(engine)))
      )

      const result = yield* encoded.execute(workflow, {
        executionId: work.runId,
        payload: { input: work.input },
        discard: false
      })

      if (isSuspended(result)) {
        yield* written(journal.suspend)

        return 'suspended' as const
      }

      if (Exit.isSuccess(result.exit)) {
        const output = yield* Schema.encodeUnknownEffect(Schema.toCodecJson(loop.output))(result.exit.value).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
          Effect.option
        )

        if (Option.isSome(output)) {
          yield* written(journal.finish({ status: 'completed', output: output.value }))

          return 'completed' as const
        }

        yield* written(journal.finish({ status: 'failed', failureSummary: 'Program output does not encode as JSON' }))

        return 'failed' as const
      }

      const lost = journalLoss(result.exit.cause)

      if (lost !== undefined) return yield* lost
      yield* written(journal.finish({ status: 'failed', failureSummary: describeFailure(result.exit.cause) }))

      return 'failed' as const
    })
  ).pipe(
    Effect.catchDefect(defect => (defect instanceof JournalWriteFailed ? Effect.fail(defect) : Effect.die(defect)))
  )

/** A Work Unit's lease as the Runner RPC calls carry it. */
export const programLease = (work: Pick<OrchestrationWorkUnit, 'id' | 'lease'>): ProgramLease => ({
  workUnitId: work.id,
  leaseOwnerId: work.lease.leaseOwnerId,
  runnerReplicaId: work.lease.runnerReplicaId,
  leaseId: work.lease.leaseId,
  attempt: work.lease.attempt,
  fencingToken: work.lease.fencingToken,
  capacitySlot: work.lease.capacitySlot
})

/** Run File uploads over the Runner RPC channel, under `lease`. */
export const rpcRunFiles = (
  rpc: Pick<ProgramRpcClient, 'createRunFile' | 'runFileParts' | 'completeRunFile'>,
  lease: ProgramLease
): RunFileClient => ({
  createRunFile: file => rpc.createRunFile({ lease, ...file }),
  runFileParts: request =>
    Effect.map(rpc.runFileParts({ lease, ...request, partNumbers: [...request.partNumbers] }), ({ parts }) => parts),
  completeRunFile: ({ parts, ...request }) =>
    rpc.completeRunFile({ lease, ...request, ...(parts === undefined ? undefined : { parts: [...parts] }) })
})

/** The program's ports over the Runner RPC channel, each call under the Work Unit's lease. */
export const rpcProgramPorts = (rpc: ProgramRpcClient, work: ProgramWorkUnit): ProgramPorts => {
  const lease = programLease(work)

  const journal: ProgramJournal = {
    recordActivity: entry => rpc.recordActivity({ lease, ...entry }),
    deferredDone: entry => rpc.deferredDone({ lease, ...entry }),
    scheduleClock: clock => rpc.scheduleClock({ lease, ...clock }),
    suspend: rpc.suspend({ lease }),
    finish: outcome => rpc.finishProgram({ lease, outcome })
  }

  const capabilities: ProgramCapabilities = {
    putQuestion: question =>
      rpc.putQuestion({
        lease,
        step: question.step,
        prompt: question.prompt,
        deferredName: question.deferredName,
        ...questionAdvice(question),
        ...(question.options === undefined ? undefined : { options: [...question.options] }),
        ...(question.answerSchema === undefined ? undefined : { answerSchema: question.answerSchema }),
        ...(question.humanOnly === true ? { humanOnly: true } : undefined),
        ...(question.default === undefined ? undefined : { default: question.default }),
        ...(question.auto === undefined ? undefined : { auto: question.auto }),
        ...(question.unattendedAuto === undefined ? undefined : { unattendedAuto: question.unattendedAuto }),
        ...(question.evidence === undefined ? undefined : { evidence: question.evidence }),
        ...(question.timeoutMillis === undefined ? undefined : { timeoutMillis: question.timeoutMillis }),
        ...(question.questions === undefined ? undefined : { questions: question.questions }),
        ...(question.to === undefined ? undefined : { to: question.to })
      }),
    putDecisionQuestion: question => rpc.putDecisionQuestion({ lease, ...question }),
    startVerification: verification =>
      rpc.startVerification({
        lease,
        step: verification.step,
        deferredName: verification.deferredName,
        ...(verification.revision === undefined ? undefined : { revision: verification.revision }),
        ...(verification.repoBindingId === undefined ? undefined : { repoBindingId: verification.repoBindingId }),
        ...(verification.checks === undefined ? undefined : { checks: [...verification.checks] }),
        ...(verification.tier === undefined ? undefined : { tier: verification.tier }),
        ...(verification.suggested === undefined ? undefined : { suggested: [...verification.suggested] }),
        ...(verification.extra === undefined ? undefined : { extra: [...verification.extra] }),
        ...(verification.rerunFailed === undefined ? undefined : { rerunFailed: verification.rerunFailed }),
        ...(verification.reuseProof === undefined ? undefined : { reuseProof: verification.reuseProof }),
        ...(verification.resourceClass === undefined ? undefined : { resourceClass: verification.resourceClass }),
        ...(verification.changedSince === undefined ? undefined : { changedSince: verification.changedSince }),
        ...(verification.measure === undefined ? undefined : { measure: verification.measure }),
        ...(verification.profile === undefined ? undefined : { profile: verification.profile }),
        ...(verification.resolve === undefined
          ? undefined
          : { resolve: { revisions: [...verification.resolve.revisions] } }),
        ...(verification.deploy === undefined ? undefined : { deploy: verification.deploy }),
        ...(verification.versions === undefined
          ? undefined
          : {
              versions: {
                ...verification.versions,
                ...(verification.versions.series === undefined
                  ? undefined
                  : { series: [...verification.versions.series] })
              }
            }),
        ...(verification.compare === undefined ? undefined : { compare: verification.compare }),
        ...(verification.profileChange === undefined ? undefined : { profileChange: verification.profileChange }),
        ...(verification.releaseBuild === undefined ? undefined : { releaseBuild: verification.releaseBuild }),
        ...(verification.train === undefined
          ? undefined
          : { train: { ...verification.train, heads: [...verification.train.heads] } }),
        ...(verification.surfaces === undefined ? undefined : { surfaces: verification.surfaces }),
        ...(verification.command === undefined
          ? undefined
          : {
              command: {
                ...verification.command,
                ...(verification.command.args === undefined ? undefined : { args: [...verification.command.args] }),
                ...(verification.command.secrets === undefined
                  ? undefined
                  : { secrets: [...verification.command.secrets] })
              }
            })
      }),
    startAgentStep: ({ secrets, ...step }) =>
      rpc.startAgentStep({ lease, ...step, ...(secrets === undefined ? undefined : { secrets: [...secrets] }) }),
    startCapture: capture => rpc.startCapture({ lease, ...capture }),
    awaitEvent: wait => rpc.awaitEvent({ lease, ...wait }),
    claimResource: claim => rpc.claimResource({ lease, ...claim }),
    stopLaunches: stop => rpc.stopLaunches({ lease, step: stop.step, deferredNames: [...stop.deferredNames] }),
    admitChild: ({ constraints, byId, ...child }) =>
      (byId === true ? rpc.admitChildById : rpc.admitChild)({
        lease,
        ...child,
        ...(constraints === undefined ? undefined : { constraints: [...constraints] })
      }),
    ...rpcRunFiles(rpc, lease),
    runHostStep: payload => rpc.runHostStep({ lease, ...payload })
  }

  return { journal, capabilities }
}
