import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { createId } from '@kitman/core'
import { decodeJsonStringOption, encodePrettyJsonString } from '@kitman/core/json'
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { registerCodeModeTools, type CodeModeToolRegistrar, type RegisterCodeModeToolsOptions } from './code-mode'
import type {
  CodeModeCapabilityExecutor,
  CodeModeOperationDispatcher,
  CodeModePrepareOperationInput
} from './code-mode-host'
import type { LoadedMcpConfig } from './config'
import { KitmanClient } from '@kitman-sh/sdk'
import {
  publicOperationDescriptorByName,
  publicOperationDescriptors,
  type KitmanOperationDescriptor
} from '@kitman-sh/sdk/operations'
import { executeAgentCapability } from './agent-auth-client'
import { McpPlatformLive } from './platform'
import { createAgentAuthSignedFetch } from './sdk-auth-fetch'
import { createSdkOperationDispatcher } from './sdk-operation-dispatcher'
import { McpToolInputError } from './result'
import { registerStepTools, type StepToolsInput } from './step-tools'
import { converseFetch, registerConverseTools, type ConverseToolsInput } from './converse-tools'

type ToolArguments = JsonObject

export type ToolRegistrar = CodeModeToolRegistrar

export type RegisterKitmanToolsOptions = {
  readonly adaptJsonSchema?: RegisterCodeModeToolsOptions['adaptJsonSchema']
  readonly executeCapability?: CodeModeCapabilityExecutor
  readonly dispatchOperation?: CodeModeOperationDispatcher
  readonly waitRun?: RegisterCodeModeToolsOptions['waitRun']
  readonly prepareOperationInput?: CodeModePrepareOperationInput
  readonly onTeamAccess?: (teamId: string) => Effect.Effect<void>
  readonly workspaceId?: string
  readonly teamId?: string
  readonly cwd?: string
  readonly executionStore?: RegisterCodeModeToolsOptions['executionStore']
  readonly executionOwner?: RegisterCodeModeToolsOptions['executionOwner']
  readonly onExecutionPaused?: RegisterCodeModeToolsOptions['onExecutionPaused']
  readonly resolveExecutionDecision?: RegisterCodeModeToolsOptions['resolveExecutionDecision']
  readonly onExecutionSettled?: RegisterCodeModeToolsOptions['onExecutionSettled']
}

type CodeModeTeamContextOptions = {
  readonly dispatchOperation: CodeModeOperationDispatcher
  readonly executeCapability: CodeModeCapabilityExecutor | undefined
  readonly onTeamAccess: ((teamId: string) => Effect.Effect<void>) | undefined
  readonly workspaceId: string | undefined
  readonly teamId: string | undefined
  readonly cwd: string | undefined
}

type CodeModeTeamContextPrepareOptions = Pick<CodeModeTeamContextOptions, 'executeCapability' | 'teamId' | 'cwd'> & {
  readonly session: CodeModeSession
}

/** The session's Workspace: the configured one, else the first a Team context resolution named. */
type CodeModeSession = { workspaceId: string | undefined }

export type CreateKitmanMcpServerOptions = RegisterKitmanToolsOptions & {
  readonly config?: LoadedMcpConfig
  readonly fetch?: typeof fetch
}

/**
 * The MCP server of a converse session: Code Mode and `submit_output`, all on its converse credential, so Kitman lets
 * it read what the Run's starter may and write only what its Step grants.
 */
export function createConverseMcpServer(input: ConverseToolsInput, adaptJsonSchema = defaultSchemaAdapter) {
  const server = createKitmanMcpServer({
    adaptJsonSchema,
    ...(input.workspaceId === undefined ? undefined : { workspaceId: input.workspaceId }),
    dispatchOperation: createSdkOperationDispatcher(
      new KitmanClient({ baseUrl: input.apiUrl, fetch: converseFetch(input) })
    )
  })

  registerConverseTools(server, adaptJsonSchema, input)

  return server
}

