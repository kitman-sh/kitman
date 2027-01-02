import { ReleaseBuild } from '@kitman/core/work-unit'
import * as Effect from 'effect/Effect'
import { DurableDeferred } from 'effect/workflow'
import { launch, StepFailed, takeStep, type ReleaseBuildLaunch } from './steps'

export { ReleaseBuild }

export const releaseBuildDeferred = (step: string) =>
  DurableDeferred.make(`release_build/${step}`, { success: ReleaseBuild, error: StepFailed })

/**
 * What the release tag `tag` builds and what is built of it, read on a Runner with no agent. `platforms` are those
 * `build` lists in the `kitman.config.ts` at the tag itself: none when there is no config, no `build` or no
 * `platforms`. When that config does not evaluate, as one written for an earlier SDK may not, `configError` says why and
 * `platforms` is empty. `tagCommit` is the commit the tag names now. `release` is Kitman's Release of the tag, absent when
 * it has none, with the `commit` it was released at, absent while the forge has not given it. `digests` are those a
 * `command` Step with the `tag` and a `platform` kept on that Release, by platform and then by image name. A tag that does
 * not exist fails the Step.
 */
export const releaseBuild = (name: string, release: ReleaseBuildLaunch) =>
  takeStep(name, 'verify', 'verify', name =>
    Effect.gen(function* () {
      const deferred = releaseBuildDeferred(name)

      yield* launch(deferred, (host, token) => host.startVerification({ step: name, releaseBuild: release, token }))

      return yield* DurableDeferred.await(deferred)
    })
  )
