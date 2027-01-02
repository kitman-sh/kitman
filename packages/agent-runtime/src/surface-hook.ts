// Runs a repository's own module in a bun process of its own, so it imports nothing outside Node.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above: a compiled Kitman runs this file alone
import { renameSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import type { JsonValue } from '@kitman/core/runtime-type'

/** What became of the module, as `surface-hooks.ts` decodes it. */
type Outcome =
  | { readonly kind: 'returned'; readonly output?: JsonValue | undefined }
  | { readonly kind: 'threw' | 'unloadable' | 'unserializable'; readonly message: string }
  | { readonly kind: 'mismatched' }

type Exported = { readonly [defined]?: string; readonly run?: (input: JsonValue) => JsonValue | undefined }

const defined: unique symbol = Symbol.for('@kitman-sh/sdk/surface')

const failedAs =
  (kind: 'threw' | 'unloadable' | 'unserializable') =>
  <ErrorType>(error: ErrorType): Outcome => {
    process.stderr.write(`${inspect(error)}\n`)

    return { kind, message: error instanceof Error ? error.message : String(error) }
  }

const loaded = (specifier: string): Promise<{ readonly default?: Exported }> =>
  Promise.resolve().then(() => import(pathToFileURL(Bun.resolveSync(specifier, process.cwd())).href))

const outcomeOf = (hook: string, specifier: string, input: JsonValue): Promise<Outcome> =>
  loaded(specifier).then(({ default: exported }) => {
    const run = exported?.[defined] === hook ? exported.run : undefined

    if (!(run instanceof Function)) return { kind: 'mismatched' } as const

    return Promise.resolve()
      .then(() => run(input))
      .then(
        (output): Outcome => (hook === 'up' ? { kind: 'returned' } : { kind: 'returned', output }),
        failedAs('threw')
      )
  }, failedAs('unloadable'))

const serialized = (outcome: Outcome) =>
  Promise.resolve()
    .then(() => JSON.stringify(outcome))
    .catch(<ErrorType>(error: ErrorType) => JSON.stringify(failedAs('unserializable')(error)))

if (import.meta.main) {
  const [hook = '', specifier = '', outcomeFile = ''] = process.argv.slice(2)
  const outcome = await outcomeOf(hook, specifier, JSON.parse(await Bun.stdin.text()))

  // Written whole or not at all, as Kitman may read it at any time.
  writeFileSync(`${outcomeFile}.part`, await serialized(outcome))
  renameSync(`${outcomeFile}.part`, outcomeFile)

  if (outcome.kind !== 'returned') process.exit(1)

  // What `up` started runs in this process or its group, so it stays until teardown ends the group.
  // oxlint-disable-next-line effecttsgo/global-timers -- as above: no Effect is loaded here
  if (hook === 'up') setInterval(() => {}, 2 ** 30)
  else process.exit(0)
}
