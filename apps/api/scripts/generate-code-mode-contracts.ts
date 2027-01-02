import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toOpenAPISchema } from '@elysia/openapi'
import { AgentReportDimensions, SignalGroupDimensions, SignalNames } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { hoistDefinitions, withNullableEnums } from '@kitman/core/schema'
import { parseSync, Visitor, type Argument } from 'oxc-parser'
import { publicOperationDescriptors } from '../../../packages/sdk/src/operations'
import { kitmanApiContract } from '../src/contract'
import {
  codeModeRoutesFile,
  operationContractsFile,
  type CodeModeRoute,
  type OperationContract
} from './operation-contracts-file'

const effectClientPath = new URL('../../../packages/sdk/src/effect.ts', import.meta.url).pathname

const outputPath = new URL('../../../packages/sdk/src/openapi-operation-contracts.generated.ts', import.meta.url)
  .pathname

const routesPath = new URL('../src/auth/code-mode-routes.generated.ts', import.meta.url).pathname

const sourceText = await Bun.file(effectClientPath).text()

const { program: source } = parseSync(effectClientPath, sourceText, { lang: 'ts', sourceType: 'module' })

const openApi = toOpenAPISchema(kitmanApiContract)

const requests = sdkRequests(source)

const parameterTypes = sdkParameterTypes(source)

const wireArrayItemSchemas: ReadonlyMap<string, OpenApiObject> = new Map([
  ['readonly AgentReportDimension[]', { type: 'string', enum: [...AgentReportDimensions] }],
  ['readonly SignalName[]', { type: 'string', enum: [...SignalNames] }],
  ['readonly SignalGroupDimension[]', { type: 'string', enum: [...SignalGroupDimensions] }]
])

const booleanFields = sdkBooleanFields(source)

const arrayFields = sdkArrayFields(source)

const operations = openApiOperations(openApi.paths)

type OpenApiObject = { [key: string]: JsonValue }

const schemas: { [schemaId: string]: OpenApiObject } = {}

const contracts: { [operationName: string]: OperationContract } = {}

const routes: { [route: string]: CodeModeRoute } = {}

const recordRoute = (
  descriptor: (typeof publicOperationDescriptors)[number],
  operation: { readonly method: string; readonly path: string }
) => {
  const route = `${operation.method} ${structuralPath(operation.path)}`
  const named = { operation: descriptor.namespacePath.join('.'), readOnly: descriptor.readOnly }
  const known = routes[route]

  if (known !== undefined && known.operation !== named.operation)
    throw new Error(`${route} is both ${known.operation} and ${named.operation}.`)

  routes[route] = named
}

for (const descriptor of publicOperationDescriptors) {
  const request = requests.get(descriptor.name)

  if (request === undefined) continue

  const candidates = operations.filter(
    operation =>
      operation.method === request.method && structuralPath(operation.path) === structuralPath(`/v1${request.path}`)
  )

  if (candidates.length !== 1) throw new Error(`${descriptor.name} matched ${candidates.length} OpenAPI operations.`)
  const operation = candidates[0]

  if (operation === undefined) throw new Error(`${descriptor.name} matched no OpenAPI operation.`)
  recordRoute(descriptor, operation)
  const contract = operationContract(descriptor.sdk, request, operation)
  contracts[descriptor.name] = {
    inputSchemaId: registerSchema(contract.inputSchema),
    outputSchemaId: registerSchema(contract.outputSchema)
  }
}

const answerBase = contracts.createTaskThreadEntry

if (answerBase === undefined) throw new Error('Missing generated Task thread entry contract.')

const answerSchema = schemas[answerBase.inputSchemaId]

if (answerSchema === undefined) throw new Error('Missing generated Task thread entry input schema.')

const answerInputSchema = cloneSchema(answerSchema)

const answerInput = schemaProperty(answerInputSchema, 'input')

const answerProperties = isRecord(answerInput.properties) ? answerInput.properties : {}

answerInput.properties = {
  questionEntryId: schemaValue(answerProperties.replyToEntryId),
  content: schemaValue(answerProperties.content),
  ...(answerProperties.metadata === undefined ? undefined : { metadata: schemaValue(answerProperties.metadata) })
}

