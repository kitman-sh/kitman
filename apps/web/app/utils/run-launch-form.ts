import { launchInputSchema } from '@kitman/core/browser'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'

export type LaunchFormField = {
  readonly name: string
  readonly type: 'text' | 'number' | 'boolean' | 'json'
  readonly required: boolean
  readonly description?: string
  /** What the input holds, as typed; JSON for lists and objects. */
  value: string
}

const fieldType = (schema: JsonValue | undefined): LaunchFormField['type'] => {
  const type = RuntimeType.isJsonObject(schema) ? schema.type : undefined

  switch (type) {
    case 'string':
      return 'text'
    case 'number':
    case 'integer':
      return 'number'
    case 'boolean':
      return 'boolean'
    default:
      return 'json'
  }
}

const shown = (value: JsonValue | undefined) => {
  if (value === undefined || value === null) return ''

  return RuntimeType.isString(value) ? value : JSON.stringify(value)
}

/** A form field per Loop Input property, holding what the launch inferred. */
export const launchFormFields = (inputSchema: JsonObject, input: JsonObject): LaunchFormField[] => {
  const { properties, required } = launchInputSchema(inputSchema)

  return Object.entries(properties).map(([name, property]) => {
    const type = fieldType(property)
    const description = RuntimeType.isJsonObject(property) ? property.description : undefined

    return {
      name,
      type,
      required: required.includes(name),
      ...(RuntimeType.isString(description) ? { description } : undefined),
      value: shown(input[name])
    }
  })
}

const parsed = (field: LaunchFormField): { readonly ok: true; readonly value: JsonValue } | { readonly ok: false } => {
  switch (field.type) {
    case 'text':
      return { ok: true, value: field.value }
    case 'number': {
      const value = Number(field.value)

      return Number.isFinite(value) ? { ok: true, value } : { ok: false }
    }

    case 'boolean':
      return field.value === 'true' || field.value === 'false'
        ? { ok: true, value: field.value === 'true' }
        : { ok: false }
    case 'json':
      try {
        return { ok: true, value: RuntimeType.toJsonValue(JSON.parse(field.value)) }
      } catch {
        return { ok: false }
      }
  }
}

/** The Loop Input the form holds; a field left empty is left to inference. */
export const launchFormInput = (
  fields: readonly LaunchFormField[]
): { readonly ok: true; readonly input: JsonObject } | { readonly ok: false; readonly field: string } => {
  const input: { [field: string]: JsonValue } = {}

  for (const field of fields) {
    if (field.value.trim() === '') continue
    const value = parsed(field)

    if (!value.ok) return { ok: false, field: field.name }
    input[field.name] = value.value
  }

  return { ok: true, input }
}
