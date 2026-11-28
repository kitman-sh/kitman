import {
  decodeJournalExit,
  encodeJournalExit,
  journalEntryBytes,
  journalEntryMaxBytes,
  type OrchestrationWorkUnit,
  type ProgramWorkUnit,
  RunFileRefused,
  runFileContentType,
  type RunFilePartUrl,
  type RunFileRecord,
  type RunFileUpload,
  type RunJournal
} from '@kitman/core'
import { sha256Hasher } from '@kitman/core/crypto'
import { type QuestionAdvice, questionAdvice } from '@kitman/core/question-recommendation'
import type { QuestionEvidence } from '@kitman/core/loop'
import {
  answerDeferred,
  childDeferred,
  eventDeferred,
  executeLoop,
  loopWorkflow,
  effectUnconfirmed,
  StepFailed,
  verifyDeferred,
  measureDeferred,
  resolveDeferred,
  deployDeferred,
  claimDeferred,
  letGoDeferred,
  type MeasureLaunch,
  type ResolveLaunch,
  type DeployLaunch,
  type ChangeRequestResult,
  type EventFilter,
  type OtherEvent,
  type FileRequest,
  type HostActivities,
  type IntegrationBranch,
  type LoopDefinition,
  type MergeResult,
  type ReleaseResult,
  type PlanTicket,
  type ProposeRequest,
  type TranscriptsResult,
  type AlertTaskResult,
  type PipelineStatus,
  type ReportPipelineResult,
  type ReviewThreads,
  type OpenChangeRequests,
  type OwnChangeRequests,
  type DraftUpdateRequest,
  type ProjectActivityResult,
  type RunFile,
  type LoopHost,
  type WriteBackMilestones,
  type SuggestedVerification,
  capabilitiesOf
} from '../loop'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import type * as Context from 'effect/Context'
import * as Data from 'effect/Data'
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
import { DurableClock, Workflow, WorkflowEngine } from 'effect/workflow'

