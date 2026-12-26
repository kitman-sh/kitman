import { runCommand } from '@kitman/agent-runtime/command'
import { digestSha256 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { CliError } from './errors'
import type { ShellTool } from './fake-model-server.test-support'

type Archive = { readonly url: string; readonly sha256: string }

/** A Harness as its maker ships it, set up by its documented settings to use a model server that is not its own. */
export type HarnessUnderTest = {
  readonly name: string
  readonly version: string
  /** Its release archive for each architecture. */
  readonly archives: Readonly<Partial<Record<NodeJS.Architecture, Archive>>>
  /** Its program in the unpacked archive. */
  readonly program: string
  readonly shell: ShellTool
  /** Its settings file under the home directory, for a model server at `baseUrl` that takes the key in `OPENAI_API_KEY`. */
  readonly settings: (baseUrl: string) => { readonly path: string; readonly content: string }
  /** Its arguments to work on a prompt, which follows them, without a person. */
  readonly args: string
}

const codexArchitecture = process.arch === 'arm64' ? 'aarch64' : 'x86_64'

const codexArchive = (architecture: string) =>
  `https://github.com/openai/codex/releases/download/rust-v0.180.0/codex-${architecture}-unknown-linux-musl.tar.gz`

const piArchive = (architecture: string) =>
  `https://github.com/earendil-works/pi/releases/download/v1.11.0/pi-linux-${architecture}.tar.gz`

const opencodeArchive = (architecture: string) =>
  `https://github.com/anomalyco/opencode/releases/download/v2.6.7/opencode-linux-${architecture}.tar.gz`

export const harnessesUnderTest: readonly HarnessUnderTest[] = [
  {
    name: 'Codex',
    version: '0.180.0',
    archives: {
      x64: {
        url: codexArchive('x86_64'),
        sha256: '5e71d014a798f154f0bf569f7b3b580b6506ddc3981fadbe8c7947c9bb8ea008'
      },
      arm64: {
        url: codexArchive('aarch64'),
        sha256: '4ed8e88d543f90fb5d695303f739f3ec50a515cf1d8cf04f6c24e3d5c9b7409c'
      }
    },
    program: `codex-${codexArchitecture}-unknown-linux-musl`,
    shell: { name: 'exec_command', argument: 'cmd' },
    settings: baseUrl => ({
      path: '.codex/config.toml',
      content: `model = "fake-model"
model_provider = "fake"
check_for_update_on_startup = false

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
    name: 'Pi',
    version: '1.11.0',
    archives: {
      x64: { url: piArchive('x64'), sha256: '347e2f9f2a33eca08b60587e227ea9262772bf1f344708a9b7fc31f7d2bcb6ba' },
      arm64: { url: piArchive('arm64'), sha256: 'd13dfb0ea87bbac2b740b7a290e44aeded314aef8376a709cb01254528186ca9' }
    },
    program: 'pi/pi',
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
    name: 'OpenCode',
    version: '2.6.7',
    archives: {
      x64: { url: opencodeArchive('x64'), sha256: '528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217' },
      arm64: {
        url: opencodeArchive('arm64'),
        sha256: '0dfa90d9c80b232d017b6d14432306e47ed491eb9e99efdf2a8c2b4e261ee184'
      }
    },
    program: 'opencode',
    shell: { name: 'shell', argument: 'command' },
    settings: baseURL => ({
      path: '.config/opencode/opencode.json',
      content: JSON.stringify({
        autoupdate: false,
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

/** The release archive of `harness` for this machine in `directory`, downloaded unless it is there. */
export const harnessArchive = (harness: HarnessUnderTest, directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const archive = harness.archives[process.arch]

    if (archive === undefined)
      return yield* new CliError({ message: `${harness.name} has no archive for ${process.arch}` })

    const file = `${directory}/${archive.sha256}.tar.gz`

    if (yield* fs.exists(file)) return file

    yield* fs.makeDirectory(directory, { recursive: true })
    const partial = `${yield* fs.makeTempDirectoryScoped({ directory, prefix: '.download-' })}/archive`
    yield* runCommand('curl', ['-fsSL', '--retry', '3', '-o', partial, archive.url], { timeout: '10 minutes' })
    const found = digestSha256(yield* fs.readFile(partial), 'hex')

    if (found !== archive.sha256)
      return yield* new CliError({ message: `${archive.url} has the sha256 ${found}, not ${archive.sha256}` })

    yield* fs.rename(partial, file)

    return file
  }).pipe(Effect.scoped)
