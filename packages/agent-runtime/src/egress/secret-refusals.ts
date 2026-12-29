import * as Schema from 'effect/Schema'
import type { VmId } from './policy'
import { SecretRefusalReason } from './refusal'

/** Something of an Environment that Egress refused because of a Secret's reference. It never holds a value. */
export const EnvironmentSecretRefusal = Schema.Struct({
  reason: SecretRefusalReason,
  reference: Schema.String,
  /** Left out where the connection did not name it, so it may have been for another host than the Secret's. */
  host: Schema.optionalKey(Schema.String),
  port: Schema.Int,
  detail: Schema.String,
  /** When it first and last happened, in milliseconds since the epoch. */
  firstAt: Schema.Finite,
  lastAt: Schema.Finite
})

export type EnvironmentSecretRefusal = typeof EnvironmentSecretRefusal.Type

/** A program can make up references without end, which must not crowd out a refusal for another reason. */
const keptPerReason = 200

const longestReference = 300

/** The refusals of each VM since this Egress started, the latest of each reason, each kept once however often it happens. */
export const openSecretRefusals = () => {
  const refusals = new Map<VmId, Map<string, EnvironmentSecretRefusal>>()

  return {
    of: (vm: VmId): readonly EnvironmentSecretRefusal[] => [...(refusals.get(vm)?.values() ?? [])],
    forget: (vm: VmId) => void refusals.delete(vm),
    /** Whether `refused`, which happened `at` this time, is the first of its kind. */
    note: (vm: VmId, refused: Omit<EnvironmentSecretRefusal, 'firstAt' | 'lastAt'>, at: number) => {
      const own = refusals.get(vm) ?? new Map<string, EnvironmentSecretRefusal>()
      const reference = refused.reference.slice(0, longestReference)
      const key = [refused.reason, reference, refused.host, refused.port, refused.detail].join('\n')
      const known = own.get(key)

      // The last in the map is the latest.
      own.delete(key)
      const alike = [...own].filter(([, { reason }]) => reason === refused.reason)
      const [oldest] = alike

      if (alike.length >= keptPerReason && oldest !== undefined) own.delete(oldest[0])
      own.set(key, { ...refused, reference, firstAt: known?.firstAt ?? at, lastAt: at })
      refusals.set(vm, own)

      return known === undefined
    }
  }
}

export type SecretRefusals = ReturnType<typeof openSecretRefusals>
