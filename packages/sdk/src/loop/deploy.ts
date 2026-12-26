import { DeployOutcome } from '@kitman/core/work-unit'
import * as Effect from 'effect/Effect'
import { DurableDeferred } from 'effect/workflow'
import { launch, resourceClassSent, StepFailed, takeStep } from './steps'

export { DeployOutcome }

export { defaultDeployTarget, deployStatusOf, DeployTargetName } from '@kitman/core/deploy'

export const deployDeferred = (step: string) =>
  DurableDeferred.make(`deploy/${step}`, { success: DeployOutcome, error: StepFailed })

/**
 * Runs the repository's own `deploy` command with `<tag> [previousTag]` on a Runner with no agent, as the base branch
 * head's Repository Profile gives it, or, when `production` names Runners, as the released tag's does; a tag that target
 * refuses fails the Step with the code `DeployRefused`, and one whose changed deploy files a person refuses with
 * `DeployNotApproved`. Its exit code is the outcome; `none` when the repository has no `deploy` command,
 * which any deploying Runner may find. Only the Run owner's personal Runner, or one its Deploy Target names, runs it,
 * with its own environment.
 */
export const runDeploy = (name: string, request: { readonly tag: string; readonly previousTag?: string | undefined }) =>
  takeStep(name, 'verify', 'publish_release', name =>
    Effect.gen(function* () {
      const deferred = deployDeferred(name)
      const inClass = yield* resourceClassSent()

      yield* launch(deferred, (host, token) =>
        host.startVerification({
          step: name,
          deploy: {
            tag: request.tag,
            ...(request.previousTag === undefined ? undefined : { previousTag: request.previousTag })
          },
          ...inClass,
          token
        })
      )

      return yield* DurableDeferred.await(deferred)
    })
  )