/** The MCP server of an agent a Runner launched: its StepAttempt tools alone, all on its step credential. */
export function createStepMcpServer(input: StepToolsInput, adaptJsonSchema = defaultSchemaAdapter) {
  const server = new McpServer({ name: 'kitman', version: '0.1.0' })
  registerStepTools(server, adaptJsonSchema, input)

  return server
}

export function createKitmanMcpServer(options: CreateKitmanMcpServerOptions = {}) {
  const server = new McpServer({ name: 'kitman', version: '0.1.0' })

  const executeCapability =
    options.executeCapability ??
    (options.config ? createAgentAuthCapabilityExecutor(options.config, options.fetch) : undefined)

  const dispatchOperation =
    options.dispatchOperation ??
    (options.config
      ? createSdkOperationDispatcher(
          new KitmanClient({
            baseUrl: options.config.apiUrl,
            fetch: createAgentAuthSignedFetch({
              apiUrl: options.config.apiUrl,
              credential: options.config.credential,
              sessionId: createId(),
              ...(options.fetch ? { fetch: options.fetch } : undefined)
            })
          })
        )
      : undefined)

  const workspaceId = options.workspaceId ?? options.config?.workspaceId
  const teamId = options.teamId ?? options.config?.teamId
  const cwd = options.cwd ?? options.config?.cwd

  const codeModeDispatchOperation =
    dispatchOperation === undefined
      ? undefined
      : createCodeModeTeamContextDispatcher({
          dispatchOperation,
          executeCapability,
          onTeamAccess: options.onTeamAccess,
          workspaceId,
          teamId,
          cwd
        })

  const session: CodeModeSession = { workspaceId }

  const codeModePrepareOperationInput =
    options.prepareOperationInput ?? createCodeModeTeamContextPreparer({ executeCapability, session, teamId, cwd })

  registerKitmanCodeModeTools(server, {
    ...(options.adaptJsonSchema ? { adaptJsonSchema: options.adaptJsonSchema } : undefined),
    ...(executeCapability ? { executeCapability } : undefined),
    ...(codeModeDispatchOperation
      ? { dispatchOperation: codeModeDispatchOperation, operations: CodeModeOperationDescriptors }
      : undefined),
    ...(options.waitRun ? { waitRun: options.waitRun } : undefined),
    prepareOperationInput: codeModePrepareOperationInput,
    sessionWorkspaceId: () => session.workspaceId,
    ...(options.executionStore ? { executionStore: options.executionStore } : undefined),
    ...(options.executionOwner ? { executionOwner: options.executionOwner } : undefined),
    ...(options.onExecutionPaused ? { onExecutionPaused: options.onExecutionPaused } : undefined),
    ...(options.resolveExecutionDecision ? { resolveExecutionDecision: options.resolveExecutionDecision } : undefined),
    ...(options.onExecutionSettled ? { onExecutionSettled: options.onExecutionSettled } : undefined)
  })

  return server
}

export function registerKitmanCodeModeTools(server: ToolRegistrar, options: RegisterCodeModeToolsOptions = {}) {
  registerCodeModeTools(server, {
    adaptJsonSchema: options.adaptJsonSchema ?? defaultSchemaAdapter,
    ...(options.executeCapability ? { executeCapability: options.executeCapability } : undefined),
    ...(options.dispatchOperation ? { dispatchOperation: options.dispatchOperation } : undefined),
    ...(options.waitRun ? { waitRun: options.waitRun } : undefined),
    ...(options.prepareOperationInput ? { prepareOperationInput: options.prepareOperationInput } : undefined),
    ...(options.sessionWorkspaceId ? { sessionWorkspaceId: options.sessionWorkspaceId } : undefined),
    ...(options.operations ? { operations: options.operations } : undefined),
    ...(options.executionStore ? { executionStore: options.executionStore } : undefined),
    ...(options.executionOwner ? { executionOwner: options.executionOwner } : undefined),
    ...(options.onExecutionPaused ? { onExecutionPaused: options.onExecutionPaused } : undefined),
    ...(options.resolveExecutionDecision ? { resolveExecutionDecision: options.resolveExecutionDecision } : undefined),
    ...(options.onExecutionSettled ? { onExecutionSettled: options.onExecutionSettled } : undefined)
  })
}

