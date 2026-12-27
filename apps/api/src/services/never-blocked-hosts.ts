import { modelHosts } from '@kitman/agent-runtime/harness-adapters'
import { NeverBlockedHosts, ObjectStorage } from '@kitman/application'
import { kitmanHosts } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { AppConfig } from '../infra/config'

export const NeverBlockedHostsLive = Layer.effect(
  NeverBlockedHosts,
  Effect.gen(function* () {
    const { betterAuthUrl } = yield* AppConfig
    const { publicOrigin } = yield* ObjectStorage

    return { kitman: kitmanHosts({ apiUrl: betterAuthUrl, storageOrigin: publicOrigin }), modelsOf: modelHosts }
  })
)
