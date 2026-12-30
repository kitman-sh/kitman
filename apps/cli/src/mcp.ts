import { tmpdir } from 'node:os'
import { currentDate, parseDate } from '@kitman/core/time'
import type { KitmanFetch } from '@kitman-sh/sdk/effect'
import {
  loadMcpConfig,
  McpPlatformLive,
  startMcpServer,
  startConverseMcpServer,
  startStepMcpServer,
  type ConverseToolsInput,
  type LoadedMcpConfig,
  type StepToolsInput
} from '@kitman/mcp'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { identity } from 'effect/Function'
import * as Path from 'effect/Path'
import { agentCredentialForApi, readAuthStore, sessionForApi } from './auth'
import { refreshSession, shouldRefresh } from './client'
import {
  apiUrlFromEnv,
  converseCredentialFromEnv,
  converseWorkspaceFromEnv,
  mcpCredentialNameFromEnv,
  stepCredentialFromEnv,
  stepOutputOnlyFromEnv,
  stepFittingSkillsFromEnv,
  stepLogDirFromEnv,
  stepLoginFileFromEnv,
  stepQuestionIdFromEnv,
  stepReplyMessageIdFromEnv,
  stepSandboxFromEnv,
  stepSkillsDirFromEnv,
  stepWorkspaceFromEnv,
  readUserConfig,
  resolveConfig,
  userAuthPath
} from './config'
import { CliError } from './errors'
import { setupMcpAgentCredential } from './mcp-auth'

/** Starts the stdio MCP server of an agent a Runner launched; tests substitute their own. */
export const StepMcpServerStarter = Context.Reference<(input: StepToolsInput) => Effect.Effect<void, CliError>>(
  'kitman/cli/StepMcpServerStarter',
  { defaultValue: () => input => startStepMcpServer(input).pipe(Effect.mapError(toCliError)) }
)

/** Starts the stdio MCP server of a converse session; tests substitute their own. */
export const ConverseMcpServerStarter = Context.Reference<(input: ConverseToolsInput) => Effect.Effect<void, CliError>>(
  'kitman/cli/ConverseMcpServerStarter',
  {
    defaultValue: () => input =>
      startConverseMcpServer(input).pipe(Effect.provide(McpPlatformLive), Effect.mapError(toCliError))
  }
)

/** Starts the stdio MCP server for a loaded config; tests substitute their own. */
export const McpServerStarter = Context.Reference<(config: LoadedMcpConfig) => Effect.Effect<void, CliError>>(
  'kitman/cli/McpServerStarter',
  {
    defaultValue: () => config =>
      startMcpServer(config).pipe(Effect.provide(McpPlatformLive), Effect.asVoid, Effect.mapError(toCliError))
  }
)

type RunMcpServerFlags = {
  readonly apiUrl?: string
  readonly name?: string
  readonly team?: string
}

type RunMcpServerCommandInput = {
  readonly authPath?: string
  readonly credentialRefreshTimeoutMs?: number
  readonly cwd?: string
  readonly fetch?: KitmanFetch
  readonly flags?: RunMcpServerFlags
}

const DefaultCredentialRefreshTimeoutMs = 2_000