const ResolveTeamContextOperation = {
  name: 'resolveTeamContext',
  summary: 'Resolve the current Kitman Team from explicit input and host-derived repository context.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: [],
    properties: {
      workspaceId: { description: 'Optional Workspace ID to scope resolution.' },
      teamId: { description: 'Optional explicit Team ID.' },
      repoIdentity: {
        description: 'Optional sanitized repository identity. Usually supplied by the MCP host from CWD.'
      }
    }
  },
  outputSchema: { type: 'object', additionalProperties: true },
  inputTypeScript: '{ workspaceId?: string; teamId?: string; repoIdentity?: unknown }',
  outputTypeScript:
    '{ workspaceId?: string; preferredTeamId?: string; resolutionSource?: string; candidates?: unknown[]; warnings?: string[] }',
  typeScriptDefinitions: {},
  readOnly: true,
  idempotent: true,
  destructive: false,
  approvalPolicy: { mode: 'none' },
  tags: ['teams', 'repo-bindings', 'context'],
  auth: 'Requires an authenticated Kitman Actor. The MCP host derives only non-secret repository identity from CWD.',
  examples: ['await kitman.context.resolveTeam({})'],
  namespacePath: ['context', 'resolveTeam'],
  sdk: {
    method: 'resolveTeamContext',
    parameters: [
      { name: 'workspaceId', required: false },
      { name: 'teamId', required: false },
      { name: 'repoIdentity', required: false }
    ]
  }
} satisfies KitmanOperationDescriptor

const UseTeamContextOperation = {
  name: 'useTeamContext',
  summary: 'Persist a selected Kitman Team as repo-local MCP context for future CWD-based sessions.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['teamId'],
    properties: {
      teamId: { description: 'Team ID selected by the user.' },
      workspaceId: { description: 'Optional Workspace ID for the selected Team.' }
    }
  },
  outputSchema: { type: 'object', additionalProperties: true },
  inputTypeScript: '{ teamId: string; workspaceId?: string }',
  outputTypeScript: '{ teamId: string; workspaceId?: string; configPath: string }',
  typeScriptDefinitions: {},
  readOnly: false,
  idempotent: true,
  destructive: false,
  approvalPolicy: { mode: 'none' },
  tags: ['teams', 'context'],
  auth: 'Writes only non-secret local Kitman context. The selected Team should come from an authorized resolver candidate.',
  examples: ["await kitman.context.useTeam({ teamId: 'team-1', workspaceId: 'workspace-1' })"],
  namespacePath: ['context', 'useTeam'],
  sdk: {
    method: 'useTeamContext',
    parameters: [
      { name: 'teamId', required: true },
      { name: 'workspaceId', required: false }
    ]
  }
} satisfies KitmanOperationDescriptor

/** What an agent can call through Code Mode's `execute`. */
export const CodeModeOperationDescriptors = Object.freeze([
  ...publicOperationDescriptors,
  ResolveTeamContextOperation,
  UseTeamContextOperation
] satisfies readonly KitmanOperationDescriptor[])

function createCodeModeTeamContextDispatcher(input: CodeModeTeamContextOptions): CodeModeOperationDispatcher {
  return (operationName, args) =>
    Effect.gen(function* () {
      if (operationName === ResolveTeamContextOperation.name) {
        if (input.executeCapability === undefined)
          return yield* new McpToolInputError({
            message: 'Team context resolution requires Kitman Agent Auth capability execution.'
          })

        return yield* input.executeCapability('kitman_resolve_team_context', args)
      }

      if (operationName === UseTeamContextOperation.name)
        return yield* persistSelectedTeamContext(input.cwd, args).pipe(withPlatform)

      const output = yield* input.dispatchOperation(operationName, args)

      if (input.onTeamAccess !== undefined)
        yield* Effect.forEach(teamIdsFrom(args, output), input.onTeamAccess, { discard: true })

      return output
    })
}

