import { Train, trainBranchPrefix, trainHeadMax } from '@kitman/core/work-unit'
import * as Effect from 'effect/Effect'
import { DurableDeferred } from 'effect/workflow'
import { launch, StepFailed, takeStep, type TrainLaunch } from './steps'

export { Train, trainBranchPrefix, trainHeadMax }

export const trainDeferred = (step: string) =>
  DurableDeferred.make(`train/${step}`, { success: Train, error: StepFailed })

/**
 * Merges `heads`, full SHAs, onto the head of `target` in order and pushes them as `branch`, on a Runner with no agent
 * and no checks, so they can be checked together before any lands. `branch` starts with `kitman/train/`, and what it
 * held is replaced; no other branch changes, and `heads` are only read. A head that conflicts with those before it, or
 * that no branch of the repository holds, is `left` and the rest go on. Each car's `revision` is the train up to and
 * with its head, which `verify` takes, so finding the head that fails needs no other build. With every head left,
 * nothing is pushed.
 */
export const buildTrain = (name: string, train: TrainLaunch) =>
  takeStep(name, 'verify', 'merge_change_request', name =>
    Effect.gen(function* () {
      const deferred = trainDeferred(name)

      yield* launch(deferred, (host, token) => host.startVerification({ step: name, train, token }))

      return yield* DurableDeferred.await(deferred)
    })
  )
