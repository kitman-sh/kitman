import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { resolveCodeModeAssets } from './code-mode-assets'
import { McpPlatformLive } from './platform'

const embedded = () => [
  new File(['the sidecar bytes'], 'secure-exec-sidecar-abc123.'),
  new File(['the sh bytes'], 'sh-def456.')
]

/** 2020-01-01T00:00:00Z, in seconds. */
const LongAgo = 1_577_836_800

const withCache = Effect.fnUntraced(function* (env: Record<string, string> = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cacheHome = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-code-mode-assets-' })

  const resolve = (embeddedFiles: ReadonlyArray<Blob>) =>
    resolveCodeModeAssets({ embeddedFiles, resolveFrom: path.join(cacheHome, 'module.js') }).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ XDG_CACHE_HOME: cacheHome, ...env })))
    )

  return { fs, path, cacheHome, resolve }
})

const modifiedAt = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(Effect.map(info => Option.map(info.mtime, mtime => mtime.getTime())))

describe('Code Mode asset resolution', () => {
  it.effect('extracts the embedded sidecar, executable, and sh into the user cache', () =>
    Effect.gen(function* () {
      const { fs, path, cacheHome, resolve } = yield* withCache()

      const assets = yield* resolve(embedded())

      expect(assets.sidecar.startsWith(path.join(cacheHome, 'kitman'))).toBe(true)
      expect(yield* fs.readFileString(assets.sidecar ?? '')).toBe('the sidecar bytes')
      expect((yield* fs.stat(assets.sidecar ?? '')).mode & 0o111).toBe(0o111)
      expect(yield* fs.readFileString(path.join(assets.commandsDir ?? '', 'sh'))).toBe('the sh bytes')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('reuses a complete extracted copy without rewriting it', () =>
    Effect.gen(function* () {
      const { fs, path, resolve } = yield* withCache()
      const first = yield* resolve(embedded())
      const sh = path.join(first.commandsDir ?? '', 'sh')
      yield* fs.utimes(first.sidecar ?? '', LongAgo, LongAgo)
      yield* fs.utimes(sh, LongAgo, LongAgo)

      const second = yield* resolve(embedded())

      expect(second).toEqual(first)
      expect(yield* modifiedAt(fs, first.sidecar ?? '')).toEqual(Option.some(LongAgo * 1000))
      expect(yield* modifiedAt(fs, sh)).toEqual(Option.some(LongAgo * 1000))
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('replaces a truncated sidecar and a missing sh', () =>
    Effect.gen(function* () {
      const { fs, path, resolve } = yield* withCache()
      const first = yield* resolve(embedded())
      yield* fs.truncate(first.sidecar ?? '', 3)
      yield* fs.remove(path.join(first.commandsDir ?? '', 'sh'))

      const second = yield* resolve(embedded())

      expect(yield* fs.readFileString(second.sidecar ?? '')).toBe('the sidecar bytes')
      expect(yield* fs.readFileString(path.join(second.commandsDir ?? '', 'sh'))).toBe('the sh bytes')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('without embedded assets, uses the installed sidecar and links the installed sh into the user cache', () =>
    Effect.gen(function* () {
      const { fs, path, cacheHome } = yield* withCache()

      const resolve = resolveCodeModeAssets({ embeddedFiles: [], resolveFrom: import.meta.url }).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ XDG_CACHE_HOME: cacheHome })))
      )

      const first = yield* resolve
      const second = yield* resolve

      expect(yield* fs.exists(first.sidecar)).toBe(true)
      expect(first.commandsDir.startsWith(path.join(cacheHome, 'kitman'))).toBe(true)
      expect(yield* fs.readDirectory(first.commandsDir)).toEqual(['sh'])
      expect(yield* fs.exists(path.join(first.commandsDir, 'sh'))).toBe(true)
      // Copied as a regular file, not a symlink into an ephemeral worktree.
      expect(Exit.isFailure(yield* Effect.exit(fs.readLink(path.join(first.commandsDir, 'sh'))))).toBe(true)
      expect(second).toEqual(first)
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('sweeps dangling secure-exec-commands-* directories on resolution', () =>
    Effect.gen(function* () {
      const { fs, path, cacheHome } = yield* withCache()
      const dangling = path.join(cacheHome, 'kitman', 'secure-exec-commands-deadbeef00000000')
      yield* fs.makeDirectory(dangling, { recursive: true })
      yield* fs.symlink('/nonexistent/worktree/sh', path.join(dangling, 'sh'))

      const resolved = yield* resolveCodeModeAssets({ embeddedFiles: [], resolveFrom: import.meta.url }).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ XDG_CACHE_HOME: cacheHome })))
      )

      expect(yield* fs.exists(dangling)).toBe(false)
      expect(yield* fs.exists(path.join(resolved.commandsDir, 'sh'))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('without embedded assets or node_modules, names the missing sidecar, the platform and the fix', () =>
    Effect.gen(function* () {
      const { resolve } = yield* withCache()

      const error = yield* Effect.flip(resolve([]))

      expect(error.message).toContain('secure-exec sidecar')
      expect(error.message).toContain(`${process.platform}-${process.arch}`)
      expect(error.message).toContain('reinstall kitman from the control plane')
      expect(error.message).toContain('SECURE_EXEC_SIDECAR_BIN')
      expect(error.message).not.toContain('$bunfs')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('an unwritable cache directory names that directory, the platform and SECURE_EXEC_SIDECAR_BIN', () =>
    Effect.gen(function* () {
      const { fs, path, cacheHome, resolve } = yield* withCache()
      // A file where the directory belongs, since root ignores directory permissions.
      yield* fs.writeFileString(path.join(cacheHome, 'kitman'), '')

      const error = yield* Effect.flip(resolve(embedded()))

      expect(error.message).toContain(path.join(cacheHome, 'kitman'))
      expect(error.message).toContain(`${process.platform}-${process.arch}`)
      expect(error.message).toContain('SECURE_EXEC_SIDECAR_BIN')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('an sh that cannot be extracted names the platform and SECURE_EXEC_WASM_COMMANDS_DIR', () =>
    Effect.gen(function* () {
      const { fs, path, cacheHome, resolve } = yield* withCache({ SECURE_EXEC_SIDECAR_BIN: '/opt/secure-exec/sidecar' })
      // A file where the directory belongs, since root ignores directory permissions.
      yield* fs.writeFileString(path.join(cacheHome, 'kitman'), '')

      const error = yield* Effect.flip(resolve(embedded()))

      expect(error.message).toContain(`${process.platform}-${process.arch}`)
      expect(error.message).toContain('SECURE_EXEC_WASM_COMMANDS_DIR')
      expect(error.message).not.toContain('SECURE_EXEC_SIDECAR_BIN')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('without embedded assets, an unwritable cache directory names it, not a missing sh, when linking sh', () =>
    Effect.gen(function* () {
      const { fs, path, cacheHome } = yield* withCache()
      // A file where the directory belongs, since root ignores directory permissions.
      yield* fs.writeFileString(path.join(cacheHome, 'kitman'), '')

      const error = yield* Effect.flip(
        resolveCodeModeAssets({ embeddedFiles: [], resolveFrom: import.meta.url }).pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ XDG_CACHE_HOME: cacheHome })))
        )
      )

      expect(error.message).toContain(path.join(cacheHome, 'kitman'))
      expect(error.message).toContain('Make that directory writable')
      expect(error.message).toContain('SECURE_EXEC_WASM_COMMANDS_DIR')
      expect(error.message).not.toContain('reinstall')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('SECURE_EXEC_SIDECAR_BIN and SECURE_EXEC_WASM_COMMANDS_DIR win over embedded assets', () =>
    Effect.gen(function* () {
      const { fs, path, cacheHome, resolve } = yield* withCache({
        SECURE_EXEC_SIDECAR_BIN: '/opt/secure-exec/sidecar',
        SECURE_EXEC_WASM_COMMANDS_DIR: '/opt/secure-exec/commands'
      })

      const assets = yield* resolve(embedded())

      expect(assets).toEqual({ sidecar: '/opt/secure-exec/sidecar', commandsDir: '/opt/secure-exec/commands' })
      expect(yield* fs.exists(path.join(cacheHome, 'kitman'))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )
})
