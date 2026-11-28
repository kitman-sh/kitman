import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import { operatorConfigHome } from './env'

const withEnv = (env: Record<string, string>) =>
  operatorConfigHome('/home/operator').pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env))
  )

describe('operator config home', () => {
  it.effect('is XDG_CONFIG_HOME when it is set', () =>
    Effect.gen(function* () {
      expect(yield* withEnv({ XDG_CONFIG_HOME: '/srv/operator-config' })).toBe('/srv/operator-config')
    })
  )

  it.effect('is ~/.config when XDG_CONFIG_HOME is unset or blank', () =>
    Effect.gen(function* () {
      expect(yield* withEnv({})).toBe('/home/operator/.config')
      expect(yield* withEnv({ XDG_CONFIG_HOME: ' ' })).toBe('/home/operator/.config')
    })
  )
})
