import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import {
  parseSync,
  visitorKeys,
  type ArrowFunctionExpression,
  type BindingPattern,
  type Class,
  type Expression,
  type Function as FunctionNode,
  type Node,
  type Program,
  type VariableDeclarator
} from 'oxc-parser'
import { isSdk } from './lent'

/** Where an import leads: a module the reader reads, the SDK, or a package it does not read, such as `effect`. */
export type Target =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'sdk'; readonly path?: string }
  | { readonly kind: 'external'; readonly specifier: string }

export type FunctionLike = FunctionNode | ArrowFunctionExpression

/** What a name in a scope is bound to. */
export type Binding =
  | { readonly kind: 'declarator'; readonly module: SourceModule; readonly declarator: VariableDeclarator }
  | {
      readonly kind: 'destructured'
      readonly module: SourceModule
      readonly declarator: VariableDeclarator
      readonly path: readonly string[]
    }
  | { readonly kind: 'function'; readonly module: SourceModule; readonly node: FunctionNode }
  | { readonly kind: 'class'; readonly module: SourceModule; readonly node: Class }
  | {
      readonly kind: 'param'
      readonly module: SourceModule
      readonly fn: FunctionLike
      readonly index: number
      readonly path: readonly string[]
      readonly fallback: Expression | undefined
    }
  | { readonly kind: 'import'; readonly module: SourceModule; readonly target: Target; readonly imported: string }
  | { readonly kind: 'other' }

/** What a module exports under one name. */
export type ExportEntry =
  | { readonly kind: 'local'; readonly name: string }
  | { readonly kind: 'default'; readonly node: Node }
  | { readonly kind: 'reexport'; readonly target: Target; readonly imported: string }

export type SourceModule = {
  readonly path: string
  /** Where it is, as an outline names it: relative to the Kit, or a dependency's package name and its path in it. */
  readonly display: string
  /** The name of the package it is in, which names the Kit a config there makes. */
  readonly kit: string | undefined
  /** That package's version. */
  readonly version: string | undefined
  /** It is the SDK's own code. */
  readonly sdk: boolean
  readonly source: string
  readonly program: Program
  readonly targets: ReadonlyMap<string, Target>
  readonly parents: WeakMap<Node, Node>
  readonly lineStarts: readonly number[]
  readonly scopes: WeakMap<Node, Map<string, Binding>>
  readonly exports: Map<string, ExportEntry>
  readonly stars: Target[]
  /** The right-hand sides assigned to each `let`, by its declarator. */
  assignments: WeakMap<VariableDeclarator, Expression[]> | undefined
}

/** The modules a Kit's Loops are read from, by path; `entry` is its `kitman.config.ts`. */
export type ModuleGraph = { readonly modules: ReadonlyMap<string, SourceModule>; readonly entry: string }

export const isNode = (value: unknown): value is Node =>
  Predicate.isObject(value) && Predicate.hasProperty(value, 'type') && Predicate.isString(value.type)

const childKeys = new Map<Node['type'], ReadonlySet<string>>()

const knownChildren = new WeakMap<Node, readonly Node[]>()

/** Each child node of `node`, in source order. */
export const childrenOf = (node: Node): readonly Node[] => {
  const known = knownChildren.get(node) ?? readChildren(node)

  knownChildren.set(node, known)

  return known
}

const readChildren = (node: Node) => {
  const children: Node[] = []

  const keys = childKeys.get(node.type) ?? new Set(visitorKeys[node.type] ?? [])

  childKeys.set(node.type, keys)

  for (const [key, value] of Object.entries(node)) {
    if (!keys.has(key)) continue

    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) children.push(item)
    } else if (isNode(value)) children.push(value)
  }

  return children
}

const lineStartsOf = (source: string) => {
  const starts = [0]

  for (let index = 0; index < source.length; index++) if (source[index] === '\n') starts.push(index + 1)

  return starts
}

/** Where `node` is, as `src/release.ts:612`. */
export const located = (module: SourceModule, node: Node) => {
  let low = 0
  let high = module.lineStarts.length - 1

  while (low < high) {
    const middle = Math.ceil((low + high) / 2)

    if ((module.lineStarts[middle] ?? 0) <= node.start) low = middle
    else high = middle - 1
  }

  return `${module.display}:${low + 1}`
}

