import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Result from 'effect/Result'
import {
  claudeLoginKind,
  codexLoginIn,
  RunnerLoginInvalid,
  keepClaudeLogin,
  keepCodexLogin,
  readClaudeLogin,
  readCodexLogin,
  removeRunnerLogin,
  runnerLoginFile,
  runnerLoginTexts,
  runnerWaysInVm
} from './runner-logins'

const runner = Effect.map(
  Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped()),
  dataDir => ({ dataDir, runnerId: 'runner-1' })
)

const sampleCodexLogin = {
  auth_mode: 'chatgpt' as const,
  OPENAI_API_KEY: null,
  tokens: {
    id_token: 'fake-id-token-0123456789abcdef',
    access_token: 'fake-access-token-0123456789abcdef',
    refresh_token: 'fake-refresh-token-0123456789abcdef',
    account_id: 'fake-account'
  },
  last_refresh: '2026-12-01T00:00:00Z'
}

describe("the texts of a Runner's logins", () => {
  it.effect('are each token of the login it has, and none without one', () =>
    Effect.gen(function* () {
      const kept = yield* runner

      expect(yield* runnerLoginTexts(kept)).toEqual([])

      const claudeAiOauth = {
        accessToken: 'sk-ant-oat01-the-access-token',
        refreshToken: 'sk-ant-ort01-the-refresh-token',
        subscriptionType: 'a-subscription-type'
      }

      yield* keepClaudeLogin(kept, { kind: 'normal', claudeAiOauth }, Effect.void)

      expect(yield* runnerLoginTexts(kept)).toEqual([claudeAiOauth.accessToken, claudeAiOauth.refreshToken])
      expect(claudeLoginKind(yield* readClaudeLogin(runnerLoginFile({ ...kept, harness: 'claude' })))).toBe('normal')

      yield* (yield* FileSystem.FileSystem).writeFileString(
        runnerLoginFile({ ...kept, harness: 'claude' }),
        encodeJsonStringSync({ claudeAiOauth })
      )

      expect(claudeLoginKind(yield* readClaudeLogin(runnerLoginFile({ ...kept, harness: 'claude' })))).toBe('normal')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('includes Codex tokens from an isolated directory, and removes the empty directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const kept = yield* runner
      const claudeFile = runnerLoginFile({ ...kept, harness: 'claude' })
      const codexFile = runnerLoginFile({ ...kept, harness: 'codex' })

      expect(path.dirname(codexFile)).not.toBe(path.dirname(claudeFile))

      yield* keepCodexLogin(kept, sampleCodexLogin, Effect.void)
      expect(yield* readCodexLogin(codexFile)).toEqual(sampleCodexLogin)
      expect(yield* runnerLoginTexts(kept)).toEqual([
        sampleCodexLogin.tokens.access_token,
        sampleCodexLogin.tokens.refresh_token,
        sampleCodexLogin.tokens.id_token
      ])

      expect(yield* removeRunnerLogin({ ...kept, harness: 'codex' })).toBe(true)
      expect(yield* fs.exists(codexFile)).toBe(false)
      expect(yield* fs.exists(path.dirname(codexFile))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it('rejects Codex API-key files and invalid JSON without quoting them', () => {
    const apiKeyFile = encodeJsonStringSync({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-proj-planted-secret' })
    const rejected = codexLoginIn(apiKeyFile)

    expect(Result.isFailure(rejected)).toBe(true)
    const apiKeyMessage = Result.isFailure(rejected) ? rejected.failure.message : ''
    expect(apiKeyMessage).toContain('API key')
    expect(apiKeyMessage).not.toContain('planted-secret')

    const broken = codexLoginIn('planted-not-json')

    expect(Result.isFailure(broken)).toBe(true)
    const brokenMessage = Result.isFailure(broken) ? broken.failure.message : ''
    expect(brokenMessage).not.toContain('planted-not-json')
  })

  it.effect.each(['', '{"kind":"setup_token"}'])('fail for a file that has none to look for: %j', content =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kept = yield* runner
      const file = runnerLoginFile({ ...kept, harness: 'claude' })
      yield* fs.makeDirectory((yield* Path.Path).dirname(file), { recursive: true })
      yield* fs.writeFileString(file, content)

      expect(yield* Effect.flip(runnerLoginTexts(kept))).toBeInstanceOf(RunnerLoginInvalid)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

const withEnv = (env: Record<string, string>) =>
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))

describe('the ways in a Runner has for vm', () => {
  it.effect('are its key and the login its owner keeps on it, never a login on a shared Runner', () =>
    Effect.gen(function* () {
      const dataDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const kept = { dataDir, runnerId: 'runner-1' }
      const withKey = withEnv({ ANTHROPIC_API_KEY: 'fake-key' })
      const withCodexKey = withEnv({ OPENAI_API_KEY: 'fake-openai-key' })
      const withBothKeys = withEnv({ ANTHROPIC_API_KEY: 'fake-key', OPENAI_API_KEY: 'fake-openai-key' })
      const withoutKey = withEnv({})
      const own = runnerWaysInVm({ ...kept, personal: true })
      const shared = runnerWaysInVm({ ...kept, personal: false })

      expect(yield* own.pipe(withoutKey)).toEqual({})
      expect(yield* own.pipe(withKey)).toEqual({ claude: ['api_key'], pi: ['api_key'], opencode: ['api_key'] })
      expect(yield* own.pipe(withCodexKey)).toEqual({ codex: ['api_key'], pi: ['api_key'], opencode: ['api_key'] })
      expect(yield* shared.pipe(withCodexKey)).toEqual({ codex: ['api_key'], pi: ['api_key'], opencode: ['api_key'] })
      expect(yield* own.pipe(withBothKeys)).toEqual({
        claude: ['api_key'],
        codex: ['api_key'],
        pi: ['api_key'],
        opencode: ['api_key']
      })

      yield* keepClaudeLogin(kept, { kind: 'setup_token', token: 'sk-ant-oat01-planted' }, Effect.void)

      expect(yield* own.pipe(withoutKey)).toEqual({ claude: ['subscription'] })
      expect(yield* own.pipe(withKey)).toEqual({
        claude: ['api_key', 'subscription'],
        pi: ['api_key'],
        opencode: ['api_key']
      })
      expect(yield* shared.pipe(withKey)).toEqual({ claude: ['api_key'], pi: ['api_key'], opencode: ['api_key'] })
      expect(yield* own.pipe(withCodexKey)).toEqual({
        claude: ['subscription'],
        codex: ['api_key'],
        pi: ['api_key'],
        opencode: ['api_key']
      })
      expect(yield* runnerWaysInVm({ dataDir, runnerId: 'runner-2', personal: true }).pipe(withoutKey)).toEqual({})

      const withGeminiKey = withEnv({ GEMINI_API_KEY: 'fake-gemini-key' })
      expect(yield* own.pipe(withGeminiKey)).toEqual({
        claude: ['subscription'],
        pi: ['api_key'],
        opencode: ['api_key']
      })

      yield* keepCodexLogin(kept, sampleCodexLogin, Effect.void)

      expect(yield* own.pipe(withoutKey)).toEqual({ claude: ['subscription'], codex: ['subscription'] })
      expect(yield* own.pipe(withCodexKey)).toEqual({
        claude: ['subscription'],
        codex: ['api_key', 'subscription'],
        pi: ['api_key'],
        opencode: ['api_key']
      })
      expect(yield* shared.pipe(withCodexKey)).toEqual({
        codex: ['api_key'],
        pi: ['api_key'],
        opencode: ['api_key']
      })

      yield* removeRunnerLogin({ ...kept, harness: 'claude' })
      expect(yield* own.pipe(withoutKey)).toEqual({ codex: ['subscription'] })

      yield* removeRunnerLogin({ ...kept, harness: 'codex' })
      expect(yield* own.pipe(withoutKey)).toEqual({})
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
