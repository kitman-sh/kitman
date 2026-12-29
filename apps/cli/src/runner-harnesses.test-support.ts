import { runCommand } from '@kitman/agent-runtime/command'
import { makeHarnesses } from '@kitman/agent-runtime/environment/harnesses'
import { type PinnedHarnessId } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { downloads } from './engine-downloads.test-support'
import { keptDownloads } from './harnesses.test-support'
import { EngineFilesUnderTest } from './environments.test-support'

/** The Harnesses of a Runner on the Engine under test, and its `kitman`, built here once as for any checkout. */
export const runnerHarnesses = Effect.fnUntraced(function* (
  previous: Effect.Effect<readonly PinnedHarnessId[]> = Effect.succeed([])
) {
  const fs = yield* FileSystem.FileSystem
  const directory = (yield* EngineFilesUnderTest).harnesses
  const kitman = `${directory}/kitman-build`
  const root = `${import.meta.dirname}/../../..`

  if (!(yield* fs.exists(kitman)))
    yield* runCommand(
      'bun',
      [`${root}/scripts/compile-kitman.ts`, `${root}/apps/cli/src/index.ts`, `bun-linux-${process.arch}`, kitman],
      { timeout: '10 minutes' }
    )

  const { forEnvironment } = yield* makeHarnesses({ directory, previous })
  const fetch = yield* keptDownloads(`${yield* downloads}/harnesses`)

  return (harnesses: readonly PinnedHarnessId[]) =>
    forEnvironment(harnesses).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
})
