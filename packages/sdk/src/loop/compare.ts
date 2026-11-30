import { ComparedChange, ComparedSide, Comparison } from '@kitman/core/work-unit'
import * as Effect from 'effect/Effect'
import { DurableDeferred } from 'effect/workflow'
import { launch, StepFailed, takeStep, type CompareLaunch } from './steps'

export { ComparedChange, ComparedSide, Comparison }

export const compareDeferred = (step: string) =>
  DurableDeferred.make(`compare/${step}`, { success: Comparison, error: StepFailed })

/**
 * What `head` has that `base` lacks, as `ahead`, and what `base` has that `head` lacks, as `behind`, read on a Runner
 * with no agent; each revision is anything git names a commit by, such as a tag, `origin/main` or a SHA. Each side
 * counts its `commits`, and lists the merged ChangeRequests of the Run's repository that merged as one of them, in
 * history order, with the Tasks each delivers that the Run's readers may all see; those a merge brought in too. A squash, a
 * merge commit and a rebase's last commit are each found. `unlinked` counts the commits of its first-parent line no
 * ChangeRequest merged as, such as a push straight to the branch, or the earlier commits a rebase replayed. Past what
 * a journal entry holds, the lists stop, and `truncated` is set when a ChangeRequest list does; the counts stay whole,
 * so `messages` fewer than `commits` stop short too. A revision that names no
 * commit fails the Step, naming it.
 */
export const compare = (name: string, revisions: CompareLaunch) =>
  takeStep(name, 'verify', 'verify', name =>
    Effect.gen(function* () {
      const deferred = compareDeferred(name)

      yield* launch(deferred, (host, token) => host.startVerification({ step: name, compare: revisions, token }))

      return yield* DurableDeferred.await(deferred)
    })
  )

/** Whether `head` holds everything `base` has: nothing is behind. */
export const isLevel = (comparison: Pick<Comparison, 'behind'>) => comparison.behind.commits === 0
