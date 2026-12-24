import { ClaimResult, mergeTurnResource, type ClaimHolder } from '@kitman/core/resource-claim'
import * as Context from 'effect/Context'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { DurableDeferred, WorkflowEngine } from 'effect/workflow'
import { ask, FirstBranches, launch, LoopRun, StepFailed, takeStep, type ClaimLaunch, type TakenClaim } from './steps'
import { isUnfinished, ParkSinks, type ParkSink } from './unfinished'

export { ClaimResult, mergeTurnResource }

/** A resource the Run holds until it lets go, or the Step or Run that took it ends. */
export type Claim = Extract<ClaimResult, { readonly status: 'granted' }>

export const claimDeferred = (step: string) =>
  DurableDeferred.make(`claim/${step}`, { success: ClaimResult, error: StepFailed })

export const letGoDeferred = (step: string) =>
  DurableDeferred.make(`let_go/${step}`, { success: Schema.Null, error: StepFailed })

/** The let-go a Step's end sends for one of its claims, named for the claim and apart from any Step's name. */
export const claimEndDeferred = (claim: string) =>
  DurableDeferred.make(`claim_end/${claim}`, { success: Schema.Null, error: StepFailed })

/**
 * How long a claim lasts unless let go first: until the defined Step it was taken in ends, the Step that called that
 * one ends, or the Run ends.
 */
export type ClaimKeep = 'step' | 'caller' | 'run'

/** A defined Step's visit in this lease. */
type Visit = ParkSink & {
  readonly calledIn: Visit | undefined
  /** Unfinished: parked, or stopped from outside; a replay may carry on in it. */
  state: 'running' | 'unfinished' | 'ended'
}

const CurrentVisit = Context.Reference<Visit | undefined>('@kitman-sh/sdk/loop/CurrentVisit', {
  defaultValue: () => undefined
})

type OpenClaim = { readonly step: string; readonly resource: string; readonly visit: Visit | undefined }

type Holding = {
  /** By claim Step: asked for, and neither refused nor ended. */
  readonly open: Map<string, OpenClaim>
  readonly ended: Set<string>
  /** The claim Step each grant this lease read came from. */
  readonly grants: WeakMap<object, string>
}

const holdingByRun = new WeakMap<LoopRun['Service'], Holding>()

const holdingOf = (run: LoopRun['Service']) => {
  const known = holdingByRun.get(run)

  if (known !== undefined) return known
  const holding: Holding = { open: new Map(), ended: new Set(), grants: new WeakMap() }

  holdingByRun.set(run, holding)

  return holding
}

/** Lets go of each claim, unless already ended, as Kitman frees a resource once the Run has no claim on it left. */
const ending = (holding: Holding, claims: readonly Pick<OpenClaim, 'step' | 'resource'>[]) =>
  Effect.forEach(
    claims,
    ({ step, resource }) =>
      Effect.suspend(() => {
        if (holding.ended.has(step)) return Effect.void

        return launch(
          claimEndDeferred(step),
          (host, token) => host.claimResource({ ...endOf(step, resource), token }),
          step
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              holding.ended.add(step)
              holding.open.delete(step)
            })
          )
        )
      }),
    { discard: true }
  )

const endOf = (step: string, resource: string): Omit<ClaimLaunch, 'token'> => ({
  step,
  resource,
  action: 'let_go',
  deferredName: claimEndDeferred(step).name,
  claims: [step]
})

/** Whether `visit`'s end ends what `of` holds: `of` is it, or a visit parked or stopped in it that has not ended. */
const endsWith = (visit: Visit, of: Visit | undefined): boolean =>
  of === visit || (of?.state === 'unfinished' && endsWith(visit, of.calledIn))

/** The engine, telling each visit and `first` entry the program waits in that it parked on a durable wait. */
const parkingEngine = (engine: WorkflowEngine.WorkflowEngine['Service']): WorkflowEngine.WorkflowEngine['Service'] => ({
  ...engine,
  deferredResult: deferred =>
    Effect.tap(engine.deferredResult(deferred), result =>
      // A durable race reads its record before it runs, which parks nothing.
      Option.isSome(result) || deferred.name.startsWith('raceAll/')
        ? Effect.void
        : Effect.flatMap(ParkSinks, sinks =>
            Effect.sync(() => {
              for (const sink of sinks) sink.parked = true
            })
          )
    )
})

