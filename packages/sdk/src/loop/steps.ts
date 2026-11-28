import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { Activity, DurableDeferred } from 'effect/workflow'
import {
  type QuestionAdvice,
  questionAdvice,
  type QuestionOption,
  recommendationProblem,
  splitQuestionOptions
} from '@kitman/core/question-recommendation'
import { type QuestionEvidence, recommendedDefault } from '@kitman/core/loop'
import type { MeasurePlan } from '@kitman/core/work-unit'
import { VerifyResult } from './evidence'
import {
  LoopCapabilities,
  jsonSchemaOf,
  type EventFilter,
  type LoopCapability,
  type LoopDefinition,
  type LoopSchema
} from './define'

export class StepFailed extends Schema.TaggedError<StepFailed>()('StepFailed', {
  step: Schema.String,
  reason: Schema.String,
  /** Kitman's code for a refused request, to tell one refusal from another without reading its text. */
  code: Schema.optional(Schema.String)
}) {
  override get message() {
    return `Step "${this.step}" failed: ${this.reason}`
  }
}

/** Kitman's code for a forge effect it could not confirm, which its next ask looks up before making again. */
export const effectUnconfirmed = 'effect_unconfirmed'

export class OutputInvalid extends Schema.TaggedError<OutputInvalid>()('OutputInvalid', {
  step: Schema.String,
  message: Schema.String
}) {}

export class QuestionRefused extends Schema.TaggedError<QuestionRefused>()('QuestionRefused', {
  step: Schema.String,
  answer: Schema.String,
  options: Schema.Array(Schema.String)
}) {}

export class WaitTimedOut extends Schema.TaggedError<WaitTimedOut>()('WaitTimedOut', {
  step: Schema.String,
  event: Schema.String
}) {}

/** The ChangeRequest a wait was on was closed or merged before the Event it waited for came. */
export class ChangeRequestClosed extends Schema.TaggedError<ChangeRequestClosed>()('ChangeRequestClosed', {
  step: Schema.String,
  merged: Schema.Boolean
}) {}

export class ChildFailed extends Schema.TaggedError<ChildFailed>()('ChildFailed', {
  step: Schema.String,
  loop: Schema.String,
  reason: Schema.String
}) {
  override get message() {
    return `Child Run of "${this.loop}" for Step "${this.step}" failed: ${this.reason}`
  }
}

export class CapabilityDenied extends Schema.TaggedError<CapabilityDenied>()('CapabilityDenied', {
  step: Schema.String,
  capability: Schema.Literals(LoopCapabilities),
  /** A Secret the Step names that its Loop does not declare. */
  secret: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    return this.secret === undefined
      ? `Step "${this.step}" needs the "${this.capability}" capability, which this Run was not granted`
      : `Step "${this.step}" names the Secret "${this.secret}", which its Loop does not declare`
  }
}

export class DuplicateStep extends Schema.TaggedError<DuplicateStep>()('DuplicateStep', {
  step: Schema.String
}) {}

export class InputInvalid extends Schema.TaggedError<InputInvalid>()('InputInvalid', {
  loop: Schema.String,
  message: Schema.String
}) {}

export const LoopEvent = Schema.Struct({ type: Schema.String, payload: Schema.Record(Schema.String, Schema.Json) })

export type LoopEvent = typeof LoopEvent.Type

export type StepKind =
  | 'agent_work'
  | 'ask'
  | 'call'
  | 'wait_for'
  | 'verify'
  | 'change_request'
  | 'write_back'
  | 'artifact'
  | 'file'
  | 'note'
  | 'comment'
  | 'create_tasks'
  | 'integration_branch'
  | 'merge_change_request'
  | 'approve_change_request'
  | 'close_change_request'
  | 'rerun_pipeline'
  | 'report_pipeline'
  | 'release'
  | 'transcripts'
  | 'propose'
  | 'project_activity'
  | 'draft_update'
  | 'pipeline_status'
  | 'review_threads'
  | 'open_change_requests'
  | 'own_change_requests'
  | 'measure'
  | 'claim'
  | 'let_go'

/** A Step a Run took, as its program saw it. */
export type StepRecord =
  | { readonly name: string; readonly kind: StepKind; readonly status: 'succeeded'; readonly result: unknown }
  | { readonly name: string; readonly kind: StepKind; readonly status: 'failed'; readonly error: unknown }

