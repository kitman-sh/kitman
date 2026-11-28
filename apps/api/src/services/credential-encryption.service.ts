import {
  CredentialEncryptionKey,
  CredentialEncryptionServiceLive as ApplicationCredentialEncryptionServiceLive
} from '@kitman/application'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { AppConfig } from '../infra/config'

export { CredentialEncryptionService } from '@kitman/application'

export type { CredentialEncryptionServiceValue, EncryptedCredentialPayload } from '@kitman/application'

const CredentialEncryptionKeyFromAppConfigLive = Layer.effect(
  CredentialEncryptionKey,
  Effect.map(AppConfig, config =>
    CredentialEncryptionKey.of(
      config.credentialEncryptionKey === undefined ? {} : { value: config.credentialEncryptionKey }
    )
  )
)

export const CredentialEncryptionServiceLive = ApplicationCredentialEncryptionServiceLive.pipe(
  Layer.provide(CredentialEncryptionKeyFromAppConfigLive)
)