answerInput.required = ['questionEntryId', 'content']

contracts.answerTaskQuestion = {
  inputSchemaId: registerSchema(answerInputSchema),
  outputSchemaId: answerBase.outputSchemaId
}

for (const [name, action] of [
  ['approveMemory', 'approve'],
  ['rejectMemory', 'reject'],
  ['deprecateMemory', 'deprecate']
] as const) {
  const descriptor = publicOperationDescriptors.find(item => item.name === name)
  const operation = operations.find(item => item.method === 'POST' && item.path === `/v1/memories/{memoryId}/${action}`)

  if (descriptor === undefined || operation === undefined)
    throw new Error(`Missing Memory transition contract for ${name}.`)

  recordRoute(descriptor, operation)

  const contract = operationContract(
    descriptor.sdk,
    { method: 'POST', path: operation.path, pathParameters: ['memoryId'] },
    operation
  )

  contracts[name] = {
    inputSchemaId: registerSchema(contract.inputSchema),
    outputSchemaId: registerSchema(contract.outputSchema)
  }
}

const decisionOperation = operations.find(
  operation => operation.method === 'GET' && operation.path === '/v1/teams/{teamId}/decisions'
)

if (decisionOperation === undefined) throw new Error('Missing team Decision list OpenAPI operation.')

const decisionParameters = Array.isArray(decisionOperation.value.parameters)
  ? decisionOperation.value.parameters.filter(isRecord)
  : []

const decisionQuery = decisionParameters.filter(parameter => parameter.in === 'query')

const decisionContract = {
  inputSchema: objectSchema(
    {
      scopeType: { type: 'string', enum: ['workspace', 'team', 'mission', 'vision'] },
      scopeId: schemaValue(decisionParameters.find(parameter => parameter.in === 'path')?.schema),
      options: objectSchema(
        Object.fromEntries(decisionQuery.map(parameter => [String(parameter.name), schemaValue(parameter.schema)])),
        decisionQuery.filter(parameter => parameter.required === true).map(parameter => String(parameter.name))
      )
    },
    ['scopeType', 'scopeId']
  ),
  outputSchema: responseSchema(decisionOperation.value.responses)
}

contracts.listDecisions = {
  inputSchemaId: registerSchema(decisionContract.inputSchema),
  outputSchemaId: registerSchema(decisionContract.outputSchema)
}

const uncovered = publicOperationDescriptors
  .map(descriptor => descriptor.name)
  .filter(name => contracts[name] === undefined)

if (uncovered.length > 0) throw new Error(`SDK operations without OpenAPI contracts: ${uncovered.join(', ')}`)

const content = operationContractsFile(schemas, contracts)

const routesContent = codeModeRoutesFile(routes)

if (process.argv.includes('--check')) {
  for (const [path, expected] of [
    [outputPath, content],
    [routesPath, routesContent]
  ] as const) {
    if (
      (await Bun.file(path)
        .text()
        .catch(() => '')) !== expected
    )
      throw new Error('Generated Code Mode OpenAPI contracts are stale.')
  }
} else {
  await Bun.write(outputPath, content)
  await Bun.write(routesPath, routesContent)
}

type SdkRequest = { readonly method: string; readonly path: string; readonly pathParameters: readonly string[] }

type OpenApiOperation = { readonly method: string; readonly path: string; readonly value: OpenApiObject }

function sdkRequests(file: typeof source) {
  const found = new Map<string, SdkRequest>()
  new Visitor({
    CallExpression: node => {
      if (
        node.callee.type !== 'MemberExpression' ||
        node.callee.property.type !== 'Identifier' ||
        node.callee.property.name !== 'request'
      )
        return
      const [nameNode, pathNode, optionsNode] = node.arguments
      const name = stringLiteral(nameNode)

      if (name === undefined || pathNode === undefined || !isStringNode(pathNode)) return

      const rawPath = sourceText
        .slice(pathNode.start, pathNode.end)
        .replace(/^`|`$/gu, '')
        .replace(/^['"]|['"]$/gu, '')

      const pathParameters = [...rawPath.matchAll(/\$\{segment\(([^)]+)\)\}/gu)].flatMap(match =>
        match[1] === undefined ? [] : [match[1]]
      )

      const path = rawPath.replace(/\$\{segment\(([^)]+)\)\}/gu, '{$1}').replace(/\$\{[^}]+\}/gu, '')
      let method = 'GET'

      if (optionsNode?.type === 'ObjectExpression') {
        for (const property of optionsNode.properties) {
          if (property.type === 'Property' && property.key.type === 'Identifier' && property.key.name === 'method')
            method = stringLiteral(property.value) ?? method
        }
      }

      found.set(name, { method, path, pathParameters })
    }
  }).visit(file)

  return found
}