type WriteBackMilestone = (typeof WriteBackMilestones)[number]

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
      readonly verification?: SuggestedVerification
      readonly default?: string
      readonly auto?: string
      readonly unattendedAuto?: string
      readonly evidence?: QuestionEvidence
      readonly timeoutMillis?: number
      readonly deferredName: string
    }
  ) => Effect.Effect<{ readonly questionId: string }, Error>
  readonly startVerification: (verification: {
    readonly step: string
    readonly deferredName: string
    readonly revision?: string
    readonly checks?: readonly string[]
    readonly suggested?: readonly SuggestedVerification[]
    readonly extra?: readonly SuggestedVerification[]
    readonly rerunFailed?: boolean
    readonly measure?: MeasureLaunch
    readonly resolve?: ResolveLaunch
    readonly deploy?: DeployLaunch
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
  }) => Effect.Effect<{ readonly stepAttemptId: string }, Error>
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
  }) => Effect.Effect<void, Error>
  readonly admitChild: (child: {
    readonly step: string
    readonly loop: string
    readonly input: Schema.Json
    readonly constraints?: readonly string[]
    readonly deferredName: string
  }) => Effect.Effect<{ readonly runId: string }, Error>
  readonly storeArtifact: (artifact: {
    readonly step: string
    readonly kind: string
    readonly title: string
    readonly text: string
    readonly data?: Schema.Json | undefined
    readonly fileIds?: readonly string[]
  }) => Effect.Effect<{ readonly artifactId: string }, Error>
  readonly createRunFile: (file: {
    readonly step: string
    readonly name: string
    readonly caption?: string
    readonly contentType: string
    readonly byteSize: number
    readonly sha256: string
  }) => Effect.Effect<{ readonly file: RunFileRecord; readonly upload?: RunFileUpload | undefined }, Error>
  readonly runFileParts: (request: {
    readonly fileId: string
    readonly partNumbers: readonly number[]
  }) => Effect.Effect<readonly (typeof RunFilePartUrl.Type)[], Error>
  readonly completeRunFile: (request: {
    readonly fileId: string
    readonly parts?: readonly { readonly partNumber: number; readonly etag: string }[]
  }) => Effect.Effect<RunFileRecord, Error>
  readonly recordNote: (note: {
    readonly step: string
    readonly text: string
    readonly artifactId?: string | undefined
    readonly kind?: 'note' | 'blocker' | undefined
  }) => Effect.Effect<void, Error>
  readonly performHostEffect: (request: {
    readonly step: string
    readonly effect:
      | {
          readonly kind: 'post_comment'
          readonly changeRequestId: string
          readonly body: string
          readonly threadId?: string
          readonly summary?: string
          readonly anchors?: readonly { readonly file: string; readonly line: number; readonly body: string }[]
        }
      | {
          readonly kind: 'change_request'
          readonly title: string
          readonly body: string
          readonly integration?: string
        }
      | {
          readonly kind: 'write_back'
          readonly milestone?: WriteBackMilestone
          readonly changeRequestUrl?: string
        }
  }) => Effect.Effect<ChangeRequestResult | undefined, Error>
  readonly createPlanTasks: (
    tickets: readonly PlanTicket[],
    projectId?: string,
    options?: { readonly builds?: boolean; readonly releases?: boolean; readonly planReviewed?: boolean }
  ) => Effect.Effect<readonly { readonly key: string; readonly taskId: string }[], Error>
  readonly alertTask: (request: {
    readonly step: string
    readonly fingerprint: string
    readonly title: string
    readonly windowHours: number
    readonly resolved?: boolean
    readonly priority?: 'urgent' | 'high' | 'medium' | 'low'
  }) => Effect.Effect<AlertTaskResult, Error>
  readonly readTranscripts: (request: {
    readonly step: string
    readonly days: number
    readonly teamId?: string
    readonly projectId?: string
    readonly fileIntoProjectId?: string
  }) => Effect.Effect<TranscriptsResult, Error>
  readonly pipelineStatus: (request: {
    readonly step: string
    readonly changeRequestId: string
  }) => Effect.Effect<PipelineStatus, Error>
  readonly reportPipeline: (request: {
    readonly step: string
    readonly changeRequestId: string
    readonly verification: string
  }) => Effect.Effect<ReportPipelineResult, Error>
  readonly reviewThreads: (request: {
    readonly step: string
    readonly changeRequestId: string
  }) => Effect.Effect<ReviewThreads, Error>
  readonly openChangeRequests: (request: {
    readonly step: string
    readonly authors: readonly [string, ...string[]]
  }) => Effect.Effect<OpenChangeRequests, Error>
  readonly ownChangeRequests: (request: { readonly step: string }) => Effect.Effect<OwnChangeRequests, Error>
  readonly propose: (request: { readonly step: string; readonly proposal: ProposeRequest }) => Effect.Effect<
    {
      readonly kind: 'memory' | 'task'
      readonly id: string
      readonly matched?: boolean
      readonly task?: { readonly id: string; readonly active: boolean }
    },
    Error
  >
  readonly readProject: (request: {
    readonly step: string
    readonly projectId: string
  }) => Effect.Effect<ProjectActivityResult, Error>
  readonly draftUpdate: (
    request: DraftUpdateRequest & { readonly step: string }
  ) => Effect.Effect<{ readonly id: string }, Error>
  readonly integrationBranch: (repoBindingId?: string, base?: boolean) => Effect.Effect<IntegrationBranch, Error>
  readonly mergeChangeRequest: (request: {
    readonly step: string
    readonly changeRequestId: string
    readonly head?: string
    readonly rebase?: boolean
  }) => Effect.Effect<MergeResult, Error>
  readonly closeChangeRequest: (request: {
    readonly step: string
    readonly number: string
    readonly head: string
    readonly note: string
  }) => Effect.Effect<{ readonly closed: boolean; readonly head?: string }, Error>
  readonly approveChangeRequest: (request: {
    readonly step: string
    readonly changeRequestId: string
    readonly head: string
    readonly summary: string
    readonly review?: string
    readonly carries?: string
    readonly reuses?: string
  }) => Effect.Effect<
    { readonly approved: true; readonly reviewId: string } | { readonly approved: false; readonly reason: string },
    Error
  >
  readonly rerunPipeline: (
    request: { readonly step: string } & (
      | { readonly changeRequestId: string }
      | { readonly ref: string; readonly all?: boolean }
    )
  ) => Effect.Effect<{ readonly head: string; readonly pipelines: number }, Error>
  readonly publishRelease: (request: {
    readonly step: string
    readonly tag: string
    readonly revision?: string
    readonly title: string
    readonly notes: string
  }) => Effect.Effect<ReleaseResult, Error>
}

