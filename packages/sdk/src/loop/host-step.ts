import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { Activity, type WorkflowEngine } from 'effect/workflow'
import type { LoopCapability, LoopSchema } from './define'
import {
  type CapabilityDenied,
  type DuplicateStep,
  type LoopRun,
  namedActivity,
  StepFailed,
  type StepKind,
  takeStep
} from './steps'

/** What a host Step does with its request: a Runner asks Kitman, and `testLoop` runs its double. */
export type HostStepRun<Request, Result> = HostStepImplementation<Request, Result>['run']

/** A host Step's service; `run` is a method, so a Step with any request fits a list of host Steps. */
export type HostStepImplementation<Request, Result> = {
  run(request: Request, step: string): Effect.Effect<Result, StepFailed>
}

/** The service a Loop's program reaches a host Step through. */
export type HostStepService<Id extends string> = { readonly hostStep: Id }

export type HostStepCall<Id extends string, Request, Result> = (
  name: string,
  request: Request
) => Effect.Effect<
  Result,
  StepFailed | DuplicateStep | CapabilityDenied,
  LoopRun | HostStepService<Id> | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance
>

/** What every host Step declares, whatever its request and result. */
export type HostStepDefinition<Id extends string, Kind extends string, Request, Result> = {
  /** The id a Runner asks Kitman for the Step by. */
  readonly id: Id
  /** The Step's kind; its journal entries are named `<kind>/<step name>`. */
  readonly kind: Kind
  /** What the Run must be granted to take the Step; none when left undefined. */
  readonly capability: LoopCapability | undefined
  readonly request: LoopSchema<Request>
  readonly result: LoopSchema<Result>
  /** Makes what `testLoop` does when nothing is scripted for the Step, once per test Run. */
  readonly double: (shared: SharedInTestRun) => HostStepRun<Request, Result>
  readonly service: Context.Key<HostStepService<Id>, HostStepImplementation<Request, Result>>
  readonly journalName: (name: string) => string
}

/** Any host Step, as a list of them holds it. */
export type AnyHostStep = HostStepDefinition<string, string, unknown, unknown>

/** A Step Kitman performs for a Loop, declared once. */
export type HostStep<Id extends string, Kind extends string, Request, Result> = HostStepDefinition<
  Id,
  Kind,
  Request,
  Result
> & {
  /** Takes the Step: claims its name, checks its capability, and journals its result. */
  readonly step: HostStepCall<Id, Request, Result>
  /** Takes the Step as Kitman does for a Run itself, needing no capability. */
  readonly stepForKitman: HostStepCall<Id, Request, Result>
}

/** The service identity of each host Step in a list. */
export type HostStepServices<Steps extends AnyHostStep> =
  Steps extends HostStepDefinition<infer Id, string, unknown, unknown> ? HostStepService<Id> : never

/** What `make` makes, once per test Run: the doubles that pass the same `make` share it. */
export type SharedInTestRun = <State>(make: () => State) => State

/** A double that answers alike every time, or one made once per test Run that keeps state through it. */
type DoubleOf<Request, Result> =
  | { readonly double: HostStepRun<Request, Result> }
  | { readonly doubleEachRun: (shared: SharedInTestRun) => HostStepRun<Request, Result> }

/** Declares a host Step: its function, journal name, capability check, service and test double come from it. */
export const defineStep = <const Id extends string, const Kind extends string, Request, Result>(
  definition: {
    readonly id: Id
    readonly kind: Kind
    readonly capability: LoopCapability | undefined
    readonly request: LoopSchema<Request>
    readonly result: LoopSchema<Result>
  } & DoubleOf<NoInfer<Request>, NoInfer<Result>> & {
      /** Refuses a Step name the host would refuse too, before the Activity starts, with that refusal's code. */
      readonly refuseName?: (name: string) => { readonly code: string; readonly reason: string } | undefined
      /** Cuts a result that may be too large for the journal, before it is journaled. */
      readonly fit?: (result: NoInfer<Result>) => NoInfer<Result>
    }
): HostStep<Id, Kind, Request, Result> => {
  const { id, kind, capability, request, result, refuseName, fit } = definition

  const service = Context.Service<HostStepService<Id>, HostStepImplementation<Request, Result>>(
    `@kitman-sh/sdk/loop/HostStep/${id}`
  )

  const journalName = (name: string) => `${kind}/${name}`

  const gatedBy =
    (gate: LoopCapability | undefined): HostStepCall<Id, Request, Result> =>
    (name, stepRequest) =>
      // SAFETY: StepKind is derived from the listed host Steps, so it cannot constrain `Kind`; only a test's unlisted Step has a kind outside it.
      takeStep(name, kind as StepKind, gate, step => {
        const refused = refuseName?.(step)

        if (refused !== undefined) return Effect.fail(new StepFailed({ step, ...refused }))

        return namedActivity(
          Activity.make({
            name: journalName(step),
            success: result,
            error: StepFailed,
            execute: Effect.gen(function* () {
              const answered = yield* (yield* service).run(stepRequest, step)

              return fit === undefined ? answered : fit(answered)
            })
          })
        )
      })

  return {
    id,
    kind,
    capability,
    request,
    result,
    double: 'doubleEachRun' in definition ? definition.doubleEachRun : () => definition.double,
    service,
    journalName,
    step: gatedBy(capability),
    stepForKitman: gatedBy(undefined)
  }
}
