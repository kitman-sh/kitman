import { Compile } from 'typebox/schema'
import { kitmanSuppliedInputFields, launchInputSchema } from './run-launch'
import type { JsonObject } from './runtime-type'
import * as RuntimeType from './runtime-type'

/** Why a Loop's Input schema refuses one field of an Input Default. */
export type InputDefaultProblem = { readonly field: string; readonly problem: string }

/** Each field of `values` Kitman sets itself, the Loop's Input does not declare, or whose declared schema refuses its value. */
export const inputDefaultProblems = (schema: JsonObject, values: JsonObject): readonly InputDefaultProblem[] => {
  const { properties } = launchInputSchema(schema)
  const definitions = RuntimeType.isJsonObject(schema.$defs) ? { $defs: schema.$defs } : undefined

  return Object.entries(values).flatMap(([field, value]) => {
    if (kitmanSuppliedInputFields.includes(field))
      return [{ field, problem: `Kitman sets ${field} for each Run, so a default for it is never used` }]

    const property = properties[field]

    if (!RuntimeType.isJsonObject(property)) return [{ field, problem: `the Loop's Input declares no field ${field}` }]

    const [valid, errors] = Compile({ ...property, ...definitions }).Errors(value)

    return valid
      ? []
      : [
          {
            field,
            problem: errors
              .slice(0, 3)
              .map(error => `${error.instancePath === '' ? '' : `${error.instancePath}: `}${error.message}`)
              .join('; ')
          }
        ]
  })
}
