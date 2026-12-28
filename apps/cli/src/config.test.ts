import { describe, expect, it, test } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import { resolveConfig, webUrlFor, writeUserAuth } from './config'
import { cliTest, join, makeDir, readText, writeText } from './test-support'

const modeOf = (path: string) =>
  Effect.map(FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.stat(path))), info => info.mode & 0o777)

describe('CLI config resolution', () => {
  test('uses flags before env, local config, user config, and defaults', () => {
    const resolved = resolveConfig({
      flags: { apiUrl: 'https://flag.example', workspace: 'flag-ws' },
      apiUrlFromEnv: 'https://env.example',
      localConfig: { activeWorkspaceId: 'local-ws', activeTeamId: 'local-team' },
      userConfig: { apiUrl: 'https://user.example', activeWorkspaceId: 'user-ws' }
    })

    expect(resolved.apiUrl).toBe('https://flag.example')
    expect(resolved.activeWorkspaceId).toBe('flag-ws')
    expect(resolved.activeTeamId).toBe('local-team')
  })

  test('falls back to production api url', () => {
    expect(resolveConfig({}).apiUrl).toBe('https://api.kitman.sh')
  })

  test('preserves the user Agent preferences', () => {
    const resolved = resolveConfig({
      userConfig: { userAgentPreferences: { defaultHarness: 'codex' } }
    })

    expect(resolved.userAgentPreferences).toEqual({ defaultHarness: 'codex' })
  })
})

describe('the web app that goes with an API', () => {
  const cases = [
    ['https://api.kitman.sh', {}, 'https://kitman.sh/app'],
    ['http://localhost:3002', {}, 'http://localhost:3010'],
    ['https://api.kitman.example', {}, undefined],
    ['https://api.kitman.example', { KITMAN_WEB_URL: ' ' }, undefined],
    ['https://api.kitman.sh', { KITMAN_WEB_URL: 'https://kitman.example/app' }, 'https://kitman.example/app']
  ] as const

  it.live.each(cases)('of %s with %o is %s', ([apiUrl, env, webUrl]) =>
    cliTest(
      () =>
        Effect.gen(function* () {
          expect(yield* webUrlFor(apiUrl)).toBe(webUrl)
        }),
      env
    )
  )
})

describe('CLI auth storage', () => {
  it.live('tightens existing auth directory permissions before writing credentials', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = join(root, 'kitman')
        const path = join(directory, 'auth.json')

        yield* makeDir(directory, { mode: 0o755 })
        yield* fs.chmod(directory, 0o755)

        yield* writeUserAuth({ token: 'secret' }, path)

        expect(yield* modeOf(directory)).toBe(0o700)
        expect(yield* modeOf(path)).toBe(0o600)
        expect(yield* readText(path)).toBe('{\n  "token": "secret"\n}\n')
      })
    )
  )

  it.live('replaces an existing auth-file symlink instead of following it', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = join(root, 'kitman')
        const path = join(directory, 'auth.json')
        const target = join(root, 'target.json')

        yield* makeDir(directory, { mode: 0o700 })
        yield* writeText(target, '{"token":"old"}\n')
        yield* fs.symlink(target, path)

        yield* writeUserAuth({ token: 'secret' }, path)

        expect(Exit.isFailure(yield* Effect.exit(fs.readLink(path)))).toBe(true)
        expect(yield* readText(target)).toBe('{"token":"old"}\n')
        expect(yield* readText(path)).toBe('{\n  "token": "secret"\n}\n')
        expect(yield* modeOf(path)).toBe(0o600)
      })
    )
  )
})
