import { makeHarnesses } from '@kitman/agent-runtime/environment/harnesses'
import { type PinnedHarnessId } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { downloads } from './engine-downloads.test-support'
import { compiledKitman, keptDownloads } from './harnesses.test-support'
import { EngineFilesUnderTest } from './environments.test-support'

/** The Harnesses of a Runner on the Engine under test, and its `kitman`, built here once as for any checkout. */
export const runnerHarnesses = Effect.fnUntraced(function* (
  previous: Effect.Effect<readonly PinnedHarnessId[]> = Effect.succeed([])
) {
  const files = yield* EngineFilesUnderTest
  yield* compiledKitman(files)
  const { forEnvironment } = yield* makeHarnesses({ directory: files.harnesses, previous })
  const fetch = yield* keptDownloads(`${yield* downloads}/harnesses`)

  return (harnesses: readonly PinnedHarnessId[]) =>
    forEnvironment(harnesses).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
})
