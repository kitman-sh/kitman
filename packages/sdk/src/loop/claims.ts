import { ClaimResult, type ClaimHolder } from '@kitman/core/resource-claim'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { DurableDeferred } from 'effect/workflow'
import { ask, launch, LoopRun, StepFailed, takeStep } from './steps'

export { ClaimResult }

/** A resource the Run holds until it lets go or settles. */
export type Claim = Extract<ClaimResult, { readonly status: 'granted' }>

export const claimDeferred = (step: string) =>
  DurableDeferred.make(`claim/${step}`, { success: ClaimResult, error: StepFailed })

export const letGoDeferred = (step: string) =>
  DurableDeferred.make(`let_go/${step}`, { success: Schema.Null, error: StepFailed })

const claimOnce = (name: string, resource: string, action: 'claim' | 'take_over') =>
  takeStep(
    name,
    'claim',
    'claim',
    Effect.gen(function* () {
      const deferred = claimDeferred(name)

      yield* launch(deferred, (host, token) => host.claimResource({ step: name, resource, action, token }))

      return yield* DurableDeferred.await(deferred)
    })
  )

const takeOver = 'Take it over'

const holderName = (holder: ClaimHolder) =>
  holder.private === true ? 'a Run of a private Team you are not in' : `Run ${holder.runId} of ${holder.loopId}`

/**
 * Holds `resource`, such as a deploy target, for the Run, which lets go when it completes. A resource another Run
 * holds is waited for with no Step running. One kept by a Run that settled without completing is offered as a
 * takeover: asked when the Loop may ask, by default taken when the holder is the same Loop on the same repository.
 * `takeOverOwnLoop` takes it from such a holder without asking.
 */
export const claim = (
  name: string,
  request: { readonly resource: string; readonly timeout?: Duration.Input; readonly takeOverOwnLoop?: boolean }
) =>
  Effect.gen(function* () {
    const first = yield* claimOnce(name, request.resource, 'claim')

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
              ? 'The holder is this Loop on the same repository and settled without completing, so nothing else is using it.'
              : 'Another Loop holds it and may still need it; waiting is safer than taking it from under that Run.',
            timeout: request.timeout ?? '10 minutes'
          })
        : fallback

    if (answer !== takeOver)
      return yield* new StepFailed({ step: name, reason: `${request.resource} was left to ${holderName(holder)}` })

    const taken = yield* claimOnce(`${name}-take-over`, request.resource, 'take_over')

    if (taken.status === 'granted') return taken

    return yield* new StepFailed({ step: name, reason: `${request.resource} is kept by ${holderName(taken.holder)}` })
  })

/** Lets go of a claim before the Run settles, so the oldest waiting Run gets it. */
export const letGo = (name: string, held: Claim) =>
  takeStep(
    name,
    'let_go',
    'claim',
    Effect.gen(function* () {
      const deferred = letGoDeferred(name)

      yield* launch(deferred, (host, token) =>
        host.claimResource({ step: name, resource: held.resource, action: 'let_go', token })
      )
      yield* DurableDeferred.await(deferred)
    })
  )