/** One execution of a Run's program; a replay starts a fresh one. */
export class LoopRun extends Context.Service<
  LoopRun,
  {
    readonly loop: string
    readonly agents: { readonly [role: string]: string }
    readonly granted: ReadonlySet<LoopCapability>
    /** The Secrets the Loop declares. */
    readonly secrets: ReadonlySet<string>
    readonly names: Set<string>
    readonly steps: StepRecord[]
  }
>()('@kitman-sh/sdk/loop/LoopRun') {}

type Launch = { readonly step: string; readonly token: DurableDeferred.Token }

export type AgentWorkLaunch = Launch & {
  /** The journal name its Output resolves; a base sync's starts with `sync/`. */
  readonly deferredName: string
  readonly role: string
  readonly agent: string
  readonly prompt: string
  /** The skill the Step runs, whose body Kitman puts ahead of the prompt. */
  readonly skill?: string
  /** JSON Schema the Output must match. */
  readonly output: Schema.Json
  /** Secrets for the agent's sandbox environment. */
  readonly secrets?: readonly string[]
  /** The Step's time budget across its attempts. */
  readonly timeoutMillis?: number
  /** The branch whose head the Runner merges into the checkout before the agent starts. */
  readonly mergeTarget?: string
}

/** A verification a human may approve for the repository; only `verify`'s `suggested` and `extra` run it before they do. */
export type SuggestedVerification = {
  readonly name: string
  readonly command: string
  readonly workingDirectory?: string
}

export type QuestionLaunch = Launch &
  QuestionAdvice & {
    readonly prompt: string
    readonly options?: readonly string[]
    /** Taken when the Run is unattended, or when nobody answers within `timeoutMillis`. */
    readonly default?: string
    /** Taken at once, with nobody asked, when the Run's Team delivers in full auto. */
    readonly auto?: string
    /** Taken at once, with nobody asked, when the Run's Team delivers in full auto and nobody attends the Run. */
    readonly unattendedAuto?: string
    /** What a full-auto answer relies on, recorded with it when full auto takes it. */
    readonly evidence?: QuestionEvidence
    readonly timeoutMillis?: number
    /** Approving the Question approves this verification. */
    readonly verification?: SuggestedVerification
  }

export type VerificationLaunch = Launch & {
  /** The Run's head when left out. */
  readonly revision?: string
  /** Approved verifications by name; all of them when left out. */
  readonly checks?: readonly string[]
  /** Run in place of approved checks when the repository has none approved, labelled as suggested. */
  readonly suggested?: readonly SuggestedVerification[]
  /** Run besides the approved checks, labelled as suggested, such as the test that reproduces a bug. */
  readonly extra?: readonly SuggestedVerification[]
  /** Runs a check again whose evidence at the tree failed, rather than reusing that failure; passed evidence is still reused. */
  readonly rerunFailed?: boolean
  /** Benchmarks the revision against `base` (the Run's base branch head when left out) in place of checks. */
  readonly measure?: MeasureLaunch
  /** Resolves revisions to the commits they name now, in place of checks. */
  readonly resolve?: ResolveLaunch
  /** Deploys a release tag with the repository's `.kitman/deploy`, in place of checks. */
  readonly deploy?: DeployLaunch
}

export type ResolveLaunch = { readonly revisions: readonly string[] }

export type DeployLaunch = { readonly tag: string; readonly previousTag?: string }

export type MeasureLaunch = {
  readonly base?: string
  readonly plan: MeasurePlan
  readonly samples: number
  readonly calibrate: boolean
}

export type ClaimLaunch = Launch & {
  readonly resource: string
  readonly action: 'claim' | 'take_over' | 'let_go'
}

export type ChildLaunch = Launch & {
  readonly loop: string
  readonly input: Schema.Json
  /** Constraints the Child Run's Intent starts with besides its parent's, spelled as a person spells one. */
  readonly constraints?: readonly string[]
}

/** An Event that settles a wait besides its own, with its own filter and `since`. */
export type OtherEvent = { readonly event: string; readonly filter?: EventFilter; readonly since?: string }

export type EventWaitLaunch = Launch & {
  readonly event: string
  readonly filter?: EventFilter
  readonly timeoutMillis: number
  readonly since?: string
  readonly or?: readonly OtherEvent[]
}

/**
 * What Kitman lends a program: each launch hands Kitman a deferred token, and Kitman resolves it with the
 * Output, answer, child result or Event.
 */