const maxText = 200

/** `node`'s source as written, on one line. */
export const textOf = (module: SourceModule, node: Node) => {
  const text = module.source.slice(node.start, node.end).replaceAll(/\s+/gu, ' ').trim()

  return text.length > maxText ? `${text.slice(0, maxText - 1)}…` : text
}

const moduleName = (node: Node) =>
  node.type === 'Literal' && Predicate.isString(node.value) ? node.value : node.type === 'Identifier' ? node.name : ''

/** The names a pattern binds, each with the property path to it. */
export const patternNames = (
  pattern: BindingPattern | Node,
  path: readonly string[] = []
): { readonly name: string; readonly path: readonly string[] }[] => {
  switch (pattern.type) {
    case 'Identifier':
      return [{ name: pattern.name, path }]
    case 'AssignmentPattern':
      return patternNames(pattern.left, path)
    case 'RestElement':
      return patternNames(pattern.argument, [...path, '...'])
    case 'ObjectPattern':
      return pattern.properties.flatMap(property =>
        property.type === 'RestElement'
          ? patternNames(property.argument, [...path, '...'])
          : patternNames(property.value, [...path, property.computed ? '[computed]' : moduleName(property.key)])
      )
    case 'ArrayPattern':
      return pattern.elements.flatMap((element, index) =>
        element === null ? [] : patternNames(element, [...path, String(index)])
      )
    case 'TSParameterProperty':
      return patternNames(pattern.parameter, path)
    default:
      return []
  }
}

const declareStatement = (module: SourceModule, bindings: Map<string, Binding>, statement: Node) => {
  const declaration =
    statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
      ? statement.declaration
      : statement

  if (declaration === null) return

  switch (declaration.type) {
    case 'VariableDeclaration':
      for (const declarator of declaration.declarations)
        for (const { name, path } of patternNames(declarator.id))
          bindings.set(
            name,
            path.length === 0
              ? { kind: 'declarator', module, declarator }
              : { kind: 'destructured', module, declarator, path }
          )

      return
    case 'FunctionDeclaration':
      if (declaration.id !== null) bindings.set(declaration.id.name, { kind: 'function', module, node: declaration })

      return
    case 'ClassDeclaration':
      if (declaration.id !== null) bindings.set(declaration.id.name, { kind: 'class', module, node: declaration })

      return
    case 'ImportDeclaration': {
      if (declaration.importKind === 'type') return

      const target = module.targets.get(declaration.source.value) ?? {
        kind: 'external',
        specifier: declaration.source.value
      }

      for (const specifier of declaration.specifiers) {
        if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') continue

        const imported =
          specifier.type === 'ImportSpecifier'
            ? moduleName(specifier.imported)
            : ({ ImportDefaultSpecifier: 'default', ImportNamespaceSpecifier: '*' } as const)[specifier.type]

        bindings.set(specifier.local.name, { kind: 'import', module, target, imported })
      }
    }
  }
}

/** The names `node` declares for the code inside it, when it opens a scope. */
const scopeOf = (module: SourceModule, node: Node): Map<string, Binding> | undefined => {
  const known = module.scopes.get(node)

  if (known !== undefined) return known
  const bindings = new Map<string, Binding>()

  switch (node.type) {
    case 'Program':
    case 'BlockStatement':
    case 'StaticBlock':
      for (const statement of node.body) declareStatement(module, bindings, statement)
      break
    case 'SwitchStatement':
      for (const branch of node.cases)
        for (const statement of branch.consequent) declareStatement(module, bindings, statement)
      break
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      node.params.forEach((param, index) => {
        const fallback = param.type === 'AssignmentPattern' ? param.right : undefined

        for (const { name, path } of patternNames(param))
          bindings.set(name, { kind: 'param', module, fn: node, index, path, fallback })
      })

      if (node.type === 'FunctionExpression' && node.id !== null)
        bindings.set(node.id.name, { kind: 'function', module, node })
      break
    case 'ForStatement':
    case 'ForOfStatement':
    case 'ForInStatement': {
      const declaration = node.type === 'ForStatement' ? node.init : node.left

      if (declaration?.type === 'VariableDeclaration')
        for (const declarator of declaration.declarations)
          for (const { name } of patternNames(declarator.id))
            bindings.set(
              name,
              node.type === 'ForStatement' ? { kind: 'declarator', module, declarator } : { kind: 'other' }
            )
      break
    }

    case 'CatchClause':
      if (node.param !== null) for (const { name } of patternNames(node.param)) bindings.set(name, { kind: 'other' })
      break
    case 'ClassExpression':
      if (node.id !== null) bindings.set(node.id.name, { kind: 'class', module, node })
      break
    default:
      return undefined
  }

  module.scopes.set(node, bindings)

  return bindings
}

