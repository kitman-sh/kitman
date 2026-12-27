import { modelNetworkHosts } from '@kitman/agent-runtime/harness-adapters'
import { ObjectStorage, RequiredNetworkHosts } from '@kitman/application'
import { openNetworkRunnerHosts } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { AppConfig } from '../infra/config'

/** This control plane's API and storage, and where every Harness reaches its models. */
export const RequiredNetworkHostsLive = Layer.effect(
  RequiredNetworkHosts,
  Effect.gen(function* () {
    const { betterAuthUrl } = yield* AppConfig
    const { publicOrigin } = yield* ObjectStorage

    return {
      kitman: openNetworkRunnerHosts({ apiUrl: betterAuthUrl, storageOrigin: publicOrigin }),
      models: modelNetworkHosts.map(host => `${host}:443`)
    }
  })
)