/** Runs a Run's program, so each visit and `first` entry knows whether it parked. */
export const holdingTheRun = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.flatMap(WorkflowEngine.WorkflowEngine, engine =>
    Effect.provideService(program, WorkflowEngine.WorkflowEngine, parkingEngine(engine))
  )

/**
 * Runs a defined Step's visit, then lets go of its claims and those of the visits parked or stopped in it, unless it may
 * still carry on. One that parked, or was stopped from outside as by a race or a timeout, keeps its claims until it
 * ends, in a later lease, or the visit it was called in ends, or the Run.
 */
export const visiting = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const holding = holdingOf(yield* LoopRun)
    const visit: Visit = { calledIn: yield* CurrentVisit, state: 'running', parked: false }

    const sinks = yield* ParkSinks

    return yield* Effect.exit(
      effect.pipe(Effect.provideService(CurrentVisit, visit), Effect.provideService(ParkSinks, [...sinks, visit]))
    ).pipe(
      Effect.flatMap(exit => {
        const unfinished = isUnfinished(exit, visit.parked)
        const ended = { exit, unfinished }

        if (unfinished) {
          visit.state = 'unfinished'

          return Effect.succeed(ended)
        }

        return Effect.orDie(
          ending(
            holding,
            [...holding.open.values()].filter(open => endsWith(visit, open.visit))
          )
        ).pipe(Effect.andThen(Effect.sync(() => (visit.state = 'ended'))), Effect.as(ended))
      }),
      // Interrupted from outside, it never gets that far.
      Effect.onExit(() =>
        Effect.sync(() => {
          if (visit.state === 'running') visit.state = 'unfinished'
        })
      )
    )
  })

/** The claims of a `first`'s entry that its Step's end would let go, for its record. */
export const scopedClaims = (run: LoopRun['Service'], taken: readonly TakenClaim[]): TakenClaim[] => {
  const { open } = holdingOf(run)

  return taken.filter(claim => open.get(claim.step)?.visit !== undefined)
}

/** Leaves what a `first`'s kept entry claimed to the Run, until its Step is asked for again and ends. */
export const keepingKept = (run: LoopRun['Service'], claims: readonly TakenClaim[]) => {
  const { open } = holdingOf(run)

  for (const { step } of claims) {
    const claim = open.get(step)

    if (claim !== undefined) open.set(step, { ...claim, visit: undefined })
  }
}

/** Lets go of what the Steps of a `first`'s stopped entries took. */
export const lettingGoLost = (claims: readonly TakenClaim[]) =>
  Effect.flatMap(LoopRun, run => Effect.orDie(ending(holdingOf(run), claims)))

type ClaimRequest = {
  readonly resource: string
  readonly timeout?: Duration.Input
  readonly takeOverOwnLoop?: boolean
  readonly changeRequestId?: string
  readonly keep?: ClaimKeep
  readonly offer?: Schema.Json
}

const claimOnce = (name: string, request: ClaimRequest, action: 'claim' | 'take_over') =>
  takeStep(name, 'claim', 'claim', step =>
    Effect.gen(function* () {
      const holding = holdingOf(yield* LoopRun)
      const deferred = claimDeferred(step)
      const { resource, changeRequestId, offer } = request
      const current = request.keep === 'run' ? undefined : yield* CurrentVisit
      const visit = request.keep === 'caller' ? current?.calledIn : current
      const open: OpenClaim = { step, resource, visit: visit?.state === 'running' ? visit : undefined }

      // Before it is sent, so a Step's end lets it go even while its answer is on the way.
      holding.open.set(step, open)

      for (const branch of yield* FirstBranches) branch.claims.push({ step, resource })

      const result = yield* launch(deferred, (host, token) =>
        host.claimResource({
          step,
          resource,
          action,
          token,
          ...(changeRequestId === undefined ? undefined : { changeRequestId }),
          ...(offer === undefined ? undefined : { offer })
        })
      ).pipe(
        Effect.andThen(DurableDeferred.await(deferred)),
        Effect.tapError(() => Effect.sync(() => holding.open.delete(step)))
      )

      if (result.status === 'granted') holding.grants.set(result, step)
      else holding.open.delete(step)

      return result
    })
  )