/** What `name` means at `at`, looked up through the scopes around it. */
export const lookup = (module: SourceModule, name: string, at: Node): Binding | undefined => {
  for (let node: Node | undefined = at; node !== undefined; node = module.parents.get(node)) {
    const binding = scopeOf(module, node)?.get(name)

    if (binding !== undefined) return binding
  }

  return undefined
}

/** The nearest function around `node`, if any. */
export const enclosingFunction = (module: SourceModule, node: Node): FunctionLike | undefined => {
  for (let at = module.parents.get(node); at !== undefined; at = module.parents.get(at))
    if (at.type === 'FunctionDeclaration' || at.type === 'FunctionExpression' || at.type === 'ArrowFunctionExpression')
      return at

  return undefined
}

const indexExports = (module: SourceModule) => {
  for (const statement of module.program.body) {
    if (statement.type === 'ExportDefaultDeclaration') {
      module.exports.set('default', { kind: 'default', node: statement.declaration })
      continue
    }

    if (statement.type === 'ExportAllDeclaration') {
      if (statement.exportKind === 'type') continue

      const target = module.targets.get(statement.source.value) ?? {
        kind: 'external',
        specifier: statement.source.value
      }

      if (statement.exported === null) module.stars.push(target)
      else module.exports.set(moduleName(statement.exported), { kind: 'reexport', target, imported: '*' })
      continue
    }

    if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue

    if (statement.declaration !== null) {
      const names = new Map<string, Binding>()

      declareStatement(module, names, statement)

      for (const name of names.keys()) module.exports.set(name, { kind: 'local', name })
    }

    const source = statement.source

    for (const specifier of statement.specifiers) {
      if (specifier.exportKind === 'type') continue
      const exported = moduleName(specifier.exported)
      const local = moduleName(specifier.local)

      module.exports.set(
        exported,
        source === null
          ? { kind: 'local', name: local }
          : {
              kind: 'reexport',
              target: module.targets.get(source.value) ?? { kind: 'external', specifier: source.value },
              imported: local
            }
      )
    }
  }
}

const indexParents = (parents: WeakMap<Node, Node>, root: Node) => {
  const pending: Node[] = [root]

  for (let node = pending.pop(); node !== undefined; node = pending.pop())
    for (const child of childrenOf(node)) {
      parents.set(child, node)
      pending.push(child)
    }
}

/** Each specifier `program` imports or re-exports from, but those of types alone. */
const specifiersOf = (program: Program) =>
  program.body.flatMap(statement =>
    (statement.type === 'ImportDeclaration' ||
      statement.type === 'ExportAllDeclaration' ||
      (statement.type === 'ExportNamedDeclaration' && statement.source !== null)) &&
    (statement.type === 'ImportDeclaration' ? statement.importKind : statement.exportKind) !== 'type' &&
    statement.source !== null
      ? [statement.source.value]
      : []
  )

const parse = (path: string, source: string) =>
  parseSync(path, source, { sourceType: 'module', lang: 'ts', preserveParens: false }).program

/** Indexes one parsed module; `targets` says where each of its imports leads. */
const indexModule = (
  path: string,
  display: string,
  owner: { readonly kit: string | undefined; readonly version: string | undefined; readonly sdk: boolean },
  source: string,
  program: Program,
  targets: ReadonlyMap<string, Target>
): SourceModule => {
  const parents = new WeakMap<Node, Node>()

  indexParents(parents, program)

  const module: SourceModule = {
    path,
    display,
    ...owner,
    source,
    program,
    targets,
    parents,
    lineStarts: lineStartsOf(source),
    scopes: new WeakMap(),
    exports: new Map(),
    stars: [],
    assignments: undefined
  }

  indexExports(module)

  return module
}

