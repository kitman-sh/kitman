import { formerWhenClauseName, whenClauseName } from '@kitman/core/kit-declarations'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'

export type WhenClause = {
  readonly name: string
  readonly event: string
  readonly filter: JsonValue | undefined
  readonly input: JsonObject
  readonly values: JsonObject
  readonly optIn: boolean
  readonly formerly: string | undefined
}

/** The When Clauses a Loop's manifest declares, each with its name and the name it once went by. */
export const whenClauses = (manifest: JsonValue): readonly WhenClause[] => {
  const when = RuntimeType.isJsonObject(manifest) ? manifest.when : undefined

  const declared = Array.isArray(when)
    ? when.flatMap(clause =>
        RuntimeType.isJsonObject(clause) && RuntimeType.isString(clause.event) && RuntimeType.isJsonObject(clause.input)
          ? [
              {
                event: clause.event,
                ...(RuntimeType.isString(clause.name) ? { name: clause.name } : undefined),
                filter: clause.filter,
                input: clause.input,
                values: RuntimeType.isJsonObject(clause.values) ? clause.values : {},
                optIn: clause.optIn === true
              }
            ]
          : []
      )
    : []

  return declared.map(clause => ({
    ...clause,
    name: whenClauseName(clause),
    formerly: formerWhenClauseName(clause, declared)
  }))
}