const takeOver = 'Take it over'

const holderName = (holder: ClaimHolder) =>
  holder.private === true ? 'a Run of a private Team you are not in' : `Run ${holder.runId} of ${holder.loopId}`

/**
 * Holds `resource`, such as a deploy target. Taken in a defined Step, it is let go when that Step ends; with
 * `keep: 'caller'`, when the Step that called that one ends; with `keep: 'run'`, or outside any defined Step, it is held
 * until the Run ends. A Step that parks, or that a race or timeout
 * stops, has not ended: its claims are let go when the Step it was called in ends, or the Run does. A resource another
 * Run holds is waited for with no Step running. One kept by a Run whose program died without ending, such as by
 * crashing, is offered as a takeover: asked when the Loop may ask, by default taken when the holder is the same Loop on
 * the same repository. `takeOverOwnLoop` takes it from such a holder without asking. A resource a person holds is waited
 * for until they let it go, or let through `changeRequestId`. `changeRequestId` must be the Run's input
 * `changeRequestId`; any other is refused, whether or not the resource is held. While the Run waits, the Run holding
 * the resource reads its `offer` with `claimOffers`; what that Run handed over as it let go is the grant's `handed`.
 */
export const claim = (name: string, request: ClaimRequest) =>
  Effect.gen(function* () {
    const first = yield* claimOnce(name, request, 'claim')

    if (first.status === 'granted') return first
    const { holder } = first
    const fallback = holder.sameLoop ? takeOver : 'Leave it'
    const askFirst = !(holder.sameLoop && request.takeOverOwnLoop === true)

    const answer =
      askFirst && (yield* LoopRun).granted.has('ask')
        ? yield* ask(`${name}-offer`, {
            prompt: `${request.resource} is still held by ${holderName(holder)}${holder.status === undefined ? '' : `, which ${holder.status}`}${holder.reason === undefined ? '' : `: ${holder.reason}`}. Take it over?`,
            options: [takeOver, 'Leave it'],
            recommended: fallback,
            recommendationReason: holder.sameLoop
              ? 'The holder is this Loop on the same repository and its program died without ending, so nothing else is using it.'
              : 'Another Loop holds it and may still need it; waiting is safer than taking it from under that Run.',
            timeout: request.timeout ?? '10 minutes'
          })
        : fallback

    if (answer !== takeOver)
      return yield* new StepFailed({ step: name, reason: `${request.resource} was left to ${holderName(holder)}` })

    const taken = yield* claimOnce(`${name}-take-over`, request, 'take_over')

    if (taken.status === 'granted') return taken

    return yield* new StepFailed({ step: name, reason: `${request.resource} is kept by ${holderName(taken.holder)}` })
  })

/** The claim `held` was granted by, else the latest open one of its resource. */
const claimOf = (holding: Holding, held: Claim) => {
  const step = holding.grants.get(held)

  if (step !== undefined) return holding.ended.has(step) ? undefined : step

  return [...holding.open.values()].findLast(open => open.resource === held.resource)?.step
}

/**
 * Lets go of a claim before its Step or Run ends; once the Run has no other claim on it, the oldest waiting Run gets it,
 * with `hand` as its grant's `handed`. `hand` is dropped when no Run waits.
 */
export const letGo = (name: string, held: Claim, options: { readonly hand?: Schema.Json } = {}) =>
  takeStep(name, 'let_go', 'claim', step =>
    Effect.gen(function* () {
      const holding = holdingOf(yield* LoopRun)
      const deferred = letGoDeferred(step)
      const ended = claimOf(holding, held)

      yield* launch(deferred, (host, token) =>
        host.claimResource({
          step,
          resource: held.resource,
          action: 'let_go',
          token,
          claims: ended === undefined ? [] : [ended],
          ...(options.hand === undefined ? undefined : { hand: options.hand })
        })
      )

      if (ended !== undefined) {
        holding.ended.add(ended)
        holding.open.delete(ended)
      }

      yield* DurableDeferred.await(deferred)
    })
  )
