import { DeployOutcome } from '@kitman/core/work-unit'
import * as Effect from 'effect/Effect'
import { DurableDeferred } from 'effect/workflow'
import { launch, resourceClassSent, StepFailed, takeStep } from './steps'

export { DeployOutcome }

export { defaultDeployTarget, deployStatusOf, DeployTargetName } from '@kitman/core/deploy'

export const deployDeferred = (step: string) =>
  DurableDeferred.make(`deploy/${step}`, { success: DeployOutcome, error: StepFailed })

/**
 * Runs the repository's own `.kitman/deploy <tag> [previousTag]` on a Runner with no agent: from the base branch head
 * when it has an executable one, so a rerun of an older tag gets the script's later fixes, else from `tag`. Its exit code
 * is the outcome; `none` when neither has the script, which any deploying Runner may find. Only the Run owner's personal
 * Runner runs the script, with its own environment.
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