function sdkParameterTypes(file: typeof source) {
  const found = new Map<string, Map<string, string>>()
  new Visitor({
    MethodDefinition: node => {
      if (node.key.type !== 'Identifier') return
      const types = new Map<string, string>()

      for (const parameter of node.value.params) {
        const target = parameter.type === 'AssignmentPattern' ? parameter.left : parameter

        if (target.type !== 'Identifier' || !target.typeAnnotation) continue
        const { start, end } = target.typeAnnotation.typeAnnotation
        types.set(target.name, sourceText.slice(start, end))
      }

      found.set(node.key.name, types)
    }
  }).visit(file)

  return found
}

/** Per type alias of the SDK, its boolean fields. */
function sdkBooleanFields(file: typeof source) {
  const found = new Map<string, ReadonlySet<string>>()
  new Visitor({
    TSTypeAliasDeclaration: node => {
      if (node.typeAnnotation.type !== 'TSTypeLiteral') return

      found.set(
        node.id.name,
        new Set(
          node.typeAnnotation.members.flatMap(member =>
            member.type === 'TSPropertySignature' &&
            member.key.type === 'Identifier' &&
            member.typeAnnotation?.typeAnnotation.type === 'TSBooleanKeyword'
              ? [member.key.name]
              : []
          )
        )
      )
    }
  }).visit(file)

  return found
}

/** The boolean fields of an SDK type alias, or of each alias an intersection such as `A & B` names. */
function booleanFieldsOf(type: string): ReadonlySet<string> | undefined {
  const parts = type.split('&').map(part => booleanFields.get(part.trim()))

  return parts.includes(undefined) ? undefined : new Set(parts.flatMap(part => [...(part ?? [])]))
}

/** Per type alias of the SDK, its comma-separated array query fields and their AST type text. */
function sdkArrayFields(file: typeof source) {
  const found = new Map<string, ReadonlyMap<string, string>>()
  new Visitor({
    TSTypeAliasDeclaration: node => {
      if (node.typeAnnotation.type !== 'TSTypeLiteral') return
      const fields = new Map<string, string>()

      for (const member of node.typeAnnotation.members) {
        if (member.type !== 'TSPropertySignature' || member.key.type !== 'Identifier' || !member.typeAnnotation)
          continue
        const { start, end } = member.typeAnnotation.typeAnnotation
        const typeText = sourceText.slice(start, end)

        if (wireArrayItemSchemas.has(typeText)) fields.set(member.key.name, typeText)
      }

      if (fields.size > 0) found.set(node.id.name, fields)
    }
  }).visit(file)

  return found
}

function stringLiteral(node: Argument | undefined) {
  return node?.type === 'Literal' && RuntimeType.isString(node.value) ? node.value : undefined
}

function isStringNode(node: Argument) {
  return (node.type === 'Literal' && RuntimeType.isString(node.value)) || node.type === 'TemplateLiteral'
}

function openApiOperations(paths: OpenApiObject) {
  const operations: OpenApiOperation[] = []

  for (const [path, pathItem] of Object.entries(paths)) {
    if (!isRecord(pathItem)) continue

    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const value = pathItem[method]

      if (isRecord(value)) operations.push({ method: method.toUpperCase(), path, value })
    }
  }

  return operations
}

function structuralPath(value: string) {
  return value.replace(/\/$/u, '').replace(/\{[^}]+\}/gu, '{}') || '/'
}

