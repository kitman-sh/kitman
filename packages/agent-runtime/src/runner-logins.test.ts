import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import {
  RunnerLoginInvalid,
  keepClaudeLogin,
  removeRunnerLogin,
  runnerClaudeLogin,
  runnerLoginFile,
  runnerLoginTexts,
  runnerWaysInVm
} from './runner-logins'

const runner = Effect.map(
  Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped()),
  dataDir => ({ dataDir, runnerId: 'runner-1' })
)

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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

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

const tokens = { accessToken: 'sk-ant-oat01-the-access-token', refreshToken: 'sk-ant-ort01-the-refresh-token' }

const normal = { kind: 'normal', claudeAiOauth: tokens } as const

describe('the Claude login an Environment mounts', () => {
  it.effect('is alone in a directory of its own, under the name Claude Code looks for', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kept = yield* runner
      expect(yield* runnerClaudeLogin(kept)).toBeUndefined()

      yield* keepClaudeLogin(kept, normal, Effect.void)
      const login = yield* runnerClaudeLogin(kept)

      expect(login).toMatchObject({ kind: 'normal', file: '.credentials.json' })
      expect(yield* fs.readDirectory(login?.directory ?? '')).toEqual(['.credentials.json'])

      yield* keepClaudeLogin(kept, { kind: 'setup_token', token: 'sk-ant-oat01-planted' }, Effect.void)
      expect(yield* runnerClaudeLogin(kept)).toEqual({ ...login, kind: 'setup_token' })
      expect(yield* fs.readDirectory(login?.directory ?? '')).toEqual(['.credentials.json'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('is none once Claude Code blanked it, as it does when its maker refuses to renew it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kept = yield* runner
      yield* keepClaudeLogin(kept, normal, Effect.void)
      yield* fs.writeFileString(
        runnerLoginFile({ ...kept, harness: 'claude' }),
        '{"kind":"normal","claudeAiOauth":{"accessToken":"","refreshToken":"","expiresAt":0}}'
      )

      expect(yield* runnerClaudeLogin(kept)).toBeUndefined()
      expect(yield* runnerLoginTexts(kept)).toEqual([])
      expect(yield* runnerWaysInVm({ ...kept, personal: true }).pipe(withEnv({}))).toEqual({})
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('is still found, and removed, where an earlier version put it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kept = yield* runner
      const earlier = `${kept.dataDir}/logins/runner-1/claude.json`
      yield* fs.makeDirectory(`${kept.dataDir}/logins/runner-1`, { recursive: true })
      yield* fs.writeFileString(earlier, '{"kind":"setup_token","token":"sk-ant-oat01-planted"}')

      expect(yield* runnerClaudeLogin(kept)).toMatchObject({ kind: 'setup_token' })
      expect(yield* runnerLoginTexts(kept)).toEqual(['sk-ant-oat01-planted'])
      expect(yield* fs.exists(earlier)).toBe(false)

      yield* fs.writeFileString(earlier, '{}')
      expect(yield* removeRunnerLogin({ ...kept, harness: 'claude' })).toBe(true)
      expect(yield* fs.exists(earlier)).toBe(false)
      expect(yield* runnerClaudeLogin(kept)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('is never read through a link an agent put in its place, which goes with it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kept = yield* runner
      const file = runnerLoginFile({ ...kept, harness: 'claude' })
      const other = `${kept.dataDir}/other.json`
      yield* keepClaudeLogin(kept, normal, Effect.void)
      yield* fs.writeFileString(other, '{"token":"a-secret-of-this-machine"}')
      yield* fs.remove(file)
      yield* fs.symlink(other, file)

      expect(yield* Effect.flip(runnerLoginTexts(kept))).toBeInstanceOf(RunnerLoginInvalid)
      expect(yield* Effect.flip(runnerClaudeLogin(kept))).toBeInstanceOf(RunnerLoginInvalid)

      yield* Effect.flip(keepClaudeLogin(kept, normal, Effect.fail('not recorded')))
      expect(yield* fs.readLink(file)).toBe(other)

      yield* removeRunnerLogin({ ...kept, harness: 'claude' })
      expect(yield* fs.readDirectory(`${kept.dataDir}/logins/runner-1/claude`)).toEqual([])
      expect(yield* fs.exists(other)).toBe(true)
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
      const withoutKey = withEnv({})
      const own = runnerWaysInVm({ ...kept, personal: true })
      const shared = runnerWaysInVm({ ...kept, personal: false })

      expect(yield* own.pipe(withoutKey)).toEqual({})
      expect(yield* own.pipe(withKey)).toEqual({ claude: ['api_key'] })

      yield* keepClaudeLogin(kept, { kind: 'setup_token', token: 'sk-ant-oat01-planted' }, Effect.void)

      expect(yield* own.pipe(withoutKey)).toEqual({ claude: ['subscription'] })
      expect(yield* own.pipe(withKey)).toEqual({ claude: ['api_key', 'subscription'] })
      expect(yield* shared.pipe(withKey)).toEqual({ claude: ['api_key'] })
      expect(yield* runnerWaysInVm({ dataDir, runnerId: 'runner-2', personal: true }).pipe(withoutKey)).toEqual({})

      yield* removeRunnerLogin({ ...kept, harness: 'claude' })
      expect(yield* own.pipe(withoutKey)).toEqual({})
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
