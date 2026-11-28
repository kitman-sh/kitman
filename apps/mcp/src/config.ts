import { decodeJsonStringOption } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Config from 'effect/Config'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'

export type StoredJwk = { readonly [member: string]: string | boolean | readonly string[] }

export type McpAgentCredential = {
  readonly agentId: string
  readonly hostId?: string
  readonly privateKeyJwk: StoredJwk
  readonly publicKeyJwk: StoredJwk
  readonly workspaceId?: string
  readonly teamId?: string
}

type LoadMcpConfigInput = {
  readonly apiUrl?: string
  readonly credentialName?: string
  readonly workspaceId?: string
  readonly teamId?: string
  readonly cwd?: string
  readonly authPath?: string
}

export type LoadedMcpConfig = {
  readonly apiUrl: string
  readonly credentialName: string
  readonly workspaceId?: string
  readonly teamId?: string
  readonly cwd?: string
  readonly credential: McpAgentCredential
}

export class McpConfigError extends Data.TaggedError('McpConfigError')<{
  readonly code: 'missing_config' | 'missing_credentials' | 'malformed_credentials'
  readonly message: string
}> {}

const optionalString = (name: string) => Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined))

const McpEnv = Config.all({
  apiUrl: optionalString('KITMAN_API_URL'),
  credentialName: optionalString('KITMAN_MCP_CREDENTIAL_NAME'),
  authPath: optionalString('KITMAN_AUTH_PATH'),
  configHome: optionalString('XDG_CONFIG_HOME'),
  home: optionalString('HOME'),
  workspaceId: optionalString('KITMAN_WORKSPACE_ID'),
  teamId: optionalString('KITMAN_TEAM_ID')
})

export const loadMcpConfig = Effect.fn('loadMcpConfig')(function* (input: LoadMcpConfigInput = {}) {
  const env = yield* McpEnv.pipe(
    Effect.mapError(error => new McpConfigError({ code: 'missing_config', message: error.message }))
  )

  const path = yield* Path.Path
  const apiUrl = normalizeApiUrl(input.apiUrl ?? env.apiUrl)
  const credentialName = input.credentialName ?? env.credentialName

  if (!apiUrl)
    return yield* new McpConfigError({ code: 'missing_config', message: 'Missing KITMAN_API_URL for MCP startup.' })

  if (!credentialName)
    return yield* new McpConfigError({
      code: 'missing_config',
      message: 'Missing MCP credential name. Run kitman mcp setup --name <toolName>.'
    })

  const authPath =
    input.authPath ??
    env.authPath ??
    path.join(env.configHome ?? path.join(env.home ?? '', '.config'), 'kitman', 'auth.json')

  const auth = yield* readAuthFile(authPath, credentialName)
  const credential = yield* credentialForApi(auth, apiUrl, credentialName)

  if (!credential) {
    return yield* new McpConfigError({
      code: 'missing_credentials',
      message: `MCP AgentCredential not found. Run kitman mcp setup --name ${credentialName}.`
    })
  }

  const workspaceId = input.workspaceId ?? env.workspaceId
  const teamId = input.teamId ?? env.teamId

  return {
    apiUrl,
    credentialName,
    ...(workspaceId === undefined ? undefined : { workspaceId }),
    ...(teamId === undefined ? undefined : { teamId }),
    ...(input.cwd === undefined ? undefined : { cwd: input.cwd }),
    credential
  } satisfies LoadedMcpConfig
})

const readAuthFile = Effect.fnUntraced(function* (path: string, credentialName: string) {
  const fs = yield* FileSystem.FileSystem

  if (!(yield* fs.exists(path))) return { sessions: {} } satisfies JsonObject

  const parsed = Option.getOrUndefined(decodeJsonStringOption(yield* fs.readFileString(path)))

  if (!RuntimeType.isJsonObject(parsed) || !RuntimeType.isJsonObject(parsed.sessions)) {
    return yield* new McpConfigError({
      code: 'malformed_credentials',
      message: `MCP AgentCredential store is malformed. Run kitman mcp setup --name ${credentialName}.`
    })
  }

  return parsed
})

function credentialForApi(auth: JsonObject, apiUrl: string, credentialName: string) {
  const agentCredentials = jsonObject(auth.agentCredentials)
  const apiCredentials = jsonObject(agentCredentials?.[apiUrl])
  const credential = jsonObject(apiCredentials?.[credentialName])

  if (!credential) return Effect.undefined

  const parsed = parseCredential(credential)

  if (!parsed) {
    return Effect.fail(
      new McpConfigError({
        code: 'malformed_credentials',
        message: `MCP AgentCredential entry is malformed. Run kitman mcp setup --name ${credentialName}.`
      })
    )
  }

  return Effect.succeed(parsed)
}

function parseCredential(value: JsonObject): McpAgentCredential | undefined {
  const agentId = stringValue(value.agentId)
  const hostId = optionalStringValue(value.hostId)
  const privateKeyJwk = parsePrivateJwk(value.privateKeyJwk)
  const publicKeyJwk = parsePublicJwk(value.publicKeyJwk)
  const workspaceId = optionalStringValue(value.workspaceId)
  const teamId = optionalStringValue(value.teamId)

  if (!agentId || !privateKeyJwk || !publicKeyJwk) return undefined

  return {
    agentId,
    ...(hostId === undefined ? undefined : { hostId }),
    privateKeyJwk,
    publicKeyJwk,
    ...(workspaceId === undefined ? undefined : { workspaceId }),
    ...(teamId === undefined ? undefined : { teamId })
  }
}

function parsePrivateJwk(value: JsonValue | undefined) {
  const jwk = parseJwk(value)

  if (!jwk || !stringValue(jwk.d)) return

  return jwk
}

function parsePublicJwk(value: JsonValue | undefined) {
  const jwk = parseJwk(value)

  if (!jwk || 'd' in jwk) return

  return jwk
}

function parseJwk(value: JsonValue | undefined): StoredJwk | undefined {
  const record = jsonObject(value)

  if (!record || !stringValue(record.kty)) return undefined

  const jwk: { [member: string]: string | boolean | readonly string[] } = {}

  for (const [key, item] of Object.entries(record)) {
    if (RuntimeType.isString(item) || RuntimeType.isBoolean(item) || isStringArray(item)) jwk[key] = item
  }

  return Object.keys(jwk).length > 0 ? jwk : undefined
}

function normalizeApiUrl(apiUrl: string | undefined) {
  return apiUrl?.replace(/\/+$/g, '')
}

function jsonObject(value: JsonValue | undefined) {
  return RuntimeType.isJsonObject(value) ? value : undefined
}

function stringValue(value: JsonValue | undefined) {
  return RuntimeType.isString(value) && value.length > 0 ? value : undefined
}

function optionalStringValue(value: JsonValue | undefined) {
  return value === undefined ? undefined : stringValue(value)
}

function isStringArray(value: JsonValue): value is readonly string[] {
  return Array.isArray(value) && value.every(item => RuntimeType.isString(item))
}