function operationContract(
  sdk: {
    readonly method: string
    readonly parameters: readonly { readonly name: string; readonly required: boolean }[]
  },
  request: SdkRequest,
  operation: OpenApiOperation
) {
  const { parameters } = sdk
  const openApiParameters = Array.isArray(operation.value.parameters) ? operation.value.parameters.filter(isRecord) : []
  const pathSchemas = openApiParameters.filter(parameter => parameter.in === 'path')
  const queryParameters = openApiParameters.filter(parameter => parameter.in === 'query')
  const headerParameters = openApiParameters.filter(parameter => parameter.in === 'header')
  const requestBody = isRecord(operation.value.requestBody) ? operation.value.requestBody : undefined
  const bodySchema = mediaSchema(requestBody)

  const querySchema = objectSchema(
    Object.fromEntries(queryParameters.map(parameter => [String(parameter.name), schemaValue(parameter.schema)])),
    queryParameters.filter(parameter => parameter.required === true).map(parameter => String(parameter.name))
  )

  const properties: OpenApiObject = {}
  let remainingBody = withPathFields(bodySchema, request, parameters, pathSchemas)
  let remainingQuery = queryParameters.length > 0 ? querySchema : undefined

  for (const parameter of parameters) {
    const pathIndex = request.pathParameters.indexOf(parameter.name)

    if (pathIndex >= 0) properties[parameter.name] = schemaValue(pathSchemas[pathIndex]?.schema)
    else {
      const header = headerParameters.find(
        candidate =>
          RuntimeType.isString(candidate.name) &&
          candidate.name.toLowerCase().replaceAll('-', '') === parameter.name.toLowerCase()
      )

      if (header !== undefined) {
        properties[parameter.name] = schemaValue(header.schema)
        continue
      }

      const bodyField = soleField(remainingBody, parameter.name)
      const queryField = soleField(remainingQuery, parameter.name)

      if (bodyField !== undefined) {
        properties[parameter.name] = bodyField
        remainingBody = undefined
      } else if (queryField !== undefined) {
        properties[parameter.name] = decodedQueryField(queryField, sdk.method, parameter.name)
        remainingQuery = undefined
      } else if (parameter.name === 'input' && remainingBody !== undefined) {
        properties[parameter.name] = remainingBody
        remainingBody = undefined
      } else if (remainingQuery !== undefined) {
        properties[parameter.name] = decodedQuery(remainingQuery, sdk.method, parameter.name)
        remainingQuery = undefined
      } else if (remainingBody !== undefined) {
        properties[parameter.name] = remainingBody
        remainingBody = undefined
      } else properties[parameter.name] = {}
    }
  }

  return {
    inputSchema: objectSchema(
      properties,
      parameters.flatMap(parameter => (parameter.required ? [parameter.name] : []))
    ),
    outputSchema: responseSchema(operation.value.responses)
  }
}

/** `body` with the path parameters the SDK reads from inside its body parameter. */
function withPathFields(
  body: OpenApiObject | undefined,
  request: SdkRequest,
  parameters: readonly { readonly name: string }[],
  pathSchemas: readonly OpenApiObject[]
) {
  const fields = request.pathParameters.flatMap((name, index) =>
    parameters.some(parameter => parameter.name === name)
      ? []
      : [{ name, schema: schemaValue(pathSchemas[index]?.schema) }]
  )

  const bodyFields = body?.properties

  if (fields.length === 0 || body === undefined || !isRecord(bodyFields)) return body
  const required = Array.isArray(body.required) ? body.required : []

  return {
    ...body,
    properties: Object.fromEntries([...fields.map(field => [field.name, field.schema]), ...Object.entries(bodyFields)]),
    required: [...fields.map(field => field.name), ...required]
  }
}

/** The field a body or query holds, when it holds only `name`: the SDK takes that field, not an object around it. */
function soleField(schema: OpenApiObject | undefined, name: string) {
  if (schema === undefined || !isRecord(schema.properties)) return undefined
  const fields = Object.keys(schema.properties)

  if (fields.length !== 1 || fields[0] !== name) return undefined
  const field = schemaValue(schema.properties[name])

  return schema.$defs === undefined ? field : { ...field, $defs: schema.$defs }
}