export class LoopHost extends Context.Service<
  LoopHost,
  {
    readonly startAgentWork: (launch: AgentWorkLaunch) => Effect.Effect<void, StepFailed>
    readonly putQuestion: (launch: QuestionLaunch) => Effect.Effect<void, StepFailed>
    readonly admitChild: (launch: ChildLaunch) => Effect.Effect<void, StepFailed>
    readonly awaitEvent: (launch: EventWaitLaunch) => Effect.Effect<void, StepFailed>
    readonly startVerification: (launch: VerificationLaunch) => Effect.Effect<void, StepFailed>
    readonly claimResource: (launch: ClaimLaunch) => Effect.Effect<void, StepFailed>
  }
>()('@kitman-sh/sdk/loop/LoopHost') {}

/** The journal entry an agent Step's Output resolves, by its full name. */
export const agentDeferredNamed = (deferredName: string) =>
  DurableDeferred.make(deferredName, { success: Schema.Json, error: StepFailed })

export const agentWorkDeferred = (step: string) => agentDeferredNamed(`agent_work/${step}`)

/** A base sync's agent Step, named apart so the host hands it no steers or Corrections meant for the work. */
export const syncDeferred = (step: string) => agentDeferredNamed(`sync/${step}`)

export const answerDeferred = (step: string) =>
  DurableDeferred.make(`ask/${step}`, { success: Schema.String, error: StepFailed })

export const childDeferred = (step: string) =>
  DurableDeferred.make(`call/${step}`, { success: Schema.Json, error: ChildFailed })

export const eventDeferred = (step: string) =>
  DurableDeferred.make(`wait_for/${step}`, { success: LoopEvent, error: WaitTimedOut })

export const verifyDeferred = (step: string) =>
  DurableDeferred.make(`verify/${step}`, { success: VerifyResult, error: StepFailed })

const recordStep = (name: string, kind: StepKind, exit: Exit.Exit<unknown, unknown>): StepRecord | undefined => {
  if (Exit.isSuccess(exit)) return { name, kind, status: 'succeeded', result: exit.value }

  // A suspended program is interrupted; the Step is taken on replay.
  if (Cause.hasInterruptsOnly(exit.cause)) return undefined

  return { name, kind, status: 'failed', error: Cause.squash(exit.cause) }
}

/** Claims the Step name for this Run and checks its capability before running it. */
export const takeStep = <A, E, R>(
  name: string,
  kind: StepKind,
  capability: LoopCapability | undefined,
  body: Effect.Effect<A, E, R>
): Effect.Effect<A, E | DuplicateStep | CapabilityDenied, R | LoopRun> =>
  Effect.gen(function* () {
    const run = yield* LoopRun

    if (run.names.has(name)) return yield* new DuplicateStep({ step: name })

    if (capability !== undefined && !run.granted.has(capability))
      return yield* new CapabilityDenied({ step: name, capability })
    run.names.add(name)

    return yield* body.pipe(
      Effect.onExit(exit =>
        Effect.sync(() => {
          const record = recordStep(name, kind, exit)

          if (record !== undefined) run.steps.push(record)
        })
      )
    )
  })

/** An Activity that only launches; its result arrives through the Step's deferred. */
export const launch = <Success extends Schema.Constraint, Error extends Schema.Constraint>(
  deferred: DurableDeferred.DurableDeferred<Success, Error>,
  start: (host: LoopHost['Service'], token: DurableDeferred.Token) => Effect.Effect<void, StepFailed>
) =>
  Activity.make({
    name: deferred.name,
    error: StepFailed,
    execute: Effect.gen(function* () {
      return yield* start(yield* LoopHost, yield* DurableDeferred.token(deferred))
    })
  })

const toJson = <T>(step: string, schema: LoopSchema<T>, value: T) =>
  Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(value).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.mapError(error => new StepFailed({ step, reason: error.message }))
  )

/**
 * An agent does one named Step and submits an Output that decodes against `output`. The named `secrets`, which the
 * Loop must declare, are in its sandbox's environment. With `timeout`, the Step fails once it has run that long, across
 * its attempts, and its agent is stopped. Without one, the Runner stops its agent after 30 minutes. With `skill`, the
 * Step runs that skill of the Run's Kits as a person runs a slash command: its body comes ahead of the prompt.
 */
export const agentWork = <Out>(name: string, options: AgentWorkOptions<Out>) =>
  agentWorkAs(agentWorkDeferred, name, options)

