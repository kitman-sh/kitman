import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Acorn from 'acorn'
import { isRelativeSpecifier, locateInCheckout, readInCheckout, resolveInCheckout, staysInside } from './checkout'
import { RepositoryConfigInvalid } from './errors'
import { repositorySdkModule } from './sandbox'
import { scriptLanguages, transpile } from './transpile'

export const repositoryConfigFile = 'kitman.config.ts'

const kitModules: ReadonlySet<string> = new Set(['@kitman-sh/sdk/loop', '@kitman-sh/sdk'])

type Declaration = 'kit' | 'repository' | 'other'

/** How many files a default export may be re-exported through before it counts as neither declaration. */
const followLimit = 8

const nameOf = (name: Acorn.Identifier | Acorn.Literal) => (name.type === 'Literal' ? String(name.value) : name.name)

const importedName = Match.type<Acorn.ImportDeclaration['specifiers'][number]>().pipe(
  Match.when({ type: 'ImportSpecifier' }, specifier => nameOf(specifier.imported)),
  Match.when({ type: 'ImportDefaultSpecifier' }, () => 'default'),
  Match.orElse(() => '*')
)

const declarationOf = (source: string, imported: string): Declaration =>
  kitModules.has(source) && imported === 'defineKit'
    ? 'kit'
    : source === repositorySdkModule && imported === 'defineRepository'
      ? 'repository'
      : 'other'

/**
 * What `exportName` of the file at `real` declares, read from its source without running it: a Kit's `defineKit`, a
 * repository's `defineRepository`, or something else, following re-exports and imports through relative files.
 */
const classify = (
  checkout: string,
  real: string,
  exportName: string,
  depth: number
): Effect.Effect<Declaration, string, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const language = scriptLanguages.get(path.extname(real))

    if (language === undefined || depth > followLimit) return 'other'

    const shown = path.relative(checkout, real)
    const source = yield* Effect.option(transpile(shown, yield* readInCheckout(checkout, real), language))

    if (Option.isNone(source)) return 'other'

    const parsed = yield* Effect.option(
      Effect.try(() => Acorn.parse(source.value, { ecmaVersion: 'latest', sourceType: 'module' }))
    )

    if (Option.isNone(parsed)) return 'other'

    const imports = new Map<string, { readonly source: string; readonly imported: string }>()
    const locals = new Map<string, Acorn.Expression>()

    for (const statement of parsed.value.body) {
      if (statement.type === 'ImportDeclaration')
        for (const specifier of statement.specifiers)
          imports.set(specifier.local.name, {
            source: String(statement.source.value),
            imported: importedName(specifier)
          })

      const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement

      if (declaration?.type === 'VariableDeclaration')
        for (const declarator of declaration.declarations)
          if (declarator.id.type === 'Identifier' && declarator.init !== null && declarator.init !== undefined)
            locals.set(declarator.id.name, declarator.init)
    }

    const follow = (source: string, name: string) =>
      isRelativeSpecifier(source)
        ? resolveInCheckout(checkout, real, source).pipe(
            Effect.flatMap(target => classify(checkout, target, name, depth + 1))
          )
        : Effect.succeed<Declaration>('other')

    const ofBinding = (name: string) => {
      const imported = imports.get(name)
      const local = locals.get(name)

      return imported !== undefined
        ? follow(imported.source, imported.imported)
        : local !== undefined
          ? ofExpression(local)
          : Effect.succeed<Declaration>('other')
    }

    const ofExpression = (
      expression: Acorn.Expression
    ): Effect.Effect<Declaration, string, FileSystem.FileSystem | Path.Path> => {
      const inner = expression

      if (inner.type === 'Identifier') return ofBinding(inner.name)

      if (inner.type !== 'CallExpression') return Effect.succeed('other')

      const callee = inner.callee

      if (callee.type === 'Identifier') {
        const imported = imports.get(callee.name)

        return Effect.succeed(imported === undefined ? 'other' : declarationOf(imported.source, imported.imported))
      }

      if (
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        callee.object.type === 'Identifier' &&
        callee.property.type === 'Identifier'
      ) {
        const namespace = imports.get(callee.object.name)

        return Effect.succeed(
          namespace?.imported === '*' ? declarationOf(namespace.source, callee.property.name) : 'other'
        )
      }

      return Effect.succeed('other')
    }

    for (const statement of parsed.value.body) {
      if (statement.type === 'ExportDefaultDeclaration' && exportName === 'default') {
        const declaration = statement.declaration

        return declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration'
          ? 'other'
          : yield* ofExpression(declaration)
      }

      if (statement.type !== 'ExportNamedDeclaration') continue

      if (statement.declaration?.type === 'VariableDeclaration')
        for (const declarator of statement.declaration.declarations)
          if (
            declarator.id.type === 'Identifier' &&
            declarator.id.name === exportName &&
            declarator.init !== null &&
            declarator.init !== undefined
          )
            return yield* ofExpression(declarator.init)

      for (const specifier of statement.specifiers)
        if (nameOf(specifier.exported) === exportName)
          return yield* statement.source === null || statement.source === undefined
            ? ofBinding(nameOf(specifier.local))
            : follow(String(statement.source.value), nameOf(specifier.local))
    }

    return 'other'
  })

/**
 * What the default export of the config at `file`, a path in the checkout at `root`, declares, read from its source
 * without running it: a Kit's `defineKit`, a repository's `defineRepository`, or something else.
 */
export const configDeclaration = (root: string, file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const invalid = (reason: string) => new RepositoryConfigInvalid({ file, reason })
    const checkout = yield* fs.realPath(root).pipe(Effect.mapError(error => invalid(error.message)))

    const real = yield* locateInCheckout(checkout, path.resolve(checkout, file)).pipe(
      Effect.flatMap(
        Option.match({ onNone: () => Effect.fail(`${file} does not exist`), onSome: real => Effect.succeed(real) })
      ),
      Effect.mapError(invalid)
    )

    return yield* classify(checkout, real, 'default', 0).pipe(Effect.mapError(invalid))
  })

/**
 * The `kitman.config.ts` that applies at `prefix` in the checkout at `root`: the nearest at or above it whose default
 * export is not a Kit's `defineKit`. Its path is relative to `root`, and its directory is where its commands run. A
 * candidate that cannot be read, or leads outside the checkout, fails rather than letting an ancestor apply.
 */
export const findRepositoryConfig = (root: string, prefix = '') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const invalid = (file: string) => (reason: string) => new RepositoryConfigInvalid({ file, reason })
    const checkout = yield* fs.realPath(root).pipe(Effect.mapError(error => invalid(prefix)(error.message)))
    const start = path.resolve(checkout, prefix)

    if (!staysInside(path, path.relative(checkout, start)))
      return yield* invalid(prefix)('the path prefix is outside the checkout')

    for (let directory = start; ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, repositoryConfigFile)
      const shown = path.relative(checkout, candidate)
      const real = yield* locateInCheckout(checkout, candidate).pipe(Effect.mapError(invalid(shown)))

      if (Option.isSome(real)) {
        const declaration = yield* classify(checkout, real.value, 'default', 0).pipe(Effect.mapError(invalid(shown)))

        if (declaration !== 'kit') return Option.some(shown)
      }

      if (directory === checkout) return Option.none<string>()
    }
  })