/** A query field is text on the wire, so what the SDK method takes for it comes from the method's own signature. */
function decodedQueryField(field: OpenApiObject, method: string, name: string) {
  const type = parameterTypes.get(method)?.get(name)

  if (type === 'string') return field

  if (type === 'number') return { type: 'number' }

  if (type === 'readonly string[]') return { type: 'array', items: { type: 'string' } }

  throw new Error(`${method} parameter ${name} has a type the generator cannot map from a query field: ${type}`)
}

/** `query` as the SDK method takes it: a flag, text on the wire, is the boolean the method's options declare; a comma-separated list is its array. */
function decodedQuery(query: OpenApiObject, method: string, name: string) {
  const type = parameterTypes.get(method)?.get(name)
  const booleans = type === undefined ? undefined : booleanFieldsOf(type)
  const arrays = type === undefined ? undefined : arrayFields.get(type)
  const fields = isRecord(query.properties) ? query.properties : {}

  return {
    ...query,
    properties: Object.fromEntries(
      Object.entries(fields).map(([field, schema]) => {
        if (isWireFlag(schema)) {
          if (booleans?.has(field) !== true)
            throw new Error(`${method} parameter ${name} does not declare its flag ${field} as a boolean: ${type}`)

          return [field, { type: 'boolean' }]
        }

        const arrayType = arrays?.get(field)

        if (arrayType !== undefined && isRecord(schema) && schema.type === 'string') {
          const items = wireArrayItemSchemas.get(arrayType)

          if (items !== undefined) return [field, { type: 'array', items }]
        }

        return [field, schema]
      })
    )
  }
}

function isWireFlag<ValueType>(schema: ValueType) {
  const values = isRecord(schema) && Array.isArray(schema.enum) ? schema.enum : []

  return values.length === 2 && values.includes('true') && values.includes('false')
}

function mediaSchema(value: OpenApiObject | undefined) {
  const content = value !== undefined && isRecord(value.content) ? value.content : undefined
  const json = content !== undefined && isRecord(content['application/json']) ? content['application/json'] : undefined

  return json === undefined ? undefined : schemaValue(json.schema)
}

function responseSchema<ValueType>(value: ValueType) {
  if (!isRecord(value)) return {}
  const success = value['200'] ?? value['201'] ?? value['204']

  if (!isRecord(success)) return {}

  return mediaSchema(success) ?? {}
}

function objectSchema(properties: OpenApiObject, required: readonly string[]) {
  return {
    type: 'object',
    additionalProperties: false,
    ...(required.length > 0 ? { required } : undefined),
    properties
  }
}

function schemaValue<ValueType>(value: ValueType): OpenApiObject {
  // SAFETY: a JSON round-trip of an OpenAPI document produced by the API's own generator.
  return isRecord(value) ? (JSON.parse(JSON.stringify(value)) as OpenApiObject) : {}
}

function cloneSchema(value: OpenApiObject) {
  // SAFETY: a JSON round-trip of an OpenAPI document produced by the API's own generator.
  return JSON.parse(JSON.stringify(value)) as OpenApiObject
}

function schemaProperty(schema: OpenApiObject, name: string) {
  if (!isRecord(schema.properties) || !isRecord(schema.properties[name]))
    throw new Error(`Missing generated schema property: ${name}`)

  return schema.properties[name]
}

function registerSchema(composed: OpenApiObject) {
  const schema = withRootDefinitions(withNullableEnums(composed))
  const json = JSON.stringify(schema)
  const id = digestSha256(json, 'hex').slice(0, 16)
  schemas[id] ??= schema

  return id
}

/** `schema` with the `$defs` of the route schemas it embeds moved to its root, where their refs resolve. */
function withRootDefinitions(schema: OpenApiObject): OpenApiObject {
  if ('$defs' in schema) return schema
  const { value, definitions } = hoistDefinitions(schema, '#/$defs/')

  return Object.keys(definitions).length === 0 || !RuntimeType.isJsonObject(value)
    ? schema
    : { ...value, $defs: definitions }
}

function isRecord<ValueType>(value: ValueType): value is ValueType & OpenApiObject {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}
