import * as Predicate from 'effect/Predicate'
import type { CallExpression, Node, VariableDeclarator } from 'oxc-parser'
import {
  childrenOf,
  enclosingFunction,
  located,
  lookup,
  textOf,
  type Binding,
  type FunctionLike,
  type ModuleGraph,
  type SourceModule,
  type Target
} from './graph'

export type FreeTextComparison = { readonly at: string; readonly comparison: string }

/** Methods that test a string they are called on against what they are given. */
const testedBy: ReadonlySet<string> = new Set([
  'endsWith',
  'includes',
  'indexOf',
  'lastIndexOf',
  'localeCompare',
  'match',
  'matchAll',
  'search',
  'startsWith'
])

/** Methods that look up or test what they are given against what they are called on. */
const lookingUp: ReadonlySet<string> = new Set([...testedBy, 'equals', 'exec', 'get', 'has', 'is', 'test'])

const comparisons: ReadonlySet<string> = new Set(['===', '!==', '==', '!=', '<', '>', '<=', '>=', 'in'])

/** Effect combinators that hand an Effect's success to their function. */
const successHandlers: ReadonlySet<string> = new Set(['map', 'flatMap', 'andThen', 'tap'])

/** Array methods that hand each element to their function's first parameter. */
const elementHandlers: ReadonlySet<string> = new Set([
  'every',
  'filter',
  'find',
  'findIndex',
  'flatMap',
  'forEach',
  'map',
  'some'
])

/** What words derive to that holds none of them: whether there were any, and how many characters. */
const wordless: ReadonlySet<string> = new Set(['blank', 'length'])

const unwrapped: ReadonlySet<string> = new Set([
  'AwaitExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'ChainExpression'
])

const effectModules: ReadonlySet<string> = new Set(['effect', 'effect/Effect'])

const maxDepth = 40

type Resolved =
  | Binding
  | { readonly kind: 'sdk'; readonly name: string }
  | { readonly kind: 'external'; readonly specifier: string; readonly name: string }
  | undefined

const isFunction = (node: Node | undefined): node is FunctionLike =>
  node?.type === 'ArrowFunctionExpression' ||
  node?.type === 'FunctionExpression' ||
  node?.type === 'FunctionDeclaration'

const nameOf = (node: Node) =>
  node.type === 'Identifier'
    ? node.name
    : node.type === 'Literal' && Predicate.isString(node.value)
      ? node.value
      : undefined

/** The name of the member `node` reads, written as `.name` or `['name']`. */
const memberName = (node: Node) =>
  node.type !== 'MemberExpression'
    ? undefined
    : node.computed
      ? node.property.type === 'Literal' && Predicate.isString(node.property.value)
        ? node.property.value
        : undefined
      : nameOf(node.property)

const nodesOf = (root: Node) => {
  const nodes: Node[] = []
  const pending: Node[] = [root]

  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    nodes.push(node)
    pending.push(...childrenOf(node))
  }

  return nodes
}

/**
 * Every place a Kit's own code, not the SDK's, branches on a free-text answer or on anything derived from one: compares
 * it, tests it against a string or pattern, looks it up, or tests whether it is empty, other than with `Words.blank`.
 * It follows an answer through names, assignments, destructuring, the Kit's own functions and what they return, Effect
 * pipelines and array callbacks, across the Kit's modules. A Question it cannot tell has options or a schema counts as
 * free text.
 */