type AgentWorkOptions<Out> = {
  readonly agent: string
  readonly prompt: string
  readonly skill?: string
  readonly output: LoopSchema<Out>
  readonly secrets?: readonly string[]
  readonly timeout?: Duration.Input
}

/** `agentWork` journaled under `deferredOf(name)`, as a base sync is. */
export const agentWorkAs = <Out>(
  deferredOf: (step: string) => ReturnType<typeof agentDeferredNamed>,
  name: string,
  options: AgentWorkOptions<Out> & {
    readonly mergeTarget?: string
    /** What the agent is asked to submit, when Kitman adds to it before `output` decodes it. */
    readonly answer?: LoopSchema<unknown>
  }
) =>
  takeStep(
    name,
    'agent_work',
    'agent_work',
    Effect.gen(function* () {
      const run = yield* LoopRun
      const agent = run.agents[options.agent]
      const undeclared = options.secrets?.find(secret => !run.secrets.has(secret))

      if (undeclared !== undefined)
        return yield* new CapabilityDenied({ step: name, capability: 'agent_work', secret: undeclared })

      if (agent === undefined)
        return yield* new StepFailed({ step: name, reason: `Agent role "${options.agent}" is not declared` })
      const deferred = deferredOf(name)

      const output = yield* jsonSchemaOf(run.loop, options.answer ?? options.output).pipe(
        Effect.mapError(error => new StepFailed({ step: name, reason: error.message }))
      )

      yield* launch(deferred, (host, token) =>
        host.startAgentWork({
          step: name,
          deferredName: deferred.name,
          role: options.agent,
          agent,
          prompt: options.prompt,
          ...(options.skill === undefined ? undefined : { skill: options.skill }),
          output,
          ...(options.secrets === undefined ? undefined : { secrets: options.secrets }),
          ...(options.timeout === undefined
            ? undefined
            : { timeoutMillis: Duration.toMillis(Duration.fromInputUnsafe(options.timeout)) }),
          ...(options.mergeTarget === undefined ? undefined : { mergeTarget: options.mergeTarget }),
          token
        })
      )

      const submitted = yield* DurableDeferred.await(deferred)

      return yield* Schema.decodeEffect(Schema.toCodecJson(options.output))(submitted).pipe(
        Effect.mapError(error => new OutputInvalid({ step: name, message: error.message }))
      )
    })
  )

/**
 * `agentWork` that, when the Output fails to decode, runs once more as `<name>:again` with why in its brief: a planner
 * whose tickets block each other in a cycle is sent back once with the reason.
 */
export const agentWorkOnce = <Out>(name: string, options: Parameters<typeof agentWork<Out>>[1]) =>
  agentWork(name, options).pipe(
    Effect.catchTag('OutputInvalid', invalid =>
      agentWork(`${name}:again`, {
        ...options,
        prompt: `${options.prompt}\n\nYour last Output was refused: ${invalid.message}. Give it again in the right shape.`
      })
    )
  )

/**
 * What the Run takes when nobody answers: at once when nobody is attending (a Schedule or an Event started it), else
 * once `timeout` passes, never sooner than a minute. With no `default`, that is the recommended answer when it is safe to
 * store; `null` makes the Question wait for a person, as one that only a person may approve should.
 */
type Fallback<Value extends string> = {
  readonly default?: Value | null
  readonly timeout?: Duration.Input
  /**
   * The answer Kitman takes at once, asking nobody, when the Run's Team delivers in full auto. Only for a decision a
   * full-auto Team has handed to the Loop, such as merging a change its Review passed.
   */
  readonly auto?: Value
  /**
   * The answer Kitman takes at once, asking nobody, when the Run's Team delivers in full auto and nobody attends the
   * Run, as when full auto started it. A Run a person started still asks them.
   */
  readonly unattendedAuto?: Value
  /**
   * What a full-auto answer relies on, such as the approval it relied on and the head it acted on, recorded with the
   * answer when full auto takes it.
   */
  readonly evidence?: QuestionEvidence
}

/** The answer the Loop would pick and why, in one or two sentences. */
type Recommended<Value extends string> = {
  readonly recommended: Value
  readonly recommendationReason: string
}

type InformationOnly = {
  readonly informationOnly: true
  readonly recommendationReason: string
}

type OptionValue<Option> = Option extends { readonly value: infer Value extends string } ? Value : Option

