import { type EngineFiles, engineFilesIn } from '@kitman/agent-runtime/environment/engine-files'
import { installEngineVersion } from '@kitman/agent-runtime/environment/engine-install'
import { EngineRelease, pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'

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

/** The file that may hold the pinned Engine's archive, by its hash. CI fetches it once for all jobs of a run. */
export const keptEngineArchive = Effect.gen(function* () {
  const { archives } = yield* EngineRelease

  return `${yield* downloads}/archives/${archives[process.arch]?.sha256}`
})

/** Installs the pinned Engine from its kept archive when that is there, and otherwise from its release page. */
export const installKeptEngine = Effect.fnUntraced(function* (files: EngineFiles) {
  const fs = yield* FileSystem.FileSystem
  const archive = yield* keptEngineArchive
  const install = installEngineVersion(files)

  if (!(yield* fs.exists(archive))) return yield* install

  const fetch: typeof FetchHttpClient.Fetch.Service = Object.assign(
    () => Promise.resolve(new Response(Bun.file(archive))),
    { preconnect: () => {} }
  )

  yield* install.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
})
