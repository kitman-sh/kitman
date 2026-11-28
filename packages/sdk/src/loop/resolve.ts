import { ResolvedRevisions } from '@kitman/core/work-unit'
import * as Effect from 'effect/Effect'
import { DurableDeferred } from 'effect/workflow'
import { launch, StepFailed, takeStep } from './steps'

export { ResolvedRevisions }

export const resolveDeferred = (step: string) =>
  DurableDeferred.make(`resolve/${step}`, { success: ResolvedRevisions, error: StepFailed })

/**
 * Resolves each revision, such as `origin/main` or a commit SHA, to the full SHA of the commit it names now, on a
 * Runner with no agent and no checks. A revision that names no commit fails the Step.
 */
export const resolveRevisions = (name: string, revisions: readonly [string, ...string[]]) =>
  takeStep(
    name,
    'verify',
    'verify',
    Effect.gen(function* () {
      const deferred = resolveDeferred(name)

      yield* launch(deferred, (host, token) => host.startVerification({ step: name, resolve: { revisions }, token }))

      return (yield* DurableDeferred.await(deferred)).commits
    })
  )
