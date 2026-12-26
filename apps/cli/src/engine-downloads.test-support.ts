import { type EngineFiles, engineFilesIn } from '@kitman/agent-runtime/environment/engine-files'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'

/** Where downloads are kept between runs. */
export const downloads = Config.String('XDG_CACHE_HOME').pipe(
  Config.orElse(() => Config.map(Config.String('HOME'), home => `${home}/.cache`)),
  Config.map(cache => `${cache}/kitman-test-environments`)
)

/** The files of an Engine in `directory` whose download is kept between runs, apart from any archive with another hash. */
export const engineFilesWithKeptDownload = (directory: string) =>
  Effect.map(downloads, (kept): EngineFiles => ({
    ...engineFilesIn(directory),
    versions: `${kept}/${pinnedEngine.archives[process.arch]?.sha256}`
  }))