export const freeTextComparisons = (graph: ModuleGraph): readonly FreeTextComparison[] => {
  const modules = [...graph.modules.values()].filter(module => !module.sdk)
  const nodes = new Map(modules.map(module => [module, nodesOf(module.program)]))
  const declarators = new Set<VariableDeclarator>()
  const parameters = new Map<FunctionLike, Set<number>>()
  const returning = new Set<FunctionLike>()

  const resolveTarget = (target: Target, name: string, depth: number): Resolved => {
    if (depth > maxDepth) return undefined

    if (target.kind === 'sdk') return { kind: 'sdk', name }

    if (target.kind === 'external') return { kind: 'external', specifier: target.specifier, name }

    const module = graph.modules.get(target.path)

    if (module === undefined || name === '*') return undefined

    if (module.sdk) return { kind: 'sdk', name }

    const entry = module.exports.get(name)

    if (entry === undefined) {
      for (const star of module.stars) {
        const found = resolveTarget(star, name, depth + 1)

        if (found !== undefined) return found
      }

      return undefined
    }

    if (entry.kind === 'reexport') return resolveTarget(entry.target, entry.imported, depth + 1)

    return entry.kind === 'local' ? resolveName(module, entry.name, module.program, depth + 1) : undefined
  }

  const resolveName = (module: SourceModule, name: string, at: Node, depth = 0): Resolved => {
    const binding = lookup(module, name, at)

    return binding?.kind === 'import' ? resolveTarget(binding.target, binding.imported, depth) : binding
  }

  const resolved = (module: SourceModule, node: Node): Resolved =>
    node.type === 'Identifier' ? resolveName(module, node.name, node) : undefined

  const isEffect = (module: SourceModule, node: Node) => {
    const found = resolved(module, node)

    return (
      found?.kind === 'external' &&
      effectModules.has(found.specifier) &&
      (found.name === '*' || found.name === 'Effect')
    )
  }

  /** The Effect combinator `node` calls, as `Effect.map` names it. */
  const effectCall = (module: SourceModule, node: Node) =>
    node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && isEffect(module, node.callee.object)
      ? memberName(node.callee)
      : undefined

  const isPipe = (module: SourceModule, node: Node) => {
    const found = resolved(module, node)

    return found?.kind === 'external' && found.name === 'pipe'
  }

  /** The Kit's own function `node` is, written in place or named. */
  const functionOf = (module: SourceModule, node: Node | undefined): FunctionLike | undefined => {
    if (node === undefined) return undefined

    if (isFunction(node)) return node

    const found = resolved(module, node)

    if (found?.kind === 'function') return found.node

    const init = found?.kind === 'declarator' ? (found.declarator.init ?? undefined) : undefined

    return isFunction(init) ? init : undefined
  }

  const isSdkAsk = (module: SourceModule, call: CallExpression) => {
    const { callee } = call

    if (callee.type === 'MemberExpression') {
      const namespace = resolved(module, callee.object)

      return namespace?.kind === 'sdk' && namespace.name === '*' && memberName(callee) === 'ask'
    }

    const found = resolved(module, callee)

    return found?.kind === 'sdk' && found.name === 'ask'
  }

  /** Whether a Question declares a way to answer it other than free text; unknown counts as free text. */
  const decides = (module: SourceModule, node: Node | undefined, depth: number): boolean => {
    if (node === undefined || depth > maxDepth) return false

    if (unwrapped.has(node.type)) return childrenOf(node).some(child => decides(module, child, depth + 1))

    if (node.type === 'Identifier') {
      const found = resolved(module, node)

      return found?.kind === 'declarator' && decides(found.module, found.declarator.init ?? undefined, depth + 1)
    }

    if (node.type !== 'ObjectExpression') return false

    let decided = false

    for (const property of node.properties) {
      if (property.type === 'SpreadElement') {
        decided ||= decides(module, property.argument, depth + 1)
        continue
      }

      const key = property.computed ? undefined : nameOf(property.key)

      if (key === 'freeText') return false

      if (
        (key === 'options' || key === 'answer') &&
        !(property.value.type === 'Identifier' && property.value.name === 'undefined')
      )
        decided = true
    }

    return decided
  }

  const returns = (module: SourceModule, node: Node | undefined) => {
    const fn = functionOf(module, node)

    return fn !== undefined && returning.has(fn)
  }

  /** What an Effect holds after each of `operators`, given whether it held words before them. */
  const piped = (module: SourceModule, held: boolean, operators: readonly Node[], depth: number) => {
    let holding = held

    for (const operator of operators) {
      const method = effectCall(module, operator)

      if (method === undefined || operator.type !== 'CallExpression') continue

      const [handler] = operator.arguments

      if (method === 'as') holding = handler !== undefined && holds(module, handler, depth + 1)
      else if (successHandlers.has(method) && method !== 'tap' && handler !== undefined)
        holding =
          isFunction(handler) || functionOf(module, handler) !== undefined
            ? returns(module, handler)
            : holds(module, handler, depth + 1)
    }

    return holding
  }

  const holdsCall = (module: SourceModule, node: CallExpression, depth: number): boolean => {
    if (isSdkAsk(module, node)) return !decides(module, node.arguments[1], 0)

    const { callee } = node
    const args = node.arguments

    if (callee.type === 'MemberExpression') {
      if (memberName(callee) === 'pipe') return piped(module, holds(module, callee.object, depth + 1), args, depth)

      const method = effectCall(module, node)

      if (method !== undefined) {
        if (args.length < 2 && method !== 'succeed' && method !== 'gen') return false

        return args.some(arg =>
          isFunction(arg) ? returning.has(arg) : holds(module, arg, depth + 1) || returns(module, arg)
        )
      }

      const name = memberName(callee)

      return (name === undefined || !lookingUp.has(name)) && holds(module, callee.object, depth + 1)
    }

    if (callee.type === 'Identifier' && callee.name === 'String' && resolved(module, callee) === undefined)
      return args.some(arg => holds(module, arg, depth + 1))

    if (isPipe(module, callee)) {
      const [first, ...operators] = args

      return first !== undefined && piped(module, holds(module, first, depth + 1), operators, depth)
    }

    return returns(module, callee)
  }

  /** Whether `node` holds a free-text answer's words, or what derives from them. */
  const holds = (module: SourceModule, node: Node, depth = 0): boolean => {
    if (depth > maxDepth) return false

    if (unwrapped.has(node.type)) return childrenOf(node).some(child => holds(module, child, depth + 1))

    switch (node.type) {
      case 'Identifier': {
        const found = resolved(module, node)

        if (found?.kind === 'declarator') return declarators.has(found.declarator)

        if (found?.kind === 'destructured')
          return declarators.has(found.declarator) && !wordless.has(found.path.at(-1) ?? '')

        return (
          found?.kind === 'param' &&
          parameters.get(found.fn)?.has(found.index) === true &&
          !wordless.has(found.path.at(-1) ?? '')
        )
      }

      case 'MemberExpression': {
        const name = memberName(node)

        if (name !== undefined && wordless.has(name)) return false

        const found = resolved(module, node.object)
        const literal = found?.kind === 'declarator' ? found.declarator.init : undefined

        if (literal?.type === 'ObjectExpression' && found?.kind === 'declarator') {
          const property = literal.properties.find(
            entry => entry.type === 'Property' && !entry.computed && nameOf(entry.key) === name
          )

          if (property?.type === 'Property') return holds(found.module, property.value, depth + 1)
        }

        return holds(module, node.object, depth + 1)
      }

      case 'CallExpression':
        return holdsCall(module, node, depth)
      case 'YieldExpression':
        return node.argument !== null && holds(module, node.argument, depth + 1)
      case 'TemplateLiteral':
        return node.expressions.some(expression => holds(module, expression, depth + 1))
      case 'TaggedTemplateExpression':
        return node.quasi.expressions.some(expression => holds(module, expression, depth + 1))
      case 'BinaryExpression':
        return node.operator === '+' && (holds(module, node.left, depth + 1) || holds(module, node.right, depth + 1))
      case 'LogicalExpression':
        return holds(module, node.left, depth + 1) || holds(module, node.right, depth + 1)
      case 'ConditionalExpression':
        return holds(module, node.consequent, depth + 1) || holds(module, node.alternate, depth + 1)
      case 'ArrayExpression':
        return node.elements.some(
          element =>
            element !== null && holds(module, element.type === 'SpreadElement' ? element.argument : element, depth + 1)
        )
      case 'SequenceExpression': {
        const last = node.expressions.at(-1)

        return last !== undefined && holds(module, last, depth + 1)
      }

      case 'AssignmentExpression':
        return holds(module, node.right, depth + 1)
      default:
        return false
    }
  }

  const handOn = (module: SourceModule, handler: Node | undefined, index: number) => {
    const fn = functionOf(module, handler)

    if (fn === undefined) return false

    const known = parameters.get(fn) ?? new Set<number>()

    if (known.has(index)) return false
    parameters.set(fn, known.add(index))

    return true
  }

  /** Marks what words flow into from `node`; whether it marked anything new. */
  const flow = (module: SourceModule, node: Node): boolean => {
    switch (node.type) {
      case 'VariableDeclarator':
        if (node.init === null || declarators.has(node) || !holds(module, node.init)) return false
        declarators.add(node)

        return true
      case 'AssignmentExpression': {
        const found = resolved(module, node.left)

        if (found?.kind !== 'declarator' || declarators.has(found.declarator) || !holds(module, node.right))
          return false
        declarators.add(found.declarator)

        return true
      }

      case 'ReturnStatement': {
        const fn = enclosingFunction(module, node)

        if (fn === undefined || returning.has(fn) || node.argument === null || !holds(module, node.argument))
          return false
        returning.add(fn)

        return true
      }

      case 'ArrowFunctionExpression':
        if (!node.expression || returning.has(node)) return false

        return holds(module, node.body) && returning.add(node).size > 0
      case 'CallExpression':
        return flowCall(module, node)
      default:
        return false
    }
  }

  const flowCall = (module: SourceModule, node: CallExpression) => {
    const { callee } = node
    const args = node.arguments
    let changed = false

    const fn = functionOf(module, callee)

    if (fn !== undefined)
      for (const [index, arg] of args.entries())
        if (arg.type !== 'SpreadElement' && holds(module, arg)) changed = handOn(module, fn, index) || changed

    const pipeline = (held: boolean, operators: readonly Node[]) => {
      let holding = held

      for (const operator of operators) {
        const method = effectCall(module, operator)

        if (holding && method !== undefined && successHandlers.has(method) && operator.type === 'CallExpression')
          changed = handOn(module, operator.arguments[0], 0) || changed

        holding = piped(module, holding, [operator], 0)
      }
    }

    if (callee.type === 'MemberExpression') {
      const method = memberName(callee)

      if (method === 'pipe') pipeline(holds(module, callee.object), args)
      else if (effectCall(module, node) !== undefined && method !== undefined) {
        const [self, handler] = args

        if ((successHandlers.has(method) || method === 'forEach') && self !== undefined && holds(module, self))
          changed = handOn(module, handler, 0) || changed
      } else if (method !== undefined && holds(module, callee.object)) {
        if (elementHandlers.has(method)) changed = handOn(module, args[0], 0) || changed

        if (method === 'reduce') changed = handOn(module, args[0], 1) || changed
      }
    } else if (isPipe(module, callee)) {
      const [first, ...operators] = args

      if (first !== undefined) pipeline(holds(module, first), operators)
    }

    return changed
  }

  for (let changed = true; changed;) {
    changed = false

    for (const [module, all] of nodes) for (const node of all) changed = flow(module, node) || changed
  }

  const testHolds = (module: SourceModule, node: Node): boolean => {
    if (unwrapped.has(node.type)) return childrenOf(node).some(child => testHolds(module, child))

    if (node.type === 'UnaryExpression' && node.operator === '!') return testHolds(module, node.argument)

    if (node.type === 'LogicalExpression') return testHolds(module, node.left) || testHolds(module, node.right)

    return holds(module, node)
  }

  /** The expression that branches on words at `node`, if any. */
  const branchOnWords = (module: SourceModule, node: Node): Node | undefined => {
    switch (node.type) {
      case 'BinaryExpression':
        return comparisons.has(node.operator) && (holds(module, node.left) || holds(module, node.right))
          ? node
          : undefined
      case 'SwitchStatement':
        return holds(module, node.discriminant) ||
          node.cases.some(entry => entry.test !== null && holds(module, entry.test))
          ? node
          : undefined
      case 'IfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'ConditionalExpression':
        return testHolds(module, node.test) ? node.test : undefined
      case 'ForStatement':
        return node.test !== null && testHolds(module, node.test) ? node.test : undefined
      case 'MemberExpression':
        return node.computed && memberName(node) === undefined && holds(module, node.property) ? node : undefined
      case 'CallExpression': {
        const method = memberName(node.callee)

        if (method === undefined || node.callee.type !== 'MemberExpression') return undefined

        return (testedBy.has(method) && holds(module, node.callee.object)) ||
          (lookingUp.has(method) && node.arguments.some(arg => arg.type !== 'SpreadElement' && holds(module, arg)))
          ? node
          : undefined
      }

      default:
        return undefined
    }
  }

  return [...nodes].flatMap(([module, all]) =>
    all
      .flatMap(node => {
        const branch = branchOnWords(module, node)

        return branch === undefined ? [] : [branch]
      })
      .sort((one, other) => one.start - other.start)
      .map(node => ({ at: located(module, node), comparison: textOf(module, node) }))
  )
}
