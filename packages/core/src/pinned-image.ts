import * as Schema from 'effect/Schema'

/** A container image pinned by digest, `name@sha256:` and 64 hex digits. */
export const PinnedImage = Schema.String.check(
  Schema.isMaxLength(500),
  Schema.isPattern(new RegExp('^[^\\s@]+@sha256:[a-f0-9]{64}$', 'u'))
)
