import { TagVersions } from '@kitman/core/work-unit'
import * as Effect from 'effect/Effect'
import { DurableDeferred } from 'effect/workflow'
import { launch, StepFailed, takeStep, type VersionsLaunch } from './steps'

export { TagVersions }

export const versionsDeferred = (step: string) =>
  DurableDeferred.make(`versions/${step}`, { success: TagVersions, error: StepFailed })

/**
 * Reads the repository's tags and their ancestry on a Runner, with no agent. `previous` is the latest full semver tag,
 * with no prerelease part, that is an ancestor of `revision` (the Run's base branch head when left out); `next` is the
 * tag each bump of it gives, `1.0.0`, `0.1.0` and `0.0.1` with no semver tag at all. With `prerelease`, each is
 * `<version>-<prerelease>.N`, N one past the highest such tag anywhere in the repository. A bump whose tag already
 * exists and is not an ancestor is left out of `next` and named in `taken`. With `prefix`, only tags that start with it
 * count and each next tag has it; left out, earlier tags' own prefix, `v` or none, is kept. Each of `series`, a tag stem
 * such as `0.14.0-rc.`, gets the highest number any `<prefix><series>N` tag has.
 */
export const versions = (name: string, request: VersionsLaunch = {}) =>
  takeStep(name, 'verify', 'verify', name =>
    Effect.gen(function* () {
      const deferred = versionsDeferred(name)

      yield* launch(deferred, (host, token) => host.startVerification({ step: name, versions: request, token }))

      return yield* DurableDeferred.await(deferred)
    })
  )
