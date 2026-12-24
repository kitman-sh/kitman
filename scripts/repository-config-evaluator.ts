import { evaluateRepositoryConfig } from '@kitman-sh/sdk/repository/evaluate'
import type { ConfigEvaluator } from '@kitman/db/repository-config-cutover'
import * as Effect from 'effect/Effect'

/** What a checked-out kitman.config.ts declares, evaluated as a Runner evaluates it. */
export const evaluateDeclaredProfile: ConfigEvaluator = (checkout, file) =>
  evaluateRepositoryConfig(checkout, file).pipe(
    Effect.map(profile => ({
      checks: Object.keys(profile.checks ?? {}),
      commands: Object.keys(profile.commands ?? {}),
      constraints: profile.constraints ?? [],
      network: profile.network ?? [],
      services: (profile.sandbox?.services ?? []).map(service => service.kind)
    })),
    Effect.mapError(error => error.reason)
  )
