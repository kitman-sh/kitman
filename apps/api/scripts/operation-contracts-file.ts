import type { JsonValue } from '@kitman/core/runtime-type'

export type OperationContract = { readonly inputSchemaId: string; readonly outputSchemaId: string }

export type CodeModeRoute = { readonly operation: string; readonly readOnly: boolean }

/**
 * The generated contracts module. Its schemas are JSON with one value per line, under the operation they belong to and not
 * under a hash, so two branches conflict only where they change the same or neighbouring values. They are parsed from a
 * string, which loads and typechecks faster than an object literal.
 */
export function operationContractsFile(
  schemas: { readonly [schemaId: string]: { readonly [field: string]: JsonValue } },
  contracts: { readonly [operation: string]: OperationContract }
) {
  const named = Object.fromEntries(
    sorted(contracts).flatMap(([operation, { inputSchemaId, outputSchemaId }]) => [
      [`${operation}.input`, schemas[inputSchemaId]],
      [`${operation}.output`, schemas[outputSchemaId]]
    ])
  )

  return [
    '// Generated from the real Elysia route graph via OpenAPI. Do not edit by hand.',
    "import type { JsonValue } from '@kitman/core/runtime-type'",
    '',
    'export const generatedOpenApiSchemas: { readonly [schemaId: string]: { readonly [field: string]: JsonValue } } =',
    `  JSON.parse(\`${templateText(JSON.stringify(named, null, 1).replaceAll(/^ +/gmu, ''))}\`)`,
    '',
    'export const generatedOpenApiOperationContracts: {',
    '  readonly [operation: string]: { readonly inputSchemaId: string; readonly outputSchemaId: string }',
    '} = Object.fromEntries(',
    '  Object.keys(generatedOpenApiSchemas)',
    "    .filter(id => id.endsWith('.input'))",
    "    .map(id => id.slice(0, -'.input'.length))",
    '    .map(name => [name, { inputSchemaId: `${name}.input`, outputSchemaId: `${name}.output` }])',
    ')',
    ''
  ].join('\n')
}

/** `json` inside a template literal. A `String.raw` one needs less escaping, but a compiled program keeps it twice. */
const templateText = (json: string) => json.replaceAll(/[\\`]|\$(?=\{)/gu, character => `\\${character}`)

/** Each Code Mode operation by its route, `METHOD /v1/path` with `{}` for each path parameter. */
export function codeModeRoutesFile(routes: { readonly [route: string]: CodeModeRoute }) {
  return [
    '// Generated from the real Elysia route graph via OpenAPI. Do not edit by hand.',
    '',
    'export const generatedCodeModeRoutes: {',
    '  readonly [route: string]: { readonly operation: string; readonly readOnly: boolean }',
    '} = {',
    ...entries(routes, route => JSON.stringify({ operation: route.operation, readOnly: route.readOnly })),
    '}',
    ''
  ].join('\n')
}

function entries<ValueType>(record: { readonly [key: string]: ValueType }, render: (value: ValueType) => string) {
  return sorted(record).map(([key, value]) => `  ${JSON.stringify(key)}: ${render(value)},`)
}

function sorted<ValueType>(record: { readonly [key: string]: ValueType }) {
  return Object.entries(record).toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
}
