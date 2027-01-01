import { PiKeyProviders } from '@kitman/core/execution-backend'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'

export { claudeSubscriptionVariable } from '@kitman/core/execution-backend'

/** The Runner's key for Claude Code, which a Step in an Environment holds only as a reference. */
export const claudeKeyVariable = 'ANTHROPIC_API_KEY'

/** The Runner's key for Codex, which a Step in an Environment holds only as a reference. */
export const codexKeyVariable = 'OPENAI_API_KEY'

/** The Runner's API keys for Pi, which a Step in an Environment holds only as references. */
export const piKeyVariables: readonly string[] = [...PiKeyProviders.keys()]

/** The Runner's API keys for OpenCode, which a Step in an Environment holds only as references. */
export const opencodeKeyVariables: readonly string[] = [...PiKeyProviders.keys()]

/** An environment variable read through Effect Config; `undefined` when unset or blank. */
export const optionalEnv = (name: string): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const value = Option.getOrUndefined(yield* Config.option(Config.String(name)))?.trim()

    return value === undefined || value.length === 0 ? undefined : value
  }).pipe(Effect.orElseSucceed(() => undefined))

/** `XDG_CONFIG_HOME`, else `${home}/.config`, as Kitman resolves its own config. */
export const operatorConfigHome = (home: string): Effect.Effect<string> =>
  optionalEnv('XDG_CONFIG_HOME').pipe(Effect.map(configHome => configHome ?? `${home}/.config`))
