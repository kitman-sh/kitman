import { decodeJsonStringOption, encodePrettyJsonString } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import type { PlatformError } from 'effect/PlatformError'
import { optionalEnv } from './env'

type LoadAgentRuntimeConfigInput = {
  readonly userConfigPath?: string
  readonly projectConfigPath?: string
  readonly projectRoot?: string
}

export class AgentRuntimeConfigError extends Data.TaggedError('AgentRuntimeConfigError')<{
  readonly message: string
}> {}

/** The launch profile to run: the project's `agentRuntime.profileId`, else the user default, else `opencode`. */
export const loadAgentRuntimeConfig = Effect.fnUntraced(function* (input: LoadAgentRuntimeConfigInput = {}) {
  const path = yield* Path.Path
  const user = yield* readJsonObject(input.userConfigPath ?? (yield* defaultAgentRuntimeUserConfigPath))

  const project = yield* readJsonObject(
    input.projectConfigPath ?? path.join(input.projectRoot ?? path.resolve('.'), '.kitman', 'config.json')
  )

  const agentRuntime = project?.agentRuntime

  if (agentRuntime !== undefined && !RuntimeType.isJsonObject(agentRuntime))
    return yield* invalid('Project agentRuntime config must be an object')

  const projectProfileId = yield* optionalString(agentRuntime?.profileId, 'agentRuntime.profileId')
  const userProfileId = yield* optionalString(user?.defaultProfileId, 'defaultProfileId')

  return {
    profileId: projectProfileId ?? userProfileId ?? 'opencode',
    source: projectProfileId !== undefined ? 'project' : userProfileId !== undefined ? 'user' : 'default'
  } as const
})

/** Records the user's default launch profile, keeping any other settings already in the file. */
export const setDefaultAgentRuntimeProfile = Effect.fnUntraced(function* (profileId: string, file?: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const target = file ?? (yield* defaultAgentRuntimeUserConfigPath)
  const current = yield* readJsonObject(target)

  yield* fs.makeDirectory(path.dirname(target), { recursive: true })
  const text = yield* encodePrettyJsonString({ ...current, defaultProfileId: profileId })

  yield* fs.writeFileString(target, `${text}\n`)
})

export const defaultAgentRuntimeUserConfigPath = Effect.gen(function* () {
  const path = yield* Path.Path
  const home = yield* optionalEnv('HOME')

  const base =
    (yield* optionalEnv('XDG_CONFIG_HOME')) ?? (home === undefined ? path.resolve('.') : path.join(home, '.config'))

  return path.join(base, 'kitman', 'agent-runtime.json')
})

const invalid = (message: string) => Effect.fail(new AgentRuntimeConfigError({ message }))

const readJsonObject = (
  file: string
): Effect.Effect<JsonObject | undefined, AgentRuntimeConfigError | PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const text = yield* fs.readFileString(file).pipe(
      Effect.asSome,
      Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed(Option.none<string>()))
    )

    if (Option.isNone(text)) return undefined
    const value = Option.getOrUndefined(decodeJsonStringOption(text.value))

    if (value === undefined) return yield* invalid(`Invalid JSON in ${file}`)

    if (!RuntimeType.isJsonObject(value)) return yield* invalid(`${file} must contain a JSON object`)

    return value
  })

const optionalString = (value: JsonObject[string] | undefined, label: string) =>
  Effect.gen(function* () {
    if (value === undefined) return undefined

    if (RuntimeType.isString(value) && value.trim().length > 0) return value

    return yield* invalid(`${label} must be a non-empty string when provided`)
  })
