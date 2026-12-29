import { runCommand } from '@kitman/agent-runtime/command'
import type { EngineFiles } from '@kitman/agent-runtime/environment/engine-files'
import type { PinnedHarnessId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as FetchHttpClient from 'effect/http/FetchHttpClient'
import type { ChildProcessSpawner } from 'effect/process/ChildProcessSpawner'
import type { ShellTool } from './fake-model-server.test-support'

/** A Harness set up by its documented settings to use a model server that is not its own. */
export type HarnessUnderTest = {
  readonly id: PinnedHarnessId
  readonly shell: ShellTool
  /** Its settings file under the home directory, for a model server at `baseUrl` that takes the key in `OPENAI_API_KEY`. */
  readonly settings: (baseUrl: string) => { readonly path: string; readonly content: string }
  /** Its arguments to work on a prompt, which follows them, without a person. */
  readonly args: string
}

export const harnessesUnderTest: readonly HarnessUnderTest[] = [
  {
    id: 'codex',
    shell: { name: 'exec_command', argument: 'cmd' },
    settings: baseUrl => ({
      path: '.codex/config.toml',
      content: `model = "fake-model"
model_provider = "fake"

[model_providers.fake]
name = "Fake"
base_url = "${baseUrl}"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
`
    }),
    args: 'exec --dangerously-bypass-approvals-and-sandbox'
  },
  {
    id: 'pi',
    shell: { name: 'bash', argument: 'command' },
    settings: baseUrl => ({
      path: '.pi/agent/models.json',
      content: JSON.stringify({
        providers: {
          fake: {
            baseUrl,
            api: 'openai-completions',
            apiKey: '$OPENAI_API_KEY',
            authHeader: true,
            models: [{ id: 'fake-model' }]
          }
        }
      })
    }),
    args: '-p --offline --model fake/fake-model'
  },
  {
    id: 'opencode',
    shell: { name: 'shell', argument: 'command' },
    settings: baseURL => ({
      path: '.config/opencode/opencode.json',
      content: JSON.stringify({
        providers: {
          fake: {
            env: ['OPENAI_API_KEY'],
            package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL },
            models: { 'fake-model': {} }
          }
        }
      })
    }),
    args: 'run --standalone --auto --model fake/fake-model'
  }
]

/** Builds the `kitman` program that Environments get in a checkout, once for each Engine. */
export const compiledKitman = ({ harnesses }: Pick<EngineFiles, 'harnesses'>) =>
  Effect.gen(function* () {
    const kitman = `${harnesses}/kitman-build`
    const root = `${import.meta.dirname}/../../..`

    if (yield* (yield* FileSystem.FileSystem).exists(kitman)) return
    yield* runCommand(
      'bun',
      [`${root}/scripts/compile-kitman.ts`, `${root}/apps/cli/src/index.ts`, `bun-linux-${process.arch}`, kitman],
      { timeout: '10 minutes' }
    )
  })

/** A `fetch` that downloads each URL once into `directory`, and gives that file from then on. */
export const keptDownloads = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const runPromise = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | ChildProcessSpawner>())

    const kept = (url: string) =>
      Effect.gen(function* () {
        const file = `${directory}/${digestSha256(url, 'hex')}`

        if (yield* fs.exists(file)) return file

        yield* fs.makeDirectory(directory, { recursive: true })
        const partial = `${yield* fs.makeTempDirectoryScoped({ directory, prefix: '.download-' })}/download`
        yield* runCommand('curl', ['-fsSL', '--retry', '5', '--retry-all-errors', '-o', partial, url], {
          timeout: '10 minutes'
        })
        yield* fs.rename(partial, file)

        return file
      }).pipe(Effect.scoped)

    const fetch: typeof FetchHttpClient.Fetch.Service = Object.assign(
      (input: RequestInfo | URL) =>
        runPromise(
          Effect.map(kept(input instanceof Request ? input.url : String(input)), file => new Response(Bun.file(file)))
        ),
      { preconnect: () => {} }
    )

    return fetch
  })
