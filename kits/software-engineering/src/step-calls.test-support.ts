import * as sdk from '@kitman-sh/sdk/loop'
import { definedSteps } from '@kitman-sh/sdk/loop/internal'
import { launchPrefixes } from '@kitman/core/run-outline'
import * as Predicate from 'effect/Predicate'
import path from 'node:path'
import {
  parseSync,
  visitorKeys,
  type CallExpression,
  type Function,
  type ArrowFunctionExpression,
  type Node
} from 'oxc-parser'

// A second way to find the Steps a Loop can ask for, to hold the outline reader to. It shares no code or list with the
// reader and is far simpler: from a Loop's `defineLoop` it follows every name the code mentions to its declaration, in
// other files too, whether or not that code would run.

type Module = {
  readonly file: string
  readonly source: string
  readonly program: Node
  /** What each name at the top of the file declares, and `default`. */
  readonly declarations: ReadonlyMap<string, Node>
  readonly imports: ReadonlyMap<string, { readonly from: string; readonly name: string }>
  /** The names, inner ones too, that hold an agent. */
  readonly agents: ReadonlySet<string>
}

type Found = { readonly module: Module; readonly name: string; readonly node: Node } | { readonly sdk: string }

export type StepCall = {
  /** As an outline has it: `src/file.ts:line`. */
  readonly at: string
  /** The same without the line, which any edit above moves: file, declaration around it and what it calls. */
  readonly place: string
}

const isNode = (value: unknown): value is Node =>
  Predicate.isObject(value) && Predicate.hasProperty(value, 'type') && Predicate.isString(value.type)

const childrenOf = (node: Node): readonly Node[] => {
  const keys = new Set(visitorKeys[node.type])

  return Object.entries(node).flatMap(([key, value]) =>
    keys.has(key) ? (Array.isArray(value) ? value : [value]).filter(isNode) : []
  )
}

const isFunction = (node: Node): node is Function | ArrowFunctionExpression =>
  node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration'

/** The names a pattern such as `{ a, b: [c] }` binds. */
const namesIn = (pattern: Node): readonly string[] => {
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name]
    case 'Property':
      return namesIn(pattern.value)
    case 'AssignmentPattern':
      return namesIn(pattern.left)
    default:
      return childrenOf(pattern).flatMap(namesIn)
  }
}

const declaredBy = (node: Node): readonly (readonly [string, Node])[] => {
  if (node.type === 'VariableDeclaration')
    return node.declarations.flatMap(declarator => namesIn(declarator.id).map(name => [name, declarator] as const))

  return (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id !== null
    ? [[node.id.name, node]]
    : []
}

/** The names `fn` itself binds, which hide those at the top of the file. */
const boundIn = (fn: Function | ArrowFunctionExpression) => {
  const within = (node: Node): readonly string[] => [
    ...declaredBy(node).map(([name]) => name),
    ...(isFunction(node) ? [] : childrenOf(node).flatMap(within))
  ]

  return [...fn.params.flatMap(namesIn), ...(fn.body === null ? [] : within(fn.body))]
}

const calls = (node: Node | null | undefined, name: string): node is CallExpression =>
  node?.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === name

const moduleOf = (file: string, source: string): Module => {
  const { program } = parseSync(file, source)
  const declarations = new Map<string, Node>()
  const imports = new Map<string, { from: string; name: string }>()
  const agents = new Set<string>()

  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration')
      for (const specifier of statement.specifiers)
        imports.set(specifier.local.name, {
          from: statement.source.value,
          name:
            specifier.type === 'ImportSpecifier' && specifier.imported.type === 'Identifier'
              ? specifier.imported.name
              : 'default'
        })

    // `export { a as b }` gives this file's own `a` another name, and `export { a } from './c'` that of `c`.
    if (statement.type === 'ExportNamedDeclaration')
      for (const { local, exported } of statement.specifiers)
        if (
          local.type === 'Identifier' &&
          exported.type === 'Identifier' &&
          (statement.source !== null || local.name !== exported.name)
        )
          imports.set(exported.name, {
            from: statement.source?.value ?? `./${path.basename(file, '.ts')}`,
            name: local.name
          })

    if (statement.type === 'ExportDefaultDeclaration') declarations.set('default', statement.declaration)
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement

    if (declaration !== null) for (const [name, node] of declaredBy(declaration)) declarations.set(name, node)
  }

  const findAgents = (node: Node): void => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && calls(node.init, sdk.agent.name))
      agents.add(node.id.name)
    childrenOf(node).forEach(findAgents)
  }

  findAgents(program)

  return { file, source, program, declarations, imports, agents }
}

/** The SDK's functions that ask for a Step: those a journal can name, which the SDK's own tests hold to its code. */
const lent = new Set([...launchPrefixes.values()].flat().filter(name => name !== sdk.agent.name))

const sdkExports = new Map<string, unknown>(Object.entries(sdk))

const asksFromSdk = (name: string) =>
  lent.has(name) || definedSteps().some(declaration => declaration === sdkExports.get(name))