function createCodeModeTeamContextPreparer(input: CodeModeTeamContextPrepareOptions): CodeModePrepareOperationInput {
  return (operationName, args) =>
    (operationName === ResolveTeamContextOperation.name
      ? withTeamContextResolverDefaults(args, input.session.workspaceId, input.teamId, input.cwd)
      : withCodeModeTeamDefaults(operationName, args, input.session, input.teamId, input.cwd, input.executeCapability)
    ).pipe(withPlatform)
}

/** Repo-context helpers read the host checkout; the MCP host process always runs on the Bun platform. */
function withPlatform<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) {
  return Effect.provide(effect, McpPlatformLive)
}

const withCodeModeTeamDefaults = Effect.fnUntraced(function* (
  operationName: string,
  args: ToolArguments,
  session: CodeModeSession,
  teamId: string | undefined,
  cwd: string | undefined,
  executeCapability: CodeModeCapabilityExecutor | undefined
) {
  const needsTeamId = operationUses(operationName, 'teamId') && !hasText(args.teamId)
  const needsWorkspaceId = operationUses(operationName, 'workspaceId') && !hasText(args.workspaceId)

  if (!needsTeamId && !needsWorkspaceId) return args

  const resolvesContext =
    executeCapability !== undefined &&
    ((needsTeamId && teamId === undefined) || (needsWorkspaceId && session.workspaceId === undefined))

  const context = resolvesContext ? yield* teamContextForCwd(cwd, session.workspaceId, executeCapability) : undefined

  session.workspaceId ??= contextWorkspaceId(context)

  const { workspaceId } = session
  const withWorkspace = needsWorkspaceId && workspaceId !== undefined ? { ...args, workspaceId } : args

  if (!needsTeamId) return withWorkspace

  if (teamId !== undefined) return { ...withWorkspace, teamId }

  const resolvedTeamId = preferredTeamId(context)

  if (resolvedTeamId !== undefined) return { ...withWorkspace, teamId: resolvedTeamId }

  if (context !== undefined) return yield* ambiguousTeamContextError(context)

  return withWorkspace
})

const hasText = (value: JsonValue | undefined) => RuntimeType.isString(value) && value.length > 0

function operationUses(operationName: string, parameterName: 'teamId' | 'workspaceId') {
  const descriptor = publicOperationDescriptorByName.get(operationName)

  return descriptor?.sdk.parameters.some(parameter => parameter.name === parameterName) === true
}

function contextWorkspaceId(context: JsonValue | undefined) {
  if (!RuntimeType.isJsonObject(context)) return undefined
  const { workspaceId } = context

  return RuntimeType.isString(workspaceId) && workspaceId.length > 0 ? workspaceId : undefined
}

function ambiguousTeamContextError(context: JsonValue) {
  const candidates = teamContextCandidates(context)

  if (candidates.length > 1) {
    return new McpToolInputError({
      message: `Multiple accessible Teams match the current repository: ${candidates.join(', ')}. Ask the user which Team to use, then call kitman.context.useTeam({ teamId, workspaceId }) to save it for this repo.`
    })
  }

  return new McpToolInputError({
    message:
      'Could not resolve a Team from the current repository. Call kitman.context.resolveTeam({}) and pass an explicit teamId.'
  })
}

function teamContextCandidates(context: JsonValue) {
  if (!RuntimeType.isJsonObject(context) || !Array.isArray(context.candidates)) return []

  return context.candidates.flatMap((candidate: JsonValue) => {
    if (!RuntimeType.isJsonObject(candidate)) return []
    const { id, name } = candidate

    if (!RuntimeType.isString(id) || id.length === 0) return []

    return RuntimeType.isString(name) && name.length > 0 ? [`${name} (${id})`] : [id]
  })
}

