import * as Config from 'effect/Config'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { digestSha256 } from '@kitman/core/crypto'
import { embeddedFile, extractEmbeddedFile, type EmbeddedFile } from '@kitman/core/embedded-files'

/** Where secure-exec's sandbox comes from: what a release embeds, or else the installed packages, as in a source checkout. */
export type CodeModeAssets = {
  readonly sidecar: string
  readonly commandsDir: string
}

export class CodeModeAssetError extends Data.TaggedError('CodeModeAssetError')<{ readonly message: string }> {}

type ResolveCodeModeAssetsInput = {
  /** `Bun.embeddedFiles`: the sidecar and `sh` a release compile embeds, named `<name>-<content hash>.`. */
  readonly embeddedFiles: ReadonlyArray<Blob>
  /** The module `secure-exec` is resolved from when nothing is embedded, as in a source checkout. */
  readonly resolveFrom: string
}

const optionalString = (name: string) => Config.String(name).pipe(Config.withDefault(''))

const AssetEnv = Config.all({
  sidecar: optionalString('SECURE_EXEC_SIDECAR_BIN'),
  commandsDir: optionalString('SECURE_EXEC_WASM_COMMANDS_DIR'),
  cacheHome: optionalString('XDG_CACHE_HOME')
})

export const resolveCodeModeAssets = Effect.fnUntraced(function* (input: ResolveCodeModeAssetsInput) {
  const path = yield* Path.Path
  const env = yield* AssetEnv.pipe(Effect.orDie)
  const directory = path.join(env.cacheHome === '' ? path.join(homedir(), '.cache') : env.cacheHome, 'kitman')

  const sidecar = embeddedFile(input.embeddedFiles, 'secure-exec-sidecar')
  const sh = embeddedFile(input.embeddedFiles, 'sh')

  const core = Effect.try(() =>
    createRequire(createRequire(input.resolveFrom).resolve('secure-exec')).resolve('@secure-exec/core')
  )

  const platform = `${process.platform}-${process.arch}`
  const sidecarOverride = 'SECURE_EXEC_SIDECAR_BIN to a secure-exec-sidecar binary'
  const shOverride = "SECURE_EXEC_WASM_COMMANDS_DIR to a directory holding secure-exec's sh"

  const missing = (asset: string, override: string) =>
    new CodeModeAssetError({
      message:
        `Code Mode cannot start: this kitman has no ${asset} for ${platform} to extract to ` +
        `${directory}. To fix it, reinstall kitman from the control plane, or set ${override}.`
    })

  const unwritable = (action: string, override: string) => (error: { readonly message: string }) =>
    new CodeModeAssetError({
      message:
        `Code Mode cannot ${action} ${directory}: ${error.message}. Make that directory writable, set ` +
        `XDG_CACHE_HOME to one that is, or set ${override}.`
    })

  const extract = (file: EmbeddedFile, name: string, override: string) =>
    extractEmbeddedFile(directory, file, name).pipe(
      Effect.mapError(unwritable(`extract its ${platform} ${name} to`, override))
    )

  return {
    sidecar:
      env.sidecar !== ''
        ? env.sidecar
        : sidecar !== undefined
          ? yield* extract(sidecar, 'secure-exec-sidecar', sidecarOverride)
          : yield* core.pipe(
              Effect.flatMap(installedSidecar),
              Effect.mapError(() => missing('secure-exec sidecar', sidecarOverride))
            ),
    commandsDir:
      env.commandsDir !== ''
        ? env.commandsDir
        : sh !== undefined
          ? path.dirname(yield* extract(sh, 'sh', shOverride))
          : yield* core.pipe(
              Effect.mapError(() => missing('secure-exec guest sh', shOverride)),
              Effect.flatMap(installed =>
                shellOnlyCommandsDir(installed, directory).pipe(
                  Effect.mapError(unwritable("link secure-exec's guest sh in", shOverride))
                )
              )
            )
  } satisfies CodeModeAssets
})

/** The installed `@secure-exec/core`'s sidecar binary, as secure-exec would spawn it itself. */
const installedSidecar = (core: string) =>
  Effect.try(() => createRequire(core)('@secure-exec/sidecar').getSidecarPath()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.String))
  )

/** Best-effort sweep of legacy or dangling `secure-exec-commands-*` cache dirs (e.g. broken symlinks into deleted worktrees). */
const sweepDanglingCommandsDirs = (cache: string, keep: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const entries = yield* fs.readDirectory(cache).pipe(Effect.orElseSucceed(() => []))

    for (const entry of entries) {
      if (!entry.startsWith('secure-exec-commands-')) continue
      const candidate = path.join(cache, entry)

      if (candidate === keep) continue
      const shPath = path.join(candidate, 'sh')

      const linkInfo = yield* fs.stat(shPath).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )

      if (!linkInfo) yield* Effect.ignore(fs.remove(candidate, { recursive: true, force: true }))
    }
  }).pipe(Effect.ignore)

/**
 * A directory in `cache` holding only a copy of the installed `@secure-exec/core`'s guest `sh`, keyed by its file
 * content hash so ephemeral worktrees share one cache entry and never leave dangling symlinks behind.
 */
const shellOnlyCommandsDir = Effect.fnUntraced(function* (core: string, cache: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sh = path.join(path.dirname(core), '..', 'commands', 'sh')
  const bytes = yield* fs.readFile(sh)
  const hash = digestSha256(bytes, 'hex').slice(0, 16)
  const directory = path.join(cache, `secure-exec-commands-${hash}`)
  const target = path.join(directory, 'sh')

  yield* sweepDanglingCommandsDirs(cache, directory)

  const existing = yield* fs.readLink(target).pipe(
    Effect.as('symlink' as const),
    Effect.catch(() =>
      fs.readFile(target).pipe(
        Effect.map(found =>
          digestSha256(found, 'hex').slice(0, 16) === hash ? ('valid' as const) : ('stale' as const)
        ),
        Effect.orElseSucceed(() => 'missing' as const)
      )
    )
  )

  if (existing === 'valid') return directory

  // Renamed into place, so a process resolving at the same time never sees a missing or half-written copy.
  const staged = `${target}.${process.pid}.partial`
  yield* fs.makeDirectory(directory, { recursive: true })
  yield* fs.remove(staged, { force: true })
  yield* fs.writeFile(staged, bytes, { mode: 0o755 })
  yield* fs.rename(staged, target)

  return directory
})
