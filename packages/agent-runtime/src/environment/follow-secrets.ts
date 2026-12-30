import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import * as Stream from 'effect/Stream'
import * as SubscriptionRef from 'effect/SubscriptionRef'
import type { EnvironmentSecrets } from '../egress/policy'
import type { EngineValue } from './engine'

/** Until Egress takes what an Environment may reach now, a host just blocked is reached, and a Secret just revoked sent. */
export const policyRetries = Schedule.min([Schedule.exponential('200 millis'), Schedule.spaced('10 seconds')])

/** Gives Egress, which has `applied`, each change of `secrets`, trying the newest again until it is taken. */
export const followSecrets = (
  engine: EngineValue,
  environment: string,
  {
    secrets,
    applied,
    given = held => held
  }: {
    readonly secrets: SubscriptionRef.SubscriptionRef<EnvironmentSecrets>
    readonly applied: EnvironmentSecrets
    /** What the Environment is given for the Secrets held, with any it always has. */
    readonly given?: (secrets: EnvironmentSecrets) => EnvironmentSecrets
  }
) => {
  let held = applied

  const applyNewest = Effect.gen(function* () {
    const newest = yield* SubscriptionRef.get(secrets)

    if (newest === held) return
    yield* engine.setSecrets(environment, given(newest))
    held = newest
  })

  return Stream.runForEach(SubscriptionRef.changes(secrets), () =>
    applyNewest.pipe(
      Effect.tapError(({ message }) =>
        Effect.logWarning('environment_secrets_not_changed', { environment, reason: message })
      ),
      Effect.retry({ while: ({ _tag }) => _tag !== 'EnvironmentLost', schedule: policyRetries })
    )
  ).pipe(Effect.ignore)
}
