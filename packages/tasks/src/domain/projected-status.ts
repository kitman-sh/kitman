import * as Schema from 'effect/Schema'
import { isCalendarTime } from './calendar-time'

const Text = Schema.String.check(Schema.isMinLength(1))

const Timestamp = Schema.String.check(
  Schema.makeFilter(isCalendarTime, {
    expected: 'an RFC 3339 date-time',
    toJsonSchema: () => ({ format: 'date-time' })
  })
)

const Action = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('see-load') }),
  Schema.Struct({ kind: Schema.Literal('open-runner') }),
  Schema.Struct({ kind: Schema.Literal('resume') }),
  Schema.Struct({ kind: Schema.Literal('answer') }),
  Schema.Struct({ kind: Schema.Literal('retry') }),
  Schema.Struct({ kind: Schema.Literal('complete'), missionId: Text }),
  Schema.Struct({
    kind: Schema.Literal('release-now'),
    repoBindingId: Text,
    missions: Schema.Array(Schema.Struct({ id: Text, name: Schema.String }))
  })
])

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The shape `@kitman/core` gives every projected status, which the domain may not import; a test per entity holds the two equal. */
export const projectedStatusOf = <
  const Entity extends string,
  const Kinds extends readonly string[],
  const Facts extends Schema.Struct.Fields
>(
  entity: Entity,
  kinds: Kinds,
  facts: Facts
) =>
  Schema.Struct({
    entity: Schema.Literal(entity),
    kind: Schema.Literals(kinds),
    role: Schema.Literals(['live', 'attention', 'warning', 'error', 'success', 'stopped']),
    word: Text,
    reason: Schema.optionalKey(Text),
    /** When the entity entered `kind`; null when Kitman does not know. */
    since: Schema.NullOr(Timestamp),
    action: Schema.optionalKey(Action),
    facts: Schema.Struct(facts)
  })
