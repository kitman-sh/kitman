import { ProfileChange } from '@kitman/core/work-unit'
import * as Effect from 'effect/Effect'
import { DurableDeferred } from 'effect/workflow'
import { launch, StepFailed, takeStep, type ProfileChangeLaunch } from './steps'

export { ProfileChange }

export const profileChangeDeferred = (step: string) =>
  DurableDeferred.make(`profile_change/${step}`, { success: ProfileChange, error: StepFailed })

/**
 * How `head` changed the Repository Profile since it left `base`, read on a Runner with no agent, no checks and none of
 * its slots; each revision is anything git names a commit by, such as `origin/main` or a SHA. `changed` lists the key
 * paths that differ, such as `checks.test` or `network["api.example.com"]`, and `files` every file the change touches;
 * each stops at 500. `config` is the one `kitman.config.ts` the Profile at `head` is read from; what the change does to
 * another shows only in `files`. `kitConfig` is a Kit's config at `base` that `config` replaced, or that is where the
 * repository's first one would go. Without a `kitman.config.ts` a side is read as its conventional tasks. A revision that
 * names no commit, or a config that does not evaluate, fails the Step with why.
 */
export const profileChange = (name: string, revisions: ProfileChangeLaunch) =>
  takeStep(name, 'verify', 'verify', name =>
    Effect.gen(function* () {
      const deferred = profileChangeDeferred(name)

      yield* launch(deferred, (host, token) => host.startVerification({ step: name, profileChange: revisions, token }))

      return yield* DurableDeferred.await(deferred)
    })
  )