type Question<Options extends readonly QuestionOption[]> =
  | ({ readonly prompt: string; readonly options: Options } & Recommended<OptionValue<Options[number]>> &
      Fallback<OptionValue<Options[number]>>)
  | ({ readonly prompt: string; readonly freeText: true } & (Recommended<string> | InformationOnly) & Fallback<string>)

/**
 * Puts a Question to a human; an answer outside `options` is refused. Keep the prompt to the context and the decision:
 * an option can carry a short `description` of its trade-off, and every Question recommends an answer and says why.
 */
export const ask = <const Options extends readonly QuestionOption[]>(name: string, question: Question<Options>) =>
  takeStep(
    name,
    'ask',
    'ask',
    Effect.gen(function* () {
      const deferred = answerDeferred(name)
      const offered = 'options' in question ? splitQuestionOptions(question.options) : undefined
      const options = offered?.options
      const recommended = 'recommended' in question ? question.recommended : undefined
      const informationOnly = 'informationOnly' in question ? question.informationOnly : undefined

      const advice = questionAdvice({
        ...offered,
        ...(recommended === undefined ? undefined : { recommended }),
        recommendationReason: question.recommendationReason,
        ...(informationOnly === undefined ? undefined : { informationOnly })
      })

      const refused = recommendationProblem({ ...advice, ...(options === undefined ? undefined : { options }) })

      if (refused !== undefined) return yield* new StepFailed({ step: name, reason: refused })

      const fallback =
        question.default === undefined ? recommendedDefault(recommended) : (question.default ?? undefined)

      if (fallback !== undefined && options !== undefined && !options.includes(fallback))
        return yield* new QuestionRefused({ step: name, answer: fallback, options })

      if (question.auto !== undefined && options !== undefined && !options.includes(question.auto))
        return yield* new QuestionRefused({ step: name, answer: question.auto, options })

      if (question.unattendedAuto !== undefined && options !== undefined && !options.includes(question.unattendedAuto))
        return yield* new QuestionRefused({ step: name, answer: question.unattendedAuto, options })

      yield* launch(deferred, (host, token) =>
        host.putQuestion({
          step: name,
          prompt: question.prompt,
          ...(options === undefined ? undefined : { options }),
          ...advice,
          ...(fallback === undefined ? undefined : { default: fallback }),
          ...(question.auto === undefined ? undefined : { auto: question.auto }),
          ...(question.unattendedAuto === undefined ? undefined : { unattendedAuto: question.unattendedAuto }),
          ...(question.evidence === undefined ? undefined : { evidence: question.evidence }),
          ...(question.timeout === undefined
            ? undefined
            : { timeoutMillis: Duration.toMillis(Duration.fromInputUnsafe(question.timeout)) }),
          token
        })
      )

      const answer = yield* DurableDeferred.await(deferred)

      if (options === undefined) {
        // SAFETY: a free-text Question sets no `Options`, so its value type is a plain string.
        return answer as OptionValue<Options[number]>
      }

      // SAFETY: the values are the options' own, which `Options` types.
      const offeredAnswer = options.find(option => option === answer) as OptionValue<Options[number]> | undefined

      if (offeredAnswer === undefined) return yield* new QuestionRefused({ step: name, answer, options })

      return offeredAnswer
    })
  )

/**
 * Starts a Child Run of `loop`, a Loop or its id and schemas, and awaits its output. Its Intent carries its parent's
 * constraints and any in `options.constraints`.
 */
export const call = <In, Out>(
  name: string,
  loop: Pick<LoopDefinition<In, Out, unknown>, 'id' | 'input' | 'output'>,
  input: In,
  options?: { readonly constraints?: readonly string[] }
) =>
  takeStep(
    name,
    'call',
    'call',
    Effect.gen(function* () {
      const deferred = childDeferred(name)
      const encoded = yield* toJson(name, loop.input, input)

      const constraints = options?.constraints ?? []

      yield* launch(deferred, (host, token) =>
        host.admitChild({
          step: name,
          loop: loop.id,
          input: encoded,
          ...(constraints.length === 0 ? undefined : { constraints }),
          token
        })
      )

      const result = yield* DurableDeferred.await(deferred)

      return yield* Schema.decodeEffect(Schema.toCodecJson(loop.output))(result).pipe(
        Effect.mapError(error => new ChildFailed({ step: name, loop: loop.id, reason: error.message }))
      )
    })
  )

/**
 * Waits for an Event matching `filter`, which is data the control plane matches. A wait on a ChangeRequest's Event
 * fails with ChangeRequestClosed once that ChangeRequest is closed or merged, rather than waiting out its timeout.
 */
