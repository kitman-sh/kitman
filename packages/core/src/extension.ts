import * as Schema from 'effect/Schema'
import { SafeJson } from './run'

const NativeExtensionTargets = ['runner_backend', 'harness', 'sandbox'] as const

export const NativeExtensionTarget = Schema.Literals(NativeExtensionTargets)

export type NativeExtensionTarget = (typeof NativeExtensionTarget)['Type']

const NativeExtensionPolicies = ['optional', 'required'] as const

const NativeExtensionPolicy = Schema.Literals(NativeExtensionPolicies)

type NativeExtensionPolicy = (typeof NativeExtensionPolicy)['Type']

const NativeExtensionIdentity = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(120),
  Schema.isPattern(new RegExp('^[a-z0-9][a-z0-9_-]*(\\.[a-z0-9][a-z0-9_-]*)+$', 'u'))
)

/**
 * Authoring-side reference to a namespaced, versioned native extension. Unknown
 * identities stay valid so optional payloads survive round trips until a
 * supporting implementation is selected.
 */
export const NativeExtensionRef = Schema.Struct({
  extensionId: NativeExtensionIdentity,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(10)),
  policy: NativeExtensionPolicy,
  requiredCapabilities: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))).check(Schema.isMaxLength(50))
  ),
  configuration: Schema.optionalKey(
    Schema.Record(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)), SafeJson).check(
      Schema.isMaxProperties(40)
    )
  )
})

export type NativeExtensionRef = (typeof NativeExtensionRef)['Type']

/**
 * Implementation-side descriptor. Exported from implementation-specific modules
 * only; generic Agents, Steps, Loops, and Kits never import these values.
 */
export const NativeExtensionDescriptor = Schema.Struct({
  extensionId: NativeExtensionIdentity,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(10)),
  target: NativeExtensionTarget,
  requiredCapabilities: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))).check(
    Schema.isMaxLength(50)
  ),
  configurationSchema: Schema.optionalKey(
    Schema.Record(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)), SafeJson).check(
      Schema.isMaxProperties(80)
    )
  ),
  resultSchema: Schema.optionalKey(
    Schema.Record(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)), SafeJson).check(
      Schema.isMaxProperties(80)
    )
  ),
  observability: Schema.Struct({
    // Only metadata-grade, redacted observations may leave the module.
    transcriptPolicy: Schema.Literal('metadata_only'),
    maxMetadataChars: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65536))
    )
  })
})

export type NativeExtensionDescriptor = (typeof NativeExtensionDescriptor)['Type']

export function nativeExtensionIdentity(ref: Pick<NativeExtensionRef, 'extensionId' | 'version'>): string {
  return `${ref.extensionId}@${ref.version}`
}
