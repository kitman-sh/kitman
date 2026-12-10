import type { JsonValue } from '@kitman/core/runtime-type'

export type OperationContract = { readonly inputSchemaId: string; readonly outputSchemaId: string }

export type CodeModeRoute = { readonly operation: string; readonly readOnly: boolean }

/**
 * The generated contracts module, one sorted schema or operation per line, so a diff of it names each changed schema
 * and operation. Each schema is parsed from a JSON string, which loads faster than an object literal.
 */
export function operationContractsFile(
  schemas: { readonly [schemaId: string]: { readonly [field: string]: JsonValue } },
  contracts: { readonly [operation: string]: OperationContract }
) {
  return [
    '// Generated from the real Elysia route graph via OpenAPI. Do not edit by hand.',
    "import type { JsonValue } from '@kitman/core/runtime-type'",
    '',
    'export const generatedOpenApiSchemas: { readonly [schemaId: string]: { readonly [field: string]: JsonValue } } = {',
    ...entries(schemas, schema => `JSON.parse(${JSON.stringify(JSON.stringify(schema))})`),
    '}',
    '',
    'export const generatedOpenApiOperationContracts: {',
    '  readonly [operation: string]: { readonly inputSchemaId: string; readonly outputSchemaId: string }',
    '} = {',
    ...entries(contracts, contract =>
      JSON.stringify({ inputSchemaId: contract.inputSchemaId, outputSchemaId: contract.outputSchemaId })
    ),
    '}',
    ''
  ].join('\n')
}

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
  return Object.entries(record)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `  ${JSON.stringify(key)}: ${render(value)},`)
}