const persistSelectedTeamContext = Effect.fnUntraced(
  function* (cwd: string | undefined, args: ToolArguments) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const teamId = RuntimeType.isString(args.teamId) && args.teamId.length > 0 ? args.teamId : undefined

    const workspaceId =
      RuntimeType.isString(args.workspaceId) && args.workspaceId.length > 0 ? args.workspaceId : undefined

    if (teamId === undefined) return yield* new McpToolInputError({ message: 'useTeamContext requires teamId.' })

    if (cwd === undefined)
      return yield* new McpToolInputError({ message: 'Cannot persist Team context without an MCP cwd.' })

    const root = (yield* gitRootPath(cwd)) ?? path.resolve(cwd)
    const configPath = path.join(root, '.kitman', 'config.json')

    const existingText = yield* fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => ''))
    const parsed = Option.getOrUndefined(decodeJsonStringOption(existingText))
    const existing: JsonObject = RuntimeType.isJsonObject(parsed) ? parsed : {}

    const content = yield* encodePrettyJsonString({
      ...existing,
      ...(workspaceId === undefined ? undefined : { activeWorkspaceId: workspaceId }),
      activeTeamId: teamId
    }).pipe(Effect.orDie)

    yield* fs.makeDirectory(path.dirname(configPath), { recursive: true, mode: 0o700 })
    yield* fs.writeFileString(configPath, `${content}\n`, { mode: 0o600 })

    return { teamId, ...(workspaceId === undefined ? undefined : { workspaceId }), configPath }
  },
  Effect.mapError(error =>
    error instanceof McpToolInputError ? error : new McpToolInputError({ message: error.message })
  )
)

export function createAgentAuthCapabilityExecutor(
  config: LoadedMcpConfig,
  fetchImpl?: typeof fetch
): CodeModeCapabilityExecutor {
  return (capability, args) =>
    executeAgentCapability({
      apiUrl: config.apiUrl,
      credential: config.credential,
      capability,
      arguments: args,
      ...(fetchImpl ? { fetch: fetchImpl } : undefined)
    }).pipe(Effect.provide(McpPlatformLive))
}

function defaultSchemaAdapter(schema: JsonObject) {
  return fromJsonSchema(schema)
}

function teamIdsFrom(...values: readonly JsonValue[]) {
  const teamIds = new Set<string>()

  const visit = (value: JsonValue) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)

      return
    }

    if (!RuntimeType.isJsonObject(value)) return

    const teamId = value.teamId

    if (RuntimeType.isString(teamId) && teamId.length > 0) teamIds.add(teamId)

    for (const item of Object.values(value)) visit(item)
  }

  for (const value of values) visit(value)

  return teamIds
}

const withTeamContextResolverDefaults = Effect.fnUntraced(function* (
  args: ToolArguments,
  workspaceId: string | undefined,
  teamId: string | undefined,
  cwd: string | undefined
) {
  const identity = yield* gitRemoteIdentityForCwd(cwd)

  return {
    ...args,
    ...((RuntimeType.isString(args.workspaceId) && args.workspaceId.length > 0) || workspaceId === undefined
      ? undefined
      : { workspaceId }),
    ...((RuntimeType.isString(args.teamId) && args.teamId.length > 0) || teamId === undefined ? undefined : { teamId }),
    ...(identity === undefined || RuntimeType.isJsonObject(args.repoIdentity) ? undefined : { repoIdentity: identity })
  }
})

type GitRemoteIdentity = {
  readonly host: string
  readonly owner: string
  readonly name: string
  readonly normalizedUrl: string
}

const teamContextForCwd = Effect.fnUntraced(function* (
  cwd: string | undefined,
  workspaceId: string | undefined,
  executeCapability: CodeModeCapabilityExecutor
) {
  const identity = yield* gitRemoteIdentityForCwd(cwd)

  if (identity === undefined) return undefined

  return yield* executeCapability('kitman_resolve_team_context', {
    ...(workspaceId === undefined ? undefined : { workspaceId }),
    repoIdentity: identity
  })
})

