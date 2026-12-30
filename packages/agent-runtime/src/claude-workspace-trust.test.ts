import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonString, encodePrettyJsonString } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import { sweepStaleClaudeTrustDirs, trustClaudeWorkspace } from './claude-workspace-trust'

const readConfig = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return yield* decodeJsonString(yield* fs.readFileString(`${home}/.claude.json`))
  })

/** Claude Code saves `.claude.json` from a read made under its `.claude.json.lock` directory lock. */
const claudeCodeSaves = (home: string, key: string, holdMs: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = `${home}/.claude.json`
    const config = yield* readConfig(home)

    if (!RuntimeType.isJsonObject(config)) return yield* Effect.die('not an object')

    yield* Effect.sleep(holdMs)
    yield* fs.writeFileString(
      file,
      yield* encodePrettyJsonString(Object.fromEntries([...Object.entries(config), [key, true]]))
    )
    yield* fs.remove(`${file}.lock`, { recursive: true })
  })

const codeMode = { codeModeCaveatsAcceptedV1: true, codeModeAutoModeCaveatAcceptedV1: true }

describe('trustClaudeWorkspace', () => {
  // KIT-534: Code Mode otherwise holds an interactive launch at its opt-in dialog, as the folder trust prompt did.
  it.effect('records Code Mode as accepted for a workspace already trusted', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const trusted = { projects: { '/runs/attempt': { hasTrustDialogAccepted: true } } }

      yield* fs.writeFileString(`${home}/.claude.json`, yield* encodePrettyJsonString(trusted))
      yield* trustClaudeWorkspace(home, '/runs/attempt')

      expect(yield* readConfig(home)).toEqual({ ...trusted, ...codeMode })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('approves a Step’s own API key beside the answers already there, and never one its owner refused', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const key = 'sk-ant-api03-a-key-that-is-long-enough'
      const end = key.slice(-20)

      const save = (answers: RuntimeType.JsonObject) =>
        Effect.flatMap(encodePrettyJsonString({ customApiKeyResponses: answers }), json =>
          fs.writeFileString(`${home}/.claude.json`, json)
        )

      yield* save({ approved: ['one'], rejected: ['other'] })
      yield* trustClaudeWorkspace(home, '/runs/attempt', key)
      yield* trustClaudeWorkspace(home, '/runs/attempt', key)
      expect(yield* readConfig(home)).toMatchObject({
        customApiKeyResponses: { approved: ['one', end], rejected: ['other'] }
      })

      yield* save({ approved: [], rejected: [end] })
      const refused = yield* Effect.flip(trustClaudeWorkspace(home, '/runs/other', key))

      expect(String(refused)).toContain('refused')
      expect(yield* readConfig(home)).toEqual({ customApiKeyResponses: { approved: [], rejected: [end] } })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  // KIT-458: Steps launching Claude together each wrote `.claude.json` from a read made before another's write.
  it.effect('keeps the trust of every workspace when Steps launch together', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const workspaces = Array.from({ length: 8 }, (_, index) => `/runs/attempt-${index}`)

      yield* fs.writeFileString(`${home}/.claude.json`, '{"oauthAccount":{"emailAddress":"kept"}}')
      yield* Effect.forEach(workspaces, workspace => trustClaudeWorkspace(home, workspace), {
        concurrency: 'unbounded'
      })

      expect(yield* readConfig(home)).toEqual({
        oauthAccount: { emailAddress: 'kept' },
        codeModeCaveatsAcceptedV1: true,
        codeModeAutoModeCaveatAcceptedV1: true,
        projects: Object.fromEntries(workspaces.map(workspace => [workspace, { hasTrustDialogAccepted: true }]))
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  // KIT-466: a Claude Code session saving its stale copy of `.claude.json` dropped a launching Step's trust.
  it.live('waits for a Claude Code session holding the config lock, so its save keeps every trust', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const workspaces = Array.from({ length: 4 }, (_, index) => `/runs/attempt-${index}`)

      yield* fs.writeFileString(`${home}/.claude.json`, '{}')
      yield* fs.makeDirectory(`${home}/.claude.json.lock`)

      const session = yield* Effect.forkChild(claudeCodeSaves(home, 'sessionSaved', 300))

      yield* Effect.forEach(workspaces, workspace => trustClaudeWorkspace(home, workspace), {
        concurrency: 'unbounded'
      })
      yield* Fiber.join(session)

      expect(yield* readConfig(home)).toEqual({
        sessionSaved: true,
        codeModeCaveatsAcceptedV1: true,
        codeModeAutoModeCaveatAcceptedV1: true,
        projects: Object.fromEntries(workspaces.map(workspace => [workspace, { hasTrustDialogAccepted: true }]))
      })
      expect(yield* fs.exists(`${home}/.claude.json.lock`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('takes over a config lock its holder abandoned', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const lock = `${home}/.claude.json.lock`
      const abandoned = (yield* Clock.currentTimeMillis) / 1000 - 60

      yield* fs.writeFileString(`${home}/.claude.json`, '{}')
      yield* fs.makeDirectory(lock)
      yield* fs.utimes(lock, abandoned, abandoned)
      yield* trustClaudeWorkspace(home, '/runs/attempt')

      expect(yield* readConfig(home)).toEqual({
        ...codeMode,
        projects: { '/runs/attempt': { hasTrustDialogAccepted: true } }
      })
      expect(yield* fs.exists(lock)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('writes the trust again when a writer that ignores the lock overwrites it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const file = `${home}/.claude.json`
      let overwrites = 1

      yield* fs.writeFileString(file, '{}')
      yield* trustClaudeWorkspace(home, '/runs/attempt').pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.andThen(fs.rename(from, to), overwrites-- > 0 ? fs.writeFileString(file, '{}') : Effect.void)
        })
      )

      expect(yield* readConfig(home)).toEqual({
        ...codeMode,
        projects: { '/runs/attempt': { hasTrustDialogAccepted: true } }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails when the trust keeps being overwritten, rather than launch into the prompt', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const file = `${home}/.claude.json`

      yield* fs.writeFileString(file, '{}')

      const error = yield* Effect.flip(
        trustClaudeWorkspace(home, '/runs/attempt').pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) => Effect.andThen(fs.rename(from, to), fs.writeFileString(file, '{}'))
          })
        )
      )

      expect(error._tag).toBe('ClaudeTrustNotRecorded')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('leaves nothing beside the config once the trust is written', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()

      yield* trustClaudeWorkspace(home, '/runs/attempt')

      expect(yield* fs.readDirectory(home)).toEqual(['.claude.json'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('leaves nothing beside the config when the write fails', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()

      yield* fs.writeFileString(`${home}/.claude.json`, '{}')

      const error = yield* Effect.flip(
        trustClaudeWorkspace(home, '/runs/attempt').pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (_from, to) => fs.rename(`${home}/missing`, to)
          })
        )
      )

      expect(error._tag).toBe('PlatformError')
      expect(yield* fs.readDirectory(home)).toEqual(['.claude.json'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails when the config is not one it can add the trust to', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()

      yield* fs.writeFileString(`${home}/.claude.json`, '[]')

      const error = yield* Effect.flip(trustClaudeWorkspace(home, '/runs/attempt'))

      expect(error._tag).toBe('ClaudeTrustNotRecorded')
      expect(yield* fs.readFileString(`${home}/.claude.json`)).toBe('[]')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('sweeps stale empty .claude.json.kitman-* directories while keeping non-empty or fresh ones', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const staleEmpty = `${home}/.claude.json.kitman-stale`
      const staleNonEmpty = `${home}/.claude.json.kitman-nonempty`
      const freshEmpty = `${home}/.claude.json.kitman-fresh`

      yield* fs.makeDirectory(staleEmpty)
      yield* fs.makeDirectory(staleNonEmpty)
      yield* fs.writeFileString(`${staleNonEmpty}/.claude.json`, '{}')
      yield* fs.makeDirectory(freshEmpty)

      const oldSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 300
      yield* fs.utimes(staleEmpty, oldSeconds, oldSeconds)
      yield* fs.utimes(staleNonEmpty, oldSeconds, oldSeconds)

      yield* sweepStaleClaudeTrustDirs(home)

      expect(yield* fs.exists(staleEmpty)).toBe(false)
      expect(yield* fs.exists(staleNonEmpty)).toBe(true)
      expect(yield* fs.exists(freshEmpty)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