const tsExtensions = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']

const external = (specifier: string): Target => (isSdk(specifier) ? { kind: 'sdk' } : { kind: 'external', specifier })

/** A package name and the subpath after it, as `@kitman-sh/sdk` and `./loop`. */
const splitSpecifier = (specifier: string) => {
  const parts = specifier.split('/')
  const length = specifier.startsWith('@') ? 2 : 1

  return { name: parts.slice(0, length).join('/'), subpath: ['.', ...parts.slice(length)].join('/') }
}

const ExportsField = Schema.Union([
  Schema.String,
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Json), Schema.Null]))
])

const PackageManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    version: Schema.optionalKey(Schema.String),
    main: Schema.optionalKey(Schema.String),
    exports: Schema.optionalKey(ExportsField)
  })
)

/** The file a package's `exports` gives for `subpath`, preferring conditions a Bun build of TypeScript takes. */
const exportedFile = (manifest: typeof PackageManifest.Type, subpath: string): string | undefined => {
  const exports = manifest.exports

  if (exports === undefined) return subpath === '.' ? (manifest.main ?? 'kitman.config.ts') : subpath

  if (Predicate.isString(exports)) return subpath === '.' ? exports : undefined

  const entry = Object.keys(exports).some(key => key.startsWith('.'))
    ? exports[subpath]
    : subpath === '.'
      ? exports
      : undefined

  if (entry === undefined || entry === null) return undefined

  if (Predicate.isString(entry)) return entry

  for (const condition of ['bun', 'import', 'default', 'types']) {
    const chosen = entry[condition]

    if (Predicate.isString(chosen)) return chosen
  }

  return undefined
}

/** The package a module is in. */
type Owner = { readonly directory: string; readonly name: string; readonly version: string | undefined }

/**
 * Reads the modules the Kit in `root` reaches from its `kitman.config.ts`: its own, by relative imports, and those of
 * each Kit package and of the SDK it imports. Other packages are not read.
 */
