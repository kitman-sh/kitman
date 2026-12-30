import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { keepClaudeLogin, removeRunnerLogin, runnerWaysInVm } from './runner-logins'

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
