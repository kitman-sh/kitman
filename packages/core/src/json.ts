import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import type { JsonValue } from './runtime-type'

/** JSON text decoded into an immutable JSON value. */
const JsonFromString = Schema.fromJsonString(Schema.Json)

export const decodeJsonString = Schema.decodeUnknownEffect(JsonFromString)

export const decodeJsonStringOption = Schema.decodeUnknownOption(JsonFromString)

export const encodeJsonStringSync = Schema.encodeSync(JsonFromString)

/** Two-space indented JSON text, for files people read. */
export const encodePrettyJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Json, { space: 2 }))

/** Decodes JSON text, throwing on invalid input; for code that runs outside an Effect. */
export const decodeJsonStringSync = Schema.decodeUnknownSync(JsonFromString)

/** JSON text for a value of any shape (diagnostics and assertions); `JSON.stringify` semantics. */
export const encodeUnknownJsonStringSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** Without what Postgres refuses in text and `jsonb`: NUL, and lone surrogates. */
export const storableText = (text: string) => text.replaceAll('\u0000', '').replaceAll(/\p{Cs}/gu, '')

/** `value` with every string in it, keys included, made storable. */
export const storable = (value: JsonValue): JsonValue =>
  RuntimeType.isString(value)
    ? storableText(value)
    : Array.isArray(value)
      ? value.map(storable)
      : RuntimeType.isJsonObject(value)
        ? Object.fromEntries(Object.entries(value).map(([key, field]) => [storableText(key), storable(field)]))
        : value
