import * as Schema from 'effect/Schema'
import { BuildPlatform } from './build-platform'
import { ImageDigest } from './registry-connection'

/** The variable that names the file a `build` for one platform writes its images' digests to. */
export const buildDigestsVariable = 'KITMAN_BUILD_DIGESTS'

/** The most images one build names. */
export const buildDigestsMax = 100

const ImageName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u, { expected: 'an image name without a digest' }),
  Schema.isMaxLength(520)
)

/** The digest of each image a build pushed, by the image's name. */
export const BuildDigests = Schema.Record(Schema.String, ImageDigest).check(
  Schema.isPropertyNames(ImageName),
  Schema.isMinProperties(1),
  Schema.isMaxProperties(buildDigestsMax)
)

export type BuildDigests = (typeof BuildDigests)['Type']

/** The digests kept of a tag's builds, by the platform each built for. */
export const PlatformDigests = Schema.Record(BuildPlatform, Schema.optionalKey(BuildDigests))

export type PlatformDigests = (typeof PlatformDigests)['Type']