export type ProgramPorts = { readonly journal: ProgramJournal; readonly capabilities: ProgramCapabilities }

/** The control plane refused a journal write, so this replica no longer owns the Run and must report nothing. */
export class JournalWriteFailed extends Data.TaggedError('JournalWriteFailed')<{ readonly cause: Error }> {
  override get message() {
    return `Journal write failed: ${this.cause.message}`
  }
}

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
        }),
      deferredResult: deferred =>
        Effect.suspend(() => {
          const entry = deferreds.get(deferred.name)

          return entry === undefined ? Effect.succeedNone : Effect.asSome(decoded(entry))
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

    const engine = WorkflowEngine.makeUnsafe(encoded)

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

/** A refusal of the request itself, as opposed to a lost lease or a failure of Kitman's. */
export const refusedStep = (cause: Error) => {
  if (isRunFileRefused(cause)) return true

  if ('code' in cause && (cause.code === 'capability_denied' || cause.code === 'step_refused')) return true

  return isRunnerRpcError(cause) && cause.status >= 400 && cause.status < 500 && !replayStatuses.has(cause.status)
}

/** Minutes a Step waits before each new ask for an effect Kitman could not confirm, about three hours in all. */
const unconfirmedWaits = [1, 2, 4, 8, 15, 30, 30, 30, 30, 30]

const unconfirmedClocks = (step: string) =>
  unconfirmedWaits.map((minutes, wait) =>
    DurableClock.make({ name: `${step}/unconfirmed/${wait + 1}`, duration: `${minutes} minutes` })
  )

/**
 * A Step's durable waits, inside its Activity: the program suspends rather than crashes, and the replay asks once, past
 * the waits already over.
 */
const unconfirmedWaiting = (step: string) =>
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

    const clocks = unconfirmedClocks(step)
    let over = 0

    for (const clock of clocks) {
      if (Option.isNone(yield* inWorkflow(engine.value.deferredResult(clock.deferred)))) break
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
export const requested = <A, R>(step: string, request: Effect.Effect<A, Error, R>) => {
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

  return Effect.flatMap(unconfirmedWaiting(step), waiting => ask(waiting, waiting.over)).pipe(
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
        ...(launch.verification === undefined ? undefined : { verification: launch.verification }),
        ...(launch.default === undefined ? undefined : { default: launch.default }),
        ...(launch.auto === undefined ? undefined : { auto: launch.auto }),
        ...(launch.unattendedAuto === undefined ? undefined : { unattendedAuto: launch.unattendedAuto }),
        ...(launch.evidence === undefined ? undefined : { evidence: launch.evidence }),
        ...(launch.timeoutMillis === undefined ? undefined : { timeoutMillis: launch.timeoutMillis })
      })
    ).pipe(Effect.asVoid),
  startVerification: launch =>
    requested(
      launch.step,
      capabilities.startVerification({
        step: launch.step,
        deferredName: (launch.deploy !== undefined
          ? deployDeferred
          : launch.resolve !== undefined
            ? resolveDeferred
            : launch.measure === undefined
              ? verifyDeferred
              : measureDeferred)(launch.step).name,
        ...(launch.revision === undefined ? undefined : { revision: launch.revision }),
        ...(launch.checks === undefined ? undefined : { checks: launch.checks }),
        ...(launch.suggested === undefined ? undefined : { suggested: launch.suggested }),
        ...(launch.extra === undefined ? undefined : { extra: launch.extra }),
        ...(launch.rerunFailed === undefined ? undefined : { rerunFailed: launch.rerunFailed }),
        ...(launch.measure === undefined ? undefined : { measure: launch.measure }),
        ...(launch.resolve === undefined ? undefined : { resolve: launch.resolve }),
        ...(launch.deploy === undefined ? undefined : { deploy: launch.deploy })
      })
    ).pipe(Effect.asVoid),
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
        ...(launch.mergeTarget === undefined ? undefined : { mergeTarget: launch.mergeTarget })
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
        deferredName: childDeferred(launch.step).name
      })
    ).pipe(Effect.asVoid),
  claimResource: launch =>
    requested(
      launch.step,
      capabilities.claimResource({
        step: launch.step,
        deferredName: (launch.action === 'let_go' ? letGoDeferred : claimDeferred)(launch.step).name,
        resource: launch.resource,
        action: launch.action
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

/** Hashes the file at `path`, uploads it straight to storage and completes it; its status says whether Kitman kept it. */
export const uploadRunFile = (
  files: RunFileClient,
  file: { readonly step: string; readonly name: string; readonly path: string; readonly caption?: string | undefined }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const contentType = runFileContentType(file.name)
    const byteSize = Number((yield* fs.stat(file.path)).size)
    const hash = sha256Hasher()

    yield* Stream.runForEach(fs.stream(file.path), chunk => Effect.sync(() => hash.update(chunk)))

    const { file: slotted, upload } = yield* files.createRunFile({
      step: file.step,
      name: file.name,
      ...(file.caption === undefined ? undefined : { caption: file.caption }),
      contentType,
      byteSize,
      sha256: hash.digest('hex')
    })

    if (upload === undefined) return slotted

    return yield* upload.kind === 'single'
      ? readRange(file.path, 0, byteSize).pipe(
          Effect.flatMap(body => put(upload, contentType, body)),
          Effect.andThen(files.completeRunFile({ fileId: slotted.id }))
        )
      : Effect.flatMap(uploadParts(files, file.path, contentType, slotted.id, upload), parts =>
          files.completeRunFile({ fileId: slotted.id, parts })
        )
  })

/** Reads and hashes a file the program wrote, uploads it straight to storage, and keeps it on the Run. */
const keepFile = (
  files: RunFileClient,
  step: string,
  { path, caption }: typeof FileRequest.Type
): Effect.Effect<RunFile, StepFailed, FileServices> =>
  Effect.gen(function* () {
    const kept = yield* uploadRunFile(files, { step, name: path.split('/').at(-1) ?? path, path, caption }).pipe(
      Effect.catch(cause =>
        isPlatformError(cause)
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

const runnerActivities = (
  capabilities: ProgramCapabilities,
  services: Context.Context<FileServices>
): HostActivities => ({
  changeRequest: {
    run: (request, step) =>
      requested(
        step,
        capabilities.performHostEffect({
          step,
          effect: {
            kind: 'change_request',
            title: request.title,
            body: request.body,
            ...(request.integration === undefined ? undefined : { integration: request.integration })
          }
        })
      ).pipe(
        Effect.filterOrFail(
          (opened): opened is ChangeRequestResult => opened !== undefined,
          () => new StepFailed({ step, reason: 'Kitman opened no ChangeRequest' })
        )
      )
  },
  writeBack: {
    run: (request, step) =>
      requested(
        step,
        capabilities.performHostEffect({
          step,
          effect: {
            kind: 'write_back',
            ...(request.milestone === undefined ? undefined : { milestone: request.milestone }),
            ...(request.changeRequestUrl === undefined ? undefined : { changeRequestUrl: request.changeRequestUrl })
          }
        })
      ).pipe(Effect.asVoid)
  },
  artifact: {
    run: ({ files, ...request }, step) =>
      requested(
        step,
        capabilities.storeArtifact({
          step,
          ...request,
          ...(files === undefined ? undefined : { fileIds: files.map(shown => shown.id) })
        })
      )
  },
  file: { run: (request, step) => keepFile(capabilities, step, request).pipe(Effect.provideContext(services)) },
  note: { run: (request, step) => requested(step, capabilities.recordNote({ step, ...request })) },
  createTasks: {
    run: (request, step) =>
      requested(
        step,
        Effect.map(
          capabilities.createPlanTasks(request.tickets, request.projectId, {
            ...(request.builds === undefined ? undefined : { builds: request.builds }),
            ...(request.releases === undefined ? undefined : { releases: request.releases }),
            ...(request.planReviewed === undefined ? undefined : { planReviewed: request.planReviewed })
          }),
          tasks => ({ tasks })
        )
      )
  },
  alertTask: { run: (request, step) => requested(step, capabilities.alertTask({ step, ...request })) },
  integrationBranch: {
    run: (request, step) => requested(step, capabilities.integrationBranch(request.repoBindingId, request.base))
  },
  transcripts: { run: (request, step) => requested(step, capabilities.readTranscripts({ step, ...request })) },
  changeRequestRead: {
    pipeline: (request, step) => requested(step, capabilities.pipelineStatus({ step, ...request })),
    reviewThreads: (request, step) => requested(step, capabilities.reviewThreads({ step, ...request })),
    opened: (request, step) => requested(step, capabilities.openChangeRequests({ step, ...request })),
    own: step => requested(step, capabilities.ownChangeRequests({ step }))
  },
  propose: { run: (proposal, step) => requested(step, capabilities.propose({ step, proposal })) },
  projectActivity: { run: (request, step) => requested(step, capabilities.readProject({ step, ...request })) },
  draftUpdate: { run: (request, step) => requested(step, capabilities.draftUpdate({ step, ...request })) },
  mergeChangeRequest: {
    run: (request, step) => requested(step, capabilities.mergeChangeRequest({ step, ...request })),
    close: (request, step) => requested(step, capabilities.closeChangeRequest({ step, ...request })),
    rerun: (request, step) => requested(step, capabilities.rerunPipeline({ step, ...request })),
    report: (request, step) => requested(step, capabilities.reportPipeline({ step, ...request })),
    approve: (request, step) => requested(step, capabilities.approveChangeRequest({ step, ...request }))
  },
  release: {
    run: ({ revision, ...request }, step) =>
      requested(
        step,
        capabilities.publishRelease({ step, ...request, ...(revision === undefined ? undefined : { revision }) })
      )
  },
  comment: {
    run: (request, step) =>
      requested(step, capabilities.performHostEffect({ step, effect: { kind: 'post_comment', ...request } })).pipe(
        Effect.asVoid
      )
  }
})

const describeFailure = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)

  const summary =
    error instanceof Error
      ? '_tag' in error
        ? `${String(error._tag)}: ${error.message}`
        : error.message
      : String(error)

  return summary.slice(0, 4_000) || 'Program failed'
}

const journalLoss = (cause: Cause.Cause<unknown>) =>
  cause.reasons.flatMap(reason =>
    Cause.isDieReason(reason) && reason.defect instanceof JournalWriteFailed ? [reason.defect] : []
  )[0]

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
        activities: runnerActivities(capabilities, services),
        granted: new Set(capabilitiesOf(loop).filter(capability => work.granted.includes(capability)))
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
        ...(question.verification === undefined ? undefined : { verification: question.verification }),
        ...(question.default === undefined ? undefined : { default: question.default }),
        ...(question.auto === undefined ? undefined : { auto: question.auto }),
        ...(question.unattendedAuto === undefined ? undefined : { unattendedAuto: question.unattendedAuto }),
        ...(question.evidence === undefined ? undefined : { evidence: question.evidence }),
        ...(question.timeoutMillis === undefined ? undefined : { timeoutMillis: question.timeoutMillis })
      }),
    startVerification: verification =>
      rpc.startVerification({
        lease,
        step: verification.step,
        deferredName: verification.deferredName,
        ...(verification.revision === undefined ? undefined : { revision: verification.revision }),
        ...(verification.checks === undefined ? undefined : { checks: [...verification.checks] }),
        ...(verification.suggested === undefined ? undefined : { suggested: [...verification.suggested] }),
        ...(verification.extra === undefined ? undefined : { extra: [...verification.extra] }),
        ...(verification.rerunFailed === undefined ? undefined : { rerunFailed: verification.rerunFailed }),
        ...(verification.measure === undefined ? undefined : { measure: verification.measure }),
        ...(verification.resolve === undefined
          ? undefined
          : { resolve: { revisions: [...verification.resolve.revisions] } }),
        ...(verification.deploy === undefined ? undefined : { deploy: verification.deploy })
      }),
    startAgentStep: ({ secrets, ...step }) =>
      rpc.startAgentStep({ lease, ...step, ...(secrets === undefined ? undefined : { secrets: [...secrets] }) }),
    awaitEvent: wait => rpc.awaitEvent({ lease, ...wait }),
    claimResource: claim => rpc.claimResource({ lease, ...claim }),
    admitChild: ({ constraints, ...child }) =>
      rpc.admitChild({
        lease,
        ...child,
        ...(constraints === undefined ? undefined : { constraints: [...constraints] })
      }),
    storeArtifact: ({ fileIds, ...artifact }) =>
      rpc.storeArtifact({ lease, ...artifact, ...(fileIds === undefined ? undefined : { fileIds: [...fileIds] }) }),
    ...rpcRunFiles(rpc, lease),
    recordNote: note => rpc.recordNote({ lease, ...note }),
    performHostEffect: request => rpc.performHostEffect({ lease, ...request, waitsWhenUnconfirmed: true }),
    createPlanTasks: (tickets, projectId, options) =>
      rpc.createPlanTasks({
        lease,
        ...(projectId === undefined ? undefined : { projectId }),
        ...options,
        tickets: tickets.map(ticket => ({
          key: ticket.key,
          title: ticket.title,
          body: ticket.body,
          acceptanceCriteria: ticket.acceptanceCriteria,
          ...(ticket.promise === undefined ? undefined : { promise: ticket.promise }),
          ...(ticket.outOfScope === undefined ? undefined : { outOfScope: ticket.outOfScope }),
          blockedBy: ticket.blockedBy,
          ...(ticket.outcome === undefined ? undefined : { outcome: ticket.outcome }),
          ...(ticket.repoBindingId === undefined ? undefined : { repoBindingId: ticket.repoBindingId })
        }))
      }),
    integrationBranch: (repoBindingId, base) =>
      base === true
        ? rpc.deliveryBase({ lease })
        : rpc.integrationBranch({ lease, ...(repoBindingId === undefined ? undefined : { repoBindingId }) }),
    alertTask: request => rpc.alertTask({ lease, ...request }),
    readTranscripts: request => rpc.readTranscripts({ lease, ...request }),
    pipelineStatus: request => rpc.pipelineStatus({ lease, ...request }),
    reportPipeline: request => rpc.reportPipeline({ lease, ...request }),
    reviewThreads: request => rpc.reviewThreads({ lease, ...request }),
    openChangeRequests: request => rpc.openChangeRequests({ lease, ...request }),
    ownChangeRequests: request => rpc.ownChangeRequests({ lease, ...request }),
    propose: ({ step, proposal }) =>
      rpc.propose({
        lease,
        step,
        proposal:
          proposal.kind === 'memory'
            ? { ...proposal, citations: [...proposal.citations] }
            : {
                kind: 'task',
                title: proposal.title,
                description: proposal.description,
                ...(proposal.teamId === undefined ? undefined : { teamId: proposal.teamId }),
                ...(proposal.projectId === undefined ? undefined : { projectId: proposal.projectId }),
                ...(proposal.key === undefined ? undefined : { key: proposal.key }),
                citations: [...proposal.citations]
              }
      }),
    readProject: request => rpc.readProject({ lease, ...request }),
    draftUpdate: ({ writtenFrom, ...request }) =>
      rpc.draftUpdate({
        lease,
        ...request,
        writtenFrom: {
          runs: writtenFrom.runs,
          taskChanges: writtenFrom.taskChanges,
          ...(writtenFrom.since === undefined ? undefined : { since: writtenFrom.since })
        }
      }),
    mergeChangeRequest: request => rpc.mergeChangeRequest({ lease, ...request, waitsWhenUnconfirmed: true }),
    closeChangeRequest: request => rpc.closeChangeRequest({ lease, ...request }),
    approveChangeRequest: request => rpc.approveChangeRequest({ lease, ...request }),
    rerunPipeline: request => rpc.rerunPipeline({ lease, ...request }),
    publishRelease: request => rpc.publishRelease({ lease, ...request, waitsWhenUnconfirmed: true })
  }

  return { journal, capabilities }
}
