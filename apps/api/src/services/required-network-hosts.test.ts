import { describe, expect, it } from '@effect/vitest'
import { ObjectStorage, RequiredNetworkHosts, unconfiguredObjectStorage } from '@kitman/application'
import { unblockableReason } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { AppConfig } from '../infra/config'
import { RequiredNetworkHostsLive } from './required-network-hosts'

const required = RequiredNetworkHostsLive.pipe(
  Layer.provide(
    Layer.merge(
      Layer.succeed(AppConfig, {
        postgresUrl: Redacted.make('postgres://unused'),
        betterAuthSecret: Redacted.make('unused'),
        betterAuthUrl: 'https://api.kitman.test',
        cliOauthClientId: 'kitman-cli',
        corsOrigins: [],
        port: 3000
      }),
      Layer.succeed(ObjectStorage, { ...unconfiguredObjectStorage, publicOrigin: 'https://s3.kitman.test:9000' })
    )
  )
)

describe('the hosts nobody may block', () => {
  it.effect('are the API, its storage and where agents reach their models, but no default host', () =>
    Effect.gen(function* () {
      const hosts = yield* RequiredNetworkHosts

      for (const own of ['api.kitman.test', 's3.kitman.test'])
        expect(unblockableReason(own, hosts)).toContain(`${own} is Kitman's own`)

      expect(unblockableReason('api.anthropic.com', hosts)).toContain('agents reach their model at api.anthropic.com')

      for (const host of ['registry.npmjs.org', 'github.com', 'api.github.com'])
        expect(unblockableReason(host, hosts)).toBeUndefined()
    }).pipe(Effect.provide(required))
  )
})
