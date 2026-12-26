import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { EnvironmentImage } from './engine'
import type { EngineFiles } from './engine-files'
import { releasedEnvironmentImage } from './released-environment-image'

/** The Environment image the running release names, or undefined for a checkout; tests substitute their own. */
export const EnvironmentImageRelease = Context.Reference<string | undefined>(
  'kitman/agent-runtime/EnvironmentImageRelease',
  { defaultValue: () => releasedEnvironmentImage }
)

/** The release names its Environment image without a digest, so what it would boot could change. */
export class EnvironmentImageUnpinned extends Data.TaggedError('EnvironmentImageUnpinned')<{ readonly image: string }> {
  override get message() {
    return `This kitman's release names the Environment image "${this.image}" without a sha256 digest, so its Runner will not start it`
  }
}

/** A checkout's Runner whose Engine has no Environment image built for it. */
export class EnvironmentImageMissing extends Data.TaggedError('EnvironmentImageMissing')<{ readonly archive: string }> {
  override get message() {
    return `This kitman is of no release, so it boots an Environment image built here, and ${this.archive} does not exist. In a checkout, \`scripts/platform-images.sh archive ${this.archive}\` builds it.`
  }
}

const isEnvironmentImage = Schema.is(EnvironmentImage)

/** Where an Engine keeps the Environment image built on its machine. */
export const environmentImageArchive = (files: EngineFiles) => EnvironmentImage.make(`${files.images}/environment.tar`)

/** The image of a project that names none: the one this Runner's release pins, else the one built on this machine. */
export const defaultEnvironmentImage = (files: EngineFiles) =>
  Effect.gen(function* () {
    const released = yield* EnvironmentImageRelease

    if (released !== undefined)
      return isEnvironmentImage(released) && !released.startsWith('/')
        ? released
        : yield* new EnvironmentImageUnpinned({ image: released })

    const archive = environmentImageArchive(files)
    const fs = yield* FileSystem.FileSystem

    return (yield* fs.exists(archive)) ? archive : yield* new EnvironmentImageMissing({ archive })
  })