export const waitFor = (
  name: string,
  wait: {
    readonly event: string
    readonly filter?: EventFilter
    readonly timeout: Duration.Input
    /**
     * An ISO time, such as a `pipelineStatus` read's `readAt`: a ChangeRequest state Event received before it does not
     * settle the wait, since the read already superseded it.
     */
    readonly since?: string
    /** Other Events that settle the wait too, as a review comment wakes a wait for approval; read the Event's `type`. */
    readonly or?: readonly OtherEvent[]
  }
) =>
  takeStep(
    name,
    'wait_for',
    undefined,
    Effect.gen(function* () {
      const deferred = eventDeferred(name)
      const timeoutMillis = Duration.toMillis(Duration.fromInputUnsafe(wait.timeout))

      yield* launch(deferred, (host, token) =>
        host.awaitEvent({
          step: name,
          event: wait.event,
          ...(wait.filter === undefined ? undefined : { filter: wait.filter }),
          ...(wait.since === undefined ? undefined : { since: wait.since }),
          ...(wait.or === undefined ? undefined : { or: wait.or }),
          timeoutMillis,
          token
        })
      )

      const event = yield* DurableDeferred.await(deferred)

      if (
        event.type === 'change_request.closed' &&
        wait.event !== event.type &&
        wait.or?.some(other => other.event === event.type) !== true
      )
        return yield* new ChangeRequestClosed({
          step: name,
          merged: event.payload.merged === true
        })

      return event
    })
  )

/**
 * Runs the repository's approved verifications at `revision`, or by default at the Run's head (what its Steps last
 * pushed, else its base branch), on an eligible Runner, with no agent. The result is evidence bound to the
 * revision's tree; a failure that is also on the baseline is marked pre-existing.
 */
export const verify = (
  name: string,
  request: {
    readonly revision?: string
    readonly checks?: readonly string[]
    /**
     * Checks to run, labelled as suggested, when the repository has no approved ones, so a repository nobody has set
     * up still gets evidence; ignored once any check is approved.
     */
    readonly suggested?: readonly SuggestedVerification[]
    /**
     * Checks to run besides the approved ones, labelled as suggested, such as the test that reproduces a bug; one the
     * repository approved under the same name and command runs as approved.
     */
    readonly extra?: readonly SuggestedVerification[]
    /** Runs a check again whose evidence at the tree failed, rather than reusing that failure; passed evidence is still reused. */
    readonly rerunFailed?: boolean
  }
) =>
  takeStep(
    name,
    'verify',
    'verify',
    Effect.gen(function* () {
      const deferred = verifyDeferred(name)

      yield* launch(deferred, (host, token) =>
        host.startVerification({
          step: name,
          ...(request.revision === undefined ? undefined : { revision: request.revision }),
          ...(request.checks === undefined ? undefined : { checks: request.checks }),
          ...(request.suggested === undefined || request.suggested.length === 0
            ? undefined
            : { suggested: request.suggested }),
          ...(request.extra === undefined || request.extra.length === 0 ? undefined : { extra: request.extra }),
          ...(request.rerunFailed === true ? { rerunFailed: true } : undefined),
          token
        })
      )

      return yield* DurableDeferred.await(deferred)
    })
  )

const approval = ['Approve', 'Reject'] as const

/** Asks a human to approve a verification, for example one an agent's Output suggested. */
export const suggestVerification = (name: string, verification: SuggestedVerification) =>
  takeStep(
    name,
    'ask',
    'ask',
    Effect.gen(function* () {
      const deferred = answerDeferred(name)

      yield* launch(deferred, (host, token) =>
        host.putQuestion({
          step: name,
          prompt: `Approve the verification "${verification.name}" for this repository? It runs \`${verification.command}\`${verification.workingDirectory === undefined ? '' : ` in ${verification.workingDirectory}`}.`,
          options: approval,
          optionDescriptions: {
            Approve: 'Runs it on every Build of this repository from now on.',
            Reject: 'The Run goes on without this check.'
          },
          recommended: 'Approve',
          recommendationReason:
            'An agent suggested it to prove its own work, and an approved check guards later Builds too. Reject it if the command is not safe to run here.',
          verification,
          token
        })
      )

      return (yield* DurableDeferred.await(deferred)) === 'Approve' ? ('approved' as const) : ('rejected' as const)
    })
  )
