import * as Effect from 'effect/Effect'

export type ScriptLanguage = 'ts' | 'js'

export const scriptLanguages: ReadonlyMap<string, ScriptLanguage> = new Map<string, ScriptLanguage>([
  ['.ts', 'ts'],
  ['.mts', 'ts'],
  ['.cts', 'ts'],
  ['.js', 'js'],
  ['.mjs', 'js'],
  ['.cjs', 'js']
])

const transpilers = new Map(
  (['ts', 'js'] as const).map(loader => [
    loader,
    new Bun.Transpiler({
      loader,
      target: 'browser',
      // Bun substitutes the host's NODE_ENV unless told to leave the expression alone.
      define: { 'process.env.NODE_ENV': 'process.env.NODE_ENV' },
      // @ts-expect-error Undocumented in Bun's types; without it a macro would run on the host while transpiling.
      macro: false
    })
  ])
)

const thrown = (error: Error) => (error instanceof AggregateError ? error.errors.map(String).join('; ') : String(error))

/** `text` as JavaScript, without its types or comments, and with no macro run and no host value put in. */
export const transpile = (id: string, text: string, language: ScriptLanguage) =>
  Effect.try({
    try: () => transpilers.get(language)?.transformSync(text) ?? '',
    catch: error => `${id} does not transpile: ${error instanceof Error ? thrown(error) : 'an unreadable error'}`
  })

/** What `text` imports at runtime: a type-only import needs no module. */
export const scanImports = (id: string, text: string, language: ScriptLanguage) =>
  Effect.try({
    try: () => transpilers.get(language)?.scan(text).imports ?? [],
    catch: error => `${id} does not parse: ${error instanceof Error ? thrown(error) : 'an unreadable error'}`
  })
