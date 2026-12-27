import { postgresChecks, profileConstraints, profileNetwork } from '@kitman/agent-runtime/repository-profile'
import { evaluateRepositoryConfig, findRepositoryConfig } from '@kitman-sh/sdk/repository/evaluate'
import type { RepositoryProfile } from '@kitman-sh/sdk/repository'
import type { ConfigReader, DeclaredProfile } from '@kitman/db/repository-config-cutover'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'

const declaredBy = (profile: RepositoryProfile): DeclaredProfile => ({
  checks: Object.entries(profile.checks ?? {}).map(([name, check]) => ({
    name,
    ...(Predicate.isString(check) || check.changedCommand === undefined
      ? undefined
      : { changedCommand: check.changedCommand }),
    ...(Predicate.isString(check) || check.paths === undefined ? undefined : { paths: check.paths })
  })),
  commands: Object.keys(profile.commands ?? {}),
  constraints: profileConstraints(profile),
  network: profileNetwork(profile).hosts,
  postgresChecks: postgresChecks(profile)
})

/** The kitman.config.ts that applies in a checkout, found, evaluated and normalized as a Runner does. */
export const readDeclaredProfile: ConfigReader = (checkout, pathPrefix) =>
  Effect.gen(function* () {
    const found = yield* findRepositoryConfig(checkout, pathPrefix)

    if (Option.isNone(found)) return undefined

    return { file: found.value, declared: declaredBy(yield* evaluateRepositoryConfig(checkout, found.value)) }
  }).pipe(Effect.catch(error => Effect.succeed({ file: error.file, invalid: error.reason })))
