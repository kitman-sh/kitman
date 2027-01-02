import { AddressRef, AddressUrl, DescribedSurface, DescribedSurfaces, SurfaceRef } from '@kitman/core/surface'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { DurableDeferred } from 'effect/workflow'
import { launch, StepFailed, takeStep, type SurfacesLaunch } from './steps'

export { AddressRef, DescribedSurface, DescribedSurfaces, SurfaceRef }

/** `surface` was asked for one its `surfaces` result does not hold. */
export class UnknownSurface extends Schema.TaggedError<UnknownSurface>()('UnknownSurface', {
  surface: Schema.String,
  known: Schema.Array(Schema.String)
}) {
  override get message() {
    return `The repository declares no Surface "${this.surface}"; it declares ${this.known.join(', ') || 'none'}`
  }
}

/** `surface` was given a commit that is not pinned, such as a branch's name. */
export class UnpinnedSurface extends Schema.TaggedError<UnpinnedSurface>()('UnpinnedSurface', {
  surface: Schema.String,
  at: Schema.String
}) {
  override get message() {
    return `Surface "${this.surface}" is brought up at a commit's full SHA, not at "${this.at}"`
  }
}

/** `surfaceAddress` was given a `url` that is not an http or https origin with an optional path. */
export class InvalidSurfaceAddress extends Schema.TaggedError<InvalidSurfaceAddress>()('InvalidSurfaceAddress', {
  surface: Schema.String,
  /** As given, without the credentials or query it held. */
  url: Schema.String
}) {
  override get message() {
    return `Surface "${this.surface}" cannot be captured at "${this.url}": an address is an http or https origin with an optional path, and no query or credentials`
  }
}

/** `surfaceAddress` was asked for a Surface that declares no capture hook, the only one run at an address. */
export class SurfaceWithoutCapture extends Schema.TaggedError<SurfaceWithoutCapture>()('SurfaceWithoutCapture', {
  surface: Schema.String
}) {
  override get message() {
    return `Surface "${this.surface}" cannot be captured at an address: it declares no capture hook. Add surfaces.${this.surface}.capture.`
  }
}

const isAddressUrl = Schema.is(AddressUrl)

const withoutCredentials = (url: string) =>
  url.replace(/^([a-z][\w+.-]*:\/*)?[^?#]*@/iu, '$1[credentials]@').replace(/([?#]).*$/su, '$1[left out]')

const isPinned = Schema.is(SurfaceRef.fields.commit)

export const surfacesDeferred = (step: string) =>
  DurableDeferred.make(`surfaces/${step}`, { success: DescribedSurfaces, error: StepFailed })

export const changedSurfacesDeferred = (step: string) =>
  DurableDeferred.make(`changed_surfaces/${step}`, { success: Schema.Array(Schema.String), error: StepFailed })

export const deletedFilesDeferred = (step: string) =>
  DurableDeferred.make(`deleted_files/${step}`, { success: Schema.Array(Schema.String), error: StepFailed })

const taken = <Success extends Schema.Constraint>(
  name: string,
  deferred: DurableDeferred.DurableDeferred<Success, typeof StepFailed>,
  surfaces: SurfacesLaunch
) =>
  Effect.gen(function* () {
    yield* launch(deferred, (host, token) => host.startVerification({ step: name, surfaces, token }))

    return yield* DurableDeferred.await(deferred)
  })

/**
 * The Surfaces the `kitman.config.ts` of the Run's repository declares at the head of its target branch, which it pins
 * as `binding.baseCommit`, read on a Runner with no agent. Each has its `guide`'s text at that commit; a guide that is
 * not there is `null`, with why in `problems`. A repository that declares none gives none. A Run with no repository
 * fails the Step.
 */
export const surfaces = (name: string) =>
  takeStep(name, 'verify', 'verify', name => taken(name, surfacesDeferred(name), { kind: 'describe' }))

/**
 * The names of the `described` Surfaces whose `paths` match a file that differs between two commits, each its full SHA,
 * as `git diff from to` lists them. Neither has a default, so the caller names the diff it judges, and a later push
 * changes nothing. Empty when none match.
 */
export const changedSurfaces = (
  name: string,
  described: DescribedSurfaces,
  change: { readonly from: string; readonly to: string }
) =>
  takeStep(name, 'verify', 'verify', name =>
    described.surfaces.length === 0
      ? Effect.succeed<readonly string[]>([])
      : taken(name, changedSurfacesDeferred(name), {
          kind: 'changed',
          from: change.from,
          to: change.to,
          surfaces: described.surfaces.map(surface => ({ name: surface.name, paths: surface.paths }))
        })
  )

const declared = (described: DescribedSurfaces, name: string) => {
  const found = described.surfaces.find(candidate => candidate.name === name)

  if (found === undefined)
    throw new UnknownSurface({ surface: name, known: described.surfaces.map(candidate => candidate.name) })

  return found
}

/**
 * Those of `files`, by their paths from the repository's root, that are in the commit `from` and not in `to`, each a
 * full SHA. A renamed file is deleted at its old path; one that only changed, or that `from` lacks, is left out.
 */
export const deletedFiles = (
  name: string,
  files: readonly string[],
  change: { readonly from: string; readonly to: string }
) =>
  takeStep(name, 'verify', 'verify', name =>
    files.length === 0
      ? Effect.succeed<readonly string[]>([])
      : taken(name, deletedFilesDeferred(name), {
          kind: 'deleted',
          from: change.from,
          to: change.to,
          files: [...new Set(files)]
        })
  )

/**
 * A reference to the Surface `name` of a `surfaces` result, to bring up from a checkout at the commit `at`, a full SHA
 * the Loop pinned, with the definition approved at `binding.baseCommit`. It holds no address: the Runner that takes the
 * Step it is given to brings the Surface up for that Step. Throws `UnknownSurface` for a name the result does not hold,
 * and `UnpinnedSurface` for a commit that is not a full SHA.
 */
export const surface = (described: DescribedSurfaces, name: string, { at }: { readonly at: string }): SurfaceRef => {
  const found = declared(described, name)

  if (!isPinned(at)) throw new UnpinnedSurface({ surface: name, at })

  return SurfaceRef.make({ name, ...described.binding, definitionDigest: found.definitionDigest, commit: at })
}

/**
 * A reference to the Surface `name` of a `surfaces` result where it is already deployed, for `capture` alone: Kitman
 * brings nothing up, and runs only its capture hook, from a checkout of `binding.baseCommit`. `url` is an http or https
 * origin with an optional path. Throws `UnknownSurface` for a name the result does not hold, `SurfaceWithoutCapture` for
 * a Surface with no capture hook, and `InvalidSurfaceAddress` for any other `url`.
 */
export const surfaceAddress = (
  described: DescribedSurfaces,
  name: string,
  { url }: { readonly url: string }
): AddressRef => {
  const { hasCapture, definitionDigest } = declared(described, name)

  if (!hasCapture) throw new SurfaceWithoutCapture({ surface: name })

  if (!isAddressUrl(url)) throw new InvalidSurfaceAddress({ surface: name, url: withoutCredentials(url) })

  return AddressRef.make({ kind: 'address', name, ...described.binding, definitionDigest, url })
}
