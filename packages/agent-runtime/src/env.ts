import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'

/** An environment variable read through Effect Config; `undefined` when unset or blank. */
export const optionalEnv = (name: string): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const value = Option.getOrUndefined(yield* Config.option(Config.String(name)))?.trim()

    return value === undefined || value.length === 0 ? undefined : value
  }).pipe(Effect.orElseSucceed(() => undefined))

/** `XDG_CONFIG_HOME`, else `${home}/.config`, as Kitman resolves its own config. */
export const operatorConfigHome = (home: string): Effect.Effect<string> =>
  optionalEnv('XDG_CONFIG_HOME').pipe(Effect.map(configHome => configHome ?? `${home}/.config`))