/**
 * Where each Loop of the Kit at `root` can ask for a Step or a Child Run, by its id, and `lost`: the imports it follows
 * whose declaration it does not find.
 */
export const readStepCalls = async (root: string) => {
  const modules = new Map<string, Module>()
  const lost = new Set<string>()

  for (const file of new Bun.Glob('src/*.ts').scanSync(root))
    if (!/\.(?:test|test-support)\.ts$/u.test(file))
      modules.set(file, moduleOf(file, await Bun.file(path.join(root, file)).text()))

  const find = (module: Module, name: string): Found | undefined => {
    const node = module.declarations.get(name)

    if (node !== undefined) return { module, name, node }
    const imported = module.imports.get(name)

    if (imported === undefined) return undefined

    if (imported.from === '@kitman-sh/sdk/loop') return { sdk: imported.name }

    if (!imported.from.startsWith('.')) return undefined
    const from = modules.get(path.posix.join('src', `${imported.from}.ts`))

    if (from !== undefined && (from.declarations.has(imported.name) || from.imports.has(imported.name)))
      return find(from, imported.name)
    lost.add(`${module.file} ${name}`)

    return undefined
  }

  const isSdk = (module: Module, node: Node, name: string) => {
    const found = node.type === 'Identifier' ? find(module, node.name) : undefined

    return found !== undefined && 'sdk' in found && found.sdk === name
  }

  /** Whether `found` is what the SDK's `maker` gives: a Step from `step`, or an agent from `agent`. */
  const isMade = (found: Found | undefined, maker: string) =>
    found !== undefined &&
    'node' in found &&
    found.node.type === 'VariableDeclarator' &&
    found.node.init?.type === 'CallExpression' &&
    isSdk(found.module, found.node.init.callee, maker)

  /** What a call that asks for a Step calls, or nothing. */
  const asked = (module: Module, { callee }: CallExpression, hidden: ReadonlySet<string>) => {
    if (callee.type === 'CallExpression') return isSdk(module, callee.callee, 'agent') ? 'agent' : undefined

    if (callee.type !== 'Identifier') return undefined

    if (module.agents.has(callee.name)) return callee.name

    if (hidden.has(callee.name)) return undefined
    const found = find(module, callee.name)

    return (found !== undefined && 'sdk' in found && asksFromSdk(found.sdk)) ||
      isMade(found, 'step') ||
      isMade(found, 'agent')
      ? callee.name
      : undefined
  }

  /** Every Step call in `loop`, a call of `defineLoop`, and in what it mentions, but not in another Loop. */
  const callsOf = (module: Module, loop: Node) => {
    const found = new Map<string, StepCall>()
    const seen = new Set<Node>()

    const read = (at: Module, within: string, node: Node, hidden: ReadonlySet<string>): void => {
      if (node !== loop && calls(node, 'defineLoop')) return

      // A type runs nothing, but `a as T`, `a satisfies T` and `a!` hold code.
      if (node.type.startsWith('TS') && !('expression' in node)) return

      if (node.type === 'Identifier') {
        const next = hidden.has(node.name) ? undefined : find(at, node.name)

        if (next === undefined || !('node' in next) || seen.has(next.node)) return
        seen.add(next.node)
        read(next.module, next.name, next.node, new Set())

        return
      }

      const name = node.type === 'CallExpression' ? asked(at, node, hidden) : undefined

      if (name !== undefined) {
        const line = at.source.slice(0, node.start).split('\n').length

        found.set(`${at.file}:${line}`, { at: `${at.file}:${line}`, place: `${at.file} ${within} ${name}` })
      }

      if (node.type === 'MemberExpression' && !node.computed) {
        // `posted.success` reads a Step's schema and asks for nothing.
        if (node.object.type !== 'Identifier' || !isMade(find(at, node.object.name), 'step'))
          read(at, within, node.object, hidden)

        return
      }

      const inner = isFunction(node) ? new Set([...hidden, ...boundIn(node)]) : hidden

      for (const child of node.type === 'Property' && !node.computed ? [node.value] : childrenOf(node))
        read(at, within, child, inner)
    }

    read(module, 'defineLoop', loop, new Set())

    return [...found.values()]
  }

  const loops = new Map<string, readonly StepCall[]>()

  for (const module of modules.values()) {
    const findLoops = (node: Node): void => {
      const options = calls(node, 'defineLoop') ? node.arguments[0] : undefined

      const id =
        options?.type === 'ObjectExpression'
          ? options.properties.flatMap(property =>
              property.type === 'Property' &&
              property.key.type === 'Identifier' &&
              property.key.name === 'id' &&
              property.value.type === 'Literal'
                ? [String(property.value.value)]
                : []
            )[0]
          : undefined

      if (id !== undefined) loops.set(id, callsOf(module, node))
      childrenOf(node).forEach(findLoops)
    }

    findLoops(module.program)
  }

  return { loops, lost: [...lost] }
}