const gitRemoteIdentityForCwd = Effect.fnUntraced(function* (cwd: string | undefined) {
  if (cwd === undefined) return undefined
  const fs = yield* FileSystem.FileSystem
  const gitConfig = yield* gitConfigPath(cwd)

  if (gitConfig === undefined) return undefined
  const config = yield* fs.readFileString(gitConfig).pipe(Effect.option)

  if (Option.isNone(config)) return undefined
  const remoteUrl = originRemoteUrl(config.value)

  if (remoteUrl === undefined) return undefined

  return parseGitRemoteIdentity(remoteUrl)
})

const gitConfigPath = Effect.fnUntraced(function* (cwd: string) {
  const root = yield* gitRootPath(cwd)

  return root === undefined ? undefined : yield* gitConfigPathForRoot(root)
})

/** The `.git` entry of a checkout: a directory, or a worktree file pointing at its gitdir. */
const gitEntry = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const gitPath = path.join(root, '.git')
  const info = yield* fs.stat(gitPath).pipe(Effect.option)

  if (Option.isNone(info)) return undefined

  if (info.value.type === 'Directory') return { kind: 'directory', gitPath } as const

  if (info.value.type !== 'File') return undefined
  const content = yield* fs.readFileString(gitPath).pipe(Effect.option)

  const gitDir = Option.getOrUndefined(content)
    ?.match(/^gitdir:\s*(.+)$/m)?.[1]
    ?.trim()

  return gitDir !== undefined && gitDir.length > 0 ? ({ kind: 'file', gitPath, gitDir } as const) : undefined
})

const gitRootPath = Effect.fnUntraced(function* (cwd: string) {
  const path = yield* Path.Path
  let current = path.resolve(cwd)

  while (true) {
    if ((yield* gitEntry(current)) !== undefined) return current

    const parent = path.dirname(current)

    if (parent === current) return undefined
    current = parent
  }
})

const gitConfigPathForRoot = Effect.fnUntraced(function* (root: string) {
  const path = yield* Path.Path
  const entry = yield* gitEntry(root)

  if (entry === undefined) return undefined

  if (entry.kind === 'directory') return path.join(entry.gitPath, 'config')

  return path.join(path.isAbsolute(entry.gitDir) ? entry.gitDir : path.resolve(root, entry.gitDir), 'config')
})

function originRemoteUrl(config: string) {
  const match = config.match(/\[remote "origin"\][\s\S]*?\n\s*url\s*=\s*([^\n]+)/)

  return match?.[1]?.trim()
}

function parseGitRemoteIdentity(remoteUrl: string): GitRemoteIdentity | undefined {
  const stripped = remoteUrl.replace(/#.*$/u, '')
  const parsed = stripped.includes('://') ? parseUrlRemote(stripped) : parseScpRemote(stripped)

  if (parsed === undefined) return undefined

  return {
    ...parsed,
    normalizedUrl: `https://${parsed.host}/${parsed.owner}/${parsed.name}.git`
  }
}

function parseScpRemote(remoteUrl: string) {
  const sshLike = remoteUrl.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/u)

  return sshLike === null ? parseUrlRemote(remoteUrl) : parsePathRemote(sshLike[1] ?? '', sshLike[2] ?? '')
}

function parseUrlRemote(remoteUrl: string) {
  try {
    const url = new URL(remoteUrl)

    return parsePathRemote(url.hostname, url.pathname)
  } catch {}
}

function parsePathRemote(host: string, path: string) {
  const parts = path
    .replace(/^\/+|\.git$/gu, '')
    .split('/')
    .filter(part => part.length > 0)

  const name = parts[parts.length - 1]
  const ownerParts = parts.slice(0, -1)

  if (host.length === 0 || ownerParts.length === 0 || name === undefined) return

  return { host: host.toLocaleLowerCase(), owner: ownerParts.join('/'), name }
}

function preferredTeamId(value: JsonValue | undefined) {
  if (!RuntimeType.isJsonObject(value)) return undefined
  const { preferredTeamId: teamId } = value

  return RuntimeType.isString(teamId) && teamId.length > 0 ? teamId : undefined
}
