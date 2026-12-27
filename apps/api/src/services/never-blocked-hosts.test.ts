import { describe, expect, it } from '@effect/vitest'
import { makeS3ObjectStorage, NeverBlockedHosts, ObjectStorage } from '@kitman/application'
import { EnvironmentDefaultHosts, unblockableReason } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as HttpClient from 'effect/http/HttpClient'
import { AppConfig } from '../infra/config'
import { NeverBlockedHostsLive } from './never-blocked-hosts'

const storage = makeS3ObjectStorage({
  bucket: 'kitman',
  accessKeyId: 'key',
  secretAccessKey: 'unused',
  publicEndpoint: 'https://s3.kitman.example',
  http: HttpClient.make(() => Effect.die('unused'))
})

const live = NeverBlockedHostsLive.pipe(
  Layer.provide(
    Layer.merge(
      // SAFETY: test double; only the members this test exercises are provided.
      Layer.succeed(AppConfig, { betterAuthUrl: 'https://api.kitman.example/base' } as never),
      Layer.succeed(ObjectStorage, storage)
    )
  )
)

describe('NeverBlockedHosts', () => {
  it.effect("has Kitman's API and storage and the models' hosts, and leaves the default hosts to be blocked", () =>
    Effect.gen(function* () {
      const never = yield* NeverBlockedHosts

      for (const host of ['api.kitman.example', 's3.kitman.example', '*.kitman.example'])
        expect(unblockableReason(host, never)).toContain("Kitman's own")

      for (const host of ['api.anthropic.com', 'api.openai.com', '*.googleapis.com'])
        expect(unblockableReason(host, never)).toContain('agents reach their models there')

      for (const host of EnvironmentDefaultHosts.flatMap(({ hosts }) => hosts.map(entry => entry.host)))
        expect(unblockableReason(host, never)).toBeUndefined()
    }).pipe(Effect.provide(live))
  )
})