export const loadGraph = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const rootReal = yield* fs.realPath(root)
    const modules = new Map<string, SourceModule>()
    const packages = new Map<string, Owner | undefined>()

    const isFile = (file: string) =>
      fs.stat(file).pipe(
        Effect.map(info => info.type === 'File'),
        Effect.orElseSucceed(() => false)
      )

    const readManifest = (directory: string) =>
      fs.readFileString(path.join(directory, 'package.json')).pipe(
        Effect.flatMap(Schema.decodeEffect(PackageManifest)),
        Effect.orElseSucceed(() => undefined)
      )

    const packageOf = (file: string) =>
      Effect.gen(function* () {
        for (let at = path.dirname(file); ; at = path.dirname(at)) {
          if (packages.has(at)) return packages.get(at)

          if (yield* isFile(path.join(at, 'package.json'))) {
            const manifest = yield* readManifest(at)
            const found = { directory: at, name: manifest?.name ?? path.basename(at), version: manifest?.version }

            packages.set(at, found)

            return found
          }

          if (path.dirname(at) === at) return undefined
        }
      })

    const displayOf = (file: string) =>
      Effect.gen(function* () {
        const owner = yield* packageOf(file)

        if (owner === undefined) return file
        const inPackage = path.relative(owner.directory, file).split(path.sep).join('/')

        return owner.directory === rootReal ? inPackage : `${owner.name}/${inPackage}`
      })

    const fileAt = (base: string) =>
      Effect.gen(function* () {
        for (const extension of tsExtensions) {
          const candidate = `${base}${extension}`

          if (yield* isFile(candidate)) return yield* fs.realPath(candidate)
        }

        // A TypeScript module imported as its emitted `.js`.
        if (base.endsWith('.js') && (yield* isFile(`${base.slice(0, -3)}.ts`)))
          return yield* fs.realPath(`${base.slice(0, -3)}.ts`)

        return undefined
      })

    /** The module an installed package gives for `specifier`; with `kitOnly`, only a Kit package's. */
    const installed = (from: string, specifier: string, kitOnly: boolean) =>
      Effect.gen(function* () {
        const { name, subpath } = splitSpecifier(specifier)

        for (let at = path.dirname(from); ; at = path.dirname(at)) {
          const candidate = path.join(at, 'node_modules', name)

          if (yield* isFile(path.join(candidate, 'package.json'))) {
            if (kitOnly && !(yield* isFile(path.join(candidate, 'kitman.config.ts')))) return undefined
            const manifest = yield* readManifest(candidate)
            const file = manifest === undefined ? undefined : exportedFile(manifest, subpath)

            return file === undefined ? undefined : yield* fileAt(path.join(candidate, file))
          }

          if (path.dirname(at) === at) return undefined
        }
      })

    const targetOf = (from: string, specifier: string) =>
      Effect.gen(function* () {
        if (specifier.startsWith('.') || specifier.startsWith('/')) {
          const file = yield* fileAt(path.resolve(path.dirname(from), specifier))

          return file === undefined ? external(specifier) : ({ kind: 'file', path: file } satisfies Target)
        }

        if (isSdk(specifier)) {
          const file = yield* installed(from, specifier, false)

          return { kind: 'sdk', ...(file === undefined ? undefined : { path: file }) } satisfies Target
        }

        const file = yield* installed(from, specifier, true)

        return file === undefined ? external(specifier) : ({ kind: 'file', path: file } satisfies Target)
      })

    const entry = yield* fs.realPath(path.join(root, 'kitman.config.ts'))
    const pending = [entry]

    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      if (modules.has(file)) continue
      const source = yield* fs.readFileString(file)
      const program = parse(file, source)
      const targets = new Map<string, Target>()

      for (const specifier of specifiersOf(program)) {
        if (targets.has(specifier)) continue
        const target = yield* targetOf(file, specifier)

        targets.set(specifier, target)

        if (target.kind !== 'external' && target.path !== undefined && !modules.has(target.path))
          pending.push(target.path)
      }

      const owner = yield* packageOf(file)

      modules.set(
        file,
        indexModule(
          file,
          yield* displayOf(file),
          { kit: owner?.name, version: owner?.version, sdk: owner !== undefined && isSdk(owner.name) },
          source,
          program,
          targets
        )
      )
    }

    return { modules, entry } satisfies ModuleGraph
  })

const normalized = (segments: readonly string[]) => {
  const out: string[] = []

  for (const segment of segments) {
    if (segment === '..') out.pop()
    else if (segment !== '.' && segment !== '') out.push(segment)
  }

  return out.join('/')
}

/**
 * A graph of in-memory modules by path, with `kitman.config.ts` as its entry: relative imports resolve among them,
 * `@kitman-sh/sdk/<path>` to the SDK, read from `sdk/<path>` when given, and anything else is not read. For tests.
 */
export const graphOf = (sources: { readonly [path: string]: string }): ModuleGraph => {
  const modules = new Map<string, SourceModule>()
  const fileAt = (base: string) => tsExtensions.map(extension => `${base}${extension}`).find(file => file in sources)

  for (const [file, source] of Object.entries(sources)) {
    const program = parse(file, source)
    const targets = new Map<string, Target>()

    for (const specifier of specifiersOf(program)) {
      if (isSdk(specifier)) {
        const found = fileAt(normalized(['sdk', ...splitSpecifier(specifier).subpath.split('/')]))

        targets.set(specifier, { kind: 'sdk', ...(found === undefined ? undefined : { path: found }) })
        continue
      }

      if (!specifier.startsWith('.')) {
        targets.set(specifier, external(specifier))
        continue
      }

      const found = fileAt(normalized([...file.split('/').slice(0, -1), ...specifier.split('/')]))

      targets.set(specifier, found === undefined ? external(specifier) : { kind: 'file', path: found })
    }

    modules.set(
      file,
      indexModule(
        file,
        file,
        { kit: undefined, version: undefined, sdk: file.startsWith('sdk/') },
        source,
        program,
        targets
      )
    )
  }

  return { modules, entry: 'kitman.config.ts' }
}
