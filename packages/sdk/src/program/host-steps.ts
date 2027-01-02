import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { RunnerRpcError, type ProgramLease } from '@kitman/live/rpc/runner'
import { StepFailed, type AnyHostStep, type HostStepDefinition } from '../loop'

/** The host Steps Kitman serves, here for the control plane, which may not import `@kitman-sh/sdk/loop`. */
export {
  ClaimOffersStep,
  DeployTargetStep,
  hostSteps,
  LiveBranchesStep,
  MergedChangeRequestStep,
  MissionPmHeldBy,
  TargetDateNotMoved,
  nextEventsDeferredName,
  ProposalStep,
  ReadEventsStep,
  SimilarStep,
  FindingFatesStep,
  SuggestRelationsStep,
  RecordDeployStep,
  RecordMeasureStep,
  RecordRevertStep,
  RecoverRunStep,
  NarrowTaskStep,
  ProposeLessonStep,
  ConfirmKitmanBugStep,
  RetryRunStep,
  PmAnswerStep,
  HandOnStep,
  PassTurnStep,
  PmQuestionGroundsStep,
  DecisionWriteBackGroundsStep,
  ApplyDecisionWriteBacksStep,
  ProposeMissionStep,
  ReviseMissionProposalStep,
  ProposalGroundsStep,
  RecordProposalRoundStep,
  WithdrawMissionProposalStep,
  ProposalCommentsStep,
  ReplyToProposalStep,
  GateStarted,
  MissionConversation,
  type KitmanHostStep,
  type LessonProposed
} from '../loop/activities'

export { OpenQuestionStep, WithdrawQuestionStep, WithdrawStep } from '../loop/open-question'

export { StartChildStep } from '../loop/child-runs'

export { StartRunStep } from '../loop/started-runs'

export { conversationDeferred } from '../loop/converse'

export { AskerReplyStep, AskerWritingStep } from '../loop/question-reply'

export { lentSteps } from '../build/outline/lent'

/** What a Runner sends Kitman for a host Step: its definition's id and its request as JSON. */
export type HostStepPayload = {
  readonly step: string
  readonly hostStep: string
  readonly request: Schema.Json
}

/** The older Runner calls checked no request's lengths or ranges, so the wire checks none, nor that a number is an integer. */
const unchecked = { disableChecks: true } as const

/** A key left undefined stays out of the request, as the older Runner calls left it; JSON would make it null. */
// SAFETY: only keys whose value is undefined are dropped, which a request's optional keys allow.
const withoutUndefined = <Request>(request: Request): Request =>
  Predicate.isObject(request)
    ? (Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined)) as Request)
    : request

/** Asks Kitman for a host Step, encoding its request and decoding its result with the Step's own schemas. */
export const hostStepCall =
  <Request, Result>(
    definition: HostStepDefinition<string, string, Request, Result>,
    run: (payload: HostStepPayload) => Effect.Effect<Schema.Json, StepFailed>
  ) =>
  (request: Request, step: string): Effect.Effect<Result, StepFailed> =>
    Schema.encodeEffect(Schema.toCodecJson(definition.request))(withoutUndefined(request), unchecked).pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.Json)),
      Effect.mapError(
        error => new StepFailed({ step, reason: `Kitman cannot take this Step's request: invalid ${error.message}` })
      ),
      Effect.flatMap(encoded => run({ step, hostStep: definition.id, request: encoded })),
      Effect.flatMap(result =>
        Schema.decodeEffect(Schema.toCodecJson(definition.result))(result).pipe(
          Effect.mapError(
            error => new StepFailed({ step, reason: `Kitman answered the Step wrongly: ${error.message}` })
          )
        )
      )
    )

/** Who asked for a host Step, as the control plane's handler reads it. */
export type HostStepCaller<Options> = {
  readonly lease: ProgramLease
  readonly step: string
  readonly options: Options
}

/** A control-plane handler; a method, so a handler of any host Step fits a table of them. */
type HostStepHandler<Request, Result, Options, R> = {
  handle(request: Request, caller: HostStepCaller<Options>): Effect.Effect<Result, RunnerRpcError, R>
}['handle']

type HandlerOf<Step, Options, R> =
  Step extends HostStepDefinition<string, string, infer Request, infer Result>
    ? HostStepHandler<Request, Result, Options, R>
    : never

/** One control-plane handler per host Step, by its id. */
export type HostStepHandlers<Steps extends AnyHostStep, Options, R> = {
  readonly [Step in Steps as Step['id']]: HandlerOf<Step, Options, R>
}

const refused = (code: string, message: string) => new RunnerRpcError({ code, message, status: 400 })

/** The Runner RPC handler for host Steps: finds the definition, decodes the request, encodes the handler's result. */
export const serveHostSteps = <const Steps extends readonly AnyHostStep[], Options, R>(
  steps: Steps,
  handlers: HostStepHandlers<Steps[number], Options, R>
) => {
  const definitions = new Map<string, AnyHostStep>(steps.map(step => [step.id, step]))
  const handlerOf: { readonly [id: string]: HostStepHandler<unknown, unknown, Options, R> | undefined } = handlers

  return (
    payload: HostStepPayload & { readonly lease: ProgramLease },
    options: Options
  ): Effect.Effect<Schema.Json, RunnerRpcError, R> =>
    Effect.gen(function* () {
      const definition = definitions.get(payload.hostStep)
      const handler = handlerOf[payload.hostStep]

      if (definition === undefined || handler === undefined)
        return yield* refused('host_step_unknown', `Kitman takes no host Step "${payload.hostStep}"`)

      const request = yield* Schema.decodeEffect(Schema.toCodecJson(definition.request))(
        payload.request,
        unchecked
      ).pipe(
        Effect.mapError(error =>
          refused('host_step_request_invalid', `Kitman cannot take this Step's request: invalid ${error.message}`)
        )
      )

      const result = yield* handler(request, { lease: payload.lease, step: payload.step, options })

      return yield* Schema.encodeEffect(Schema.toCodecJson(definition.result))(result).pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.Json)),
        Effect.orDie
      )
    })
}
