import * as Schema from 'effect/Schema'
import { isDateTime } from './schema'

export const Id = Schema.String.check(Schema.isMinLength(1))

export const Slug = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isPattern(new RegExp('^[a-z0-9]+(?:-[a-z0-9]+)*$', 'u'))
)

export const Timestamp = Schema.String.check(isDateTime)

const ApiError = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
  })
})

export const ActorType = Schema.Union([
  Schema.Literal('human'),
  Schema.Literal('delegated_agent'),
  Schema.Literal('agent')
])

type ApiError = (typeof ApiError)['Type']

export type ActorType = (typeof ActorType)['Type']