export function runMcpServerCommand(input: RunMcpServerCommandInput = {}) {
  return Effect.gen(function* () {
    const path = yield* Path.Path
    const cwd = input.cwd ?? path.resolve('.')
    const userConfig = yield* readUserConfig()
    const localConfig = yield* readUserConfig(path.join(cwd, '.kitman/config.json'))

    const config = resolveConfig({
      flags: {
        ...(input.flags?.apiUrl ? { apiUrl: input.flags.apiUrl } : undefined),
        ...(input.flags?.team ? { team: input.flags.team } : undefined)
      },
      apiUrlFromEnv: yield* apiUrlFromEnv,
      ...(localConfig ? { localConfig } : undefined),
      ...(userConfig ? { userConfig } : undefined)
    })

    const stepCredential = yield* stepCredentialFromEnv

    // A Runner's agent reaches Kitman only with its step credential, never with a credential in the auth store.
    const skillsDir = yield* stepSkillsDirFromEnv
    const fittingSkills = yield* stepFittingSkillsFromEnv
    const logDir = yield* stepLogDirFromEnv
    const sandbox = yield* stepSandboxFromEnv
    const loginFile = yield* stepLoginFileFromEnv
    const questionId = yield* stepQuestionIdFromEnv
    const replyMessageId = yield* stepReplyMessageIdFromEnv

    if (stepCredential !== undefined)
      return yield* (yield* StepMcpServerStarter)({
        apiUrl: config.apiUrl,
        stepCredential,
        ...(loginFile === undefined ? undefined : { loginFile }),
        ...(questionId === undefined ? undefined : { questionId }),
        ...(replyMessageId === undefined ? undefined : { replyMessageId }),
        ...((yield* stepOutputOnlyFromEnv)
          ? { outputOnly: true }
          : {
              fileRoots: [(yield* stepWorkspaceFromEnv) ?? cwd, tmpdir()],
              ...(logDir === undefined ? undefined : { logDir }),
              ...(sandbox === undefined ? undefined : { sandbox }),
              ...(skillsDir === undefined ? undefined : { skillsDir }),
              ...(fittingSkills.length === 0 ? undefined : { fittingSkills })
            })
      })

    const converseCredential = yield* converseCredentialFromEnv

    // A converse session reaches Kitman only with its converse credential, never with the person's own.
    if (converseCredential !== undefined) {
      const workspaceId = yield* converseWorkspaceFromEnv

      return yield* (yield* ConverseMcpServerStarter)({
        apiUrl: config.apiUrl,
        converseCredential,
        ...(workspaceId === undefined ? undefined : { workspaceId })
      })
    }

    const credentialName =
      input.flags?.name ??
      (yield* mcpCredentialNameFromEnv) ??
      localConfig?.mcpCredentialName ??
      userConfig?.mcpCredentialName

    const authPath = input.authPath ?? (yield* userAuthPath)
    const timeoutMs = input.credentialRefreshTimeoutMs ?? DefaultCredentialRefreshTimeoutMs

    yield* refreshMcpAgentCredentialIfPossible({
      apiUrl: config.apiUrl,
      authPath,
      ...(credentialName ? { credentialName } : undefined),
      ...(input.fetch ? { fetch: input.fetch } : undefined),
      requestTimeoutMs: timeoutMs
    }).pipe(
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
              Effect.fail(new CliError({ message: `MCP AgentCredential refresh timed out after ${timeoutMs}ms` }))
          })
        : identity,
      Effect.catchCause(cause =>
        Console.error(
          `MCP AgentCredential refresh failed; continuing with stored credential. ${errorMessage(Cause.squash(cause))}`
        )
      )
    )

    const mcpConfig = yield* loadMcpConfig({
      apiUrl: config.apiUrl,
      ...(credentialName ? { credentialName } : undefined),
      ...(config.activeWorkspaceId ? { workspaceId: config.activeWorkspaceId } : undefined),
      ...(input.flags?.team ? { teamId: input.flags.team } : undefined),
      cwd,
      authPath
    }).pipe(Effect.provide(McpPlatformLive))

    const startServer = yield* McpServerStarter
    yield* startServer(mcpConfig)
  })
}

type RefreshMcpAgentCredentialInput = {
  readonly apiUrl: string
  readonly authPath: string
  readonly credentialName?: string
  readonly fetch?: KitmanFetch
  readonly requestTimeoutMs: number
}

function refreshMcpAgentCredentialIfPossible(input: RefreshMcpAgentCredentialInput) {
  return Effect.gen(function* () {
    if (!input.credentialName) return

    const auth = yield* readAuthStore(input.authPath)
    const existingCredential = agentCredentialForApi(auth, input.apiUrl, input.credentialName)

    if (!existingCredential) return

    let session = sessionForApi(auth, input.apiUrl)

    if (!session) return

    if (session.refreshToken && shouldRefresh(yield* currentDate, session.expiresAt)) {
      session = yield* refreshSession({
        apiUrl: input.apiUrl,
        authPath: input.authPath,
        session,
        ...(input.fetch ? { fetch: input.fetch } : undefined)
      })
    }

    if (
      !session.refreshToken &&
      session.expiresAt &&
      (parseDate(session.expiresAt)?.getTime() ?? Number.NaN) <= (yield* Clock.currentTimeMillis)
    )
      return

    yield* setupMcpAgentCredential({
      apiUrl: input.apiUrl,
      authPath: input.authPath,
      session,
      toolName: input.credentialName,
      ...(input.fetch ? { fetch: input.fetch } : undefined),
      requestTimeoutMs: input.requestTimeoutMs
    })
  })
}

function toCliError<ErrorType>(error: ErrorType) {
  return error instanceof CliError
    ? error
    : new CliError({ message: error instanceof Error ? error.message : String(error) })
}

function errorMessage<ErrorType>(error: ErrorType) {
  return error instanceof Error ? error.message : String(error)
}
