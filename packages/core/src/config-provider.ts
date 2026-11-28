import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'

/** Where Docker Swarm mounts a service's secrets, one file per key. */
export const secretsDirectory = '/run/secrets'

/** Every Kitman process's configuration: the environment first, then a file per key under `rootPath`. */
export const kitmanConfigProvider = (options?: { readonly rootPath?: string; readonly env?: Record<string, string> }) =>
  Effect.map(ConfigProvider.fromDir({ rootPath: options?.rootPath ?? secretsDirectory }), files =>
    ConfigProvider.orElse(ConfigProvider.fromEnv({ env: options?.env }), files)
  )

export const kitmanConfig = (options?: Parameters<typeof kitmanConfigProvider>[0]) =>
  ConfigProvider.layer(kitmanConfigProvider(options))
