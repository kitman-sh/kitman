import {
  anyFailure,
  endsFailing,
  goesOn as goesOnLabel,
  type LoopOutline,
  type OutlineEnd,
  type OutlineNode,
  type OutlinePath
} from '@kitman/core/loop-outline'
import * as Predicate from 'effect/Predicate'
import type {
  Argument,
  CallExpression,
  Class,
  Expression,
  Node,
  ObjectExpression,
  Statement,
  VariableDeclarator
} from 'oxc-parser'
import {
  childrenOf,
  enclosingFunction,
  located,
  lookup,
  patternNames,
  textOf,
  type Binding,
  type FunctionLike,
  type ModuleGraph,
  type SourceModule,
  type Target
} from './graph'
import { lentSteps, sdkForms, type LentStep, type SdkStep } from './lent'
import { sdkSteps as generatedSdkSteps } from './sdk-steps.generated'

/** The arguments a function was called with, where they were written, and the frame its own code closes over. */
type Frame = {
  readonly fn: FunctionLike | undefined
  readonly args: readonly Argument[]
  readonly caller: Place | undefined
  readonly parent: Frame | undefined
}

/** A module, and the frame its code is read in. */
type Place = { readonly module: SourceModule; readonly frame: Frame }

const moduleFrame: Frame = { fn: undefined, args: [], caller: undefined, parent: undefined }

/** What an expression is, as far as reading it can tell. */
type Value =
  | { readonly kind: 'node'; readonly node: Node; readonly place: Place }
  | { readonly kind: 'fn'; readonly fn: FunctionLike; readonly place: Place }
  /** An SDK export other than a Step it defines with `step`; `module` is the SDK's, for its members when `name` is `*`. */
  | { readonly kind: 'sdk'; readonly name: string; readonly module?: SourceModule | undefined }
  | { readonly kind: 'external'; readonly specifier: string; readonly path: readonly string[] }
  | { readonly kind: 'namespace'; readonly module: SourceModule }
  | {
      readonly kind: 'defined'
      readonly call: CallExpression
      readonly place: Place
      readonly name: string
      readonly names: readonly string[]
    }
  /** A Step the SDK defines, known from the reader's own index of them, for an SDK whose source does not say. */
  | { readonly kind: 'indexed'; readonly name: string; readonly step: SdkStep }
  | { readonly kind: 'agent'; readonly role: string | undefined }
  | { readonly kind: 'class'; readonly node: Class; readonly module: SourceModule }
  | { readonly kind: 'service' }
  | { readonly kind: 'unknown' }

const unknown: Value = { kind: 'unknown' }

/** A value a `return` can give, for naming an end. */
type Result = (
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'object'; readonly node: ObjectExpression; readonly place: Place }
  | { readonly kind: 'tag'; readonly tag: string }
  | { readonly kind: 'empty' }
) & {
  /** A check of the name that held it, such as `'passed' in ready`, may have ruled it out. */
  readonly checked?: true
}

type Results = { readonly values: readonly Result[]; readonly unknown: boolean }

/** The code gives no value here: it fails, or never ends. */
const noResults: Results = { values: [], unknown: false }

const emptyResults: Results = { values: [{ kind: 'empty' }], unknown: false }

const unknownResults: Results = { values: [], unknown: true }

const union = (all: readonly Results[]): Results => ({
  values: all.flatMap(results => results.values),
  unknown: all.some(results => results.unknown)
})

const isEmpty = (result: Result) => result.kind === 'empty'

const notEmpty = (results: Results): Results => ({
  ...results,
  values: results.values.filter(result => !isEmpty(result))
})

const checked = (results: Results): Results => ({
  ...results,
  values: results.values.map(result => ({ ...result, checked: true }))
})

/** How a walk reads the code it is in. */
type Walk = {
  readonly place: Place
  /** A `return` here ends the Loop, or the defined Step. */
  readonly ends: boolean
  /** A `return` here gives the Effect whose own ends, or whose result, end the Loop. */
  readonly endsByEffect: boolean
  /** A `return` here gives an Effect its caller runs. */
  readonly returnsYielded: boolean
  /** The next `Effect.gen` reached is `run`'s own. */
  readonly top: boolean
  /** Set once `run`'s own `Effect.gen` is read. */
  readonly reached: { value: boolean }
  readonly stack: readonly FunctionLike[]
}

const maxDepth = 40

const maxPatterns = 16

const maxInlined = 24

const effectMethods = {
  repeats: new Set(['repeat', 'retry', 'repeatOrElse', 'retryOrElse', 'schedule']),
  catches: new Set(['catch', 'catchAll', 'catchCause', 'catchAllCause', 'catchIf', 'catchSome', 'orElse']),
  /** Run their callback on a failure, which then goes on failing. */
  taps: new Set(['tapError', 'tapErrorTag', 'tapErrorCause']),
  /** Take a failure as a value, or drop it. */
  takes: new Set(['either', 'exit', 'ignore', 'ignoreCause', 'isFailure', 'isSuccess', 'option', 'result']),
  /** Run `onFailure` or `onSuccess`, as it went. */
  matches: new Set(['match', 'matchCause', 'matchCauseEager', 'matchEager']),
  /** The same, with what those give run too. */
  effectMatches: new Set(['matchEffect', 'matchCauseEffect', 'matchCauseEffectEager']),
  /** Give what the Effect before them gives, when they go on from it. */
  keeps: new Set([
    'annotateLogs',
    'annotateSpans',
    'delay',
    'ensuring',
    'interruptible',
    'mapError',
    'mapErrorCause',
    'onError',
    'onExit',
    'onInterrupt',
    'orDie',
    'provide',
    'provideContext',
    'provideService',
    'provideServiceEffect',
    'retry',
    'scoped',
    'tap',
    'tapCause',
    'tapDefect',
    'tapError',
    'tapErrorCause',
    'tapErrorTag',
    'timeout',
    'uninterruptible',
    'withLogSpan',
    'withSpan'
  ]),
  chains: new Set(['flatMap', 'andThen', 'tap', 'zipRight']),
  thunks: new Set(['suspend', 'sync', 'promise', 'tryPromise', 'try'])
}

const arrayMethods = new Set(['map', 'flatMap', 'forEach'])

const totalCatches = new Set(['catch', 'catchAll', 'catchCause', 'catchAllCause', 'orElse'])

/** `node` with each list of nodes it holds mapped by `map`, but not a defined Step's own outline. */
const mapChildren = (node: OutlineNode, map: (nodes: readonly OutlineNode[]) => OutlineNode[]): OutlineNode => {
  switch (node.kind) {
    case 'branch':
      return {
        ...node,
        ...(node.nodes === undefined ? undefined : { nodes: map(node.nodes) }),
        paths: node.paths.map(path => ({ ...path, nodes: map(path.nodes) }))
      }
    case 'all':
    case 'first':
      return copiedFirst(node, { ...node, paths: node.paths.map(path => ({ ...path, nodes: map(path.nodes) })) })
    case 'repeat':
    case 'many':
    case 'phase':
      return { ...node, nodes: map(node.nodes) }
    default:
      return node
  }
}

const childLists = (node: OutlineNode): readonly (readonly OutlineNode[])[] => {
  switch (node.kind) {
    case 'branch':
      return [node.nodes ?? [], ...node.paths.map(path => path.nodes)]
    case 'all':
    case 'first':
      return node.paths.map(path => path.nodes)
    case 'repeat':
    case 'many':
    case 'phase':
      return [node.nodes]
    default:
      return []
  }
}

const calledFirst = new WeakMap<OutlineNode, CallExpression>()

const copiedFirst = (node: OutlineNode, copy: OutlineNode) => {
  const call = calledFirst.get(node)

  if (call !== undefined) calledFirst.set(copy, call)

  return copy
}

const hasEnd = (nodes: readonly OutlineNode[]): boolean =>
  nodes.some(node => (node.kind === 'end' && node.caught !== true) || childLists(node).some(hasEnd))

/** The names, as a `first`'s `as`, given a result in `node`. */
const namesGiven = (node: OutlineNode): string[] => [
  ...(node.kind === 'first' ? (node.as ?? []) : []),
  ...childLists(node).flatMap(list => list.flatMap(namesGiven))
]

const holdsEnd = (node: OutlineNode, which: (end: OutlineEnd) => boolean): boolean =>
  node.kind === 'end' ? which(node) : childLists(node).some(list => list.some(inner => holdsEnd(inner, which)))

const isFunction = (node: Node): node is FunctionLike =>
  node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration'

/** `node` without the TypeScript and parentheses around it. */
const unwrap = (node: Node): Node => {
  let at = node

  while (
    at.type === 'TSAsExpression' ||
    at.type === 'TSSatisfiesExpression' ||
    at.type === 'TSNonNullExpression' ||
    at.type === 'TSTypeAssertion' ||
    at.type === 'TSInstantiationExpression' ||
    at.type === 'ParenthesizedExpression' ||
    at.type === 'ChainExpression'
  )
    at = at.expression

  return at
}

const stringLiteral = (node: Node | undefined) => {
  const at = node === undefined ? undefined : unwrap(node)

  if (at?.type === 'Literal' && Predicate.isString(at.value)) return at.value

  return at?.type === 'TemplateLiteral' && at.expressions.length === 0
    ? (at.quasis[0]?.value.cooked ?? undefined)
    : undefined
}

const keyName = (key: Node, computed: boolean) => {
  if (!computed && key.type === 'Identifier') return key.name

  return stringLiteral(key)
}

/** A static member's name, `a.b` or `a['b']`. */
const memberName = (node: Node) =>
  node.type === 'MemberExpression'
    ? node.computed
      ? stringLiteral(node.property)
      : node.property.type === 'Identifier'
        ? node.property.name
        : undefined
    : undefined

/** The functions `return` from: an arrow's expression, or each `return` in its body but those of nested functions. */
const returnsOf = (() => {
  const cache = new WeakMap<FunctionLike, readonly Node[]>()

  return (fn: FunctionLike): readonly Node[] => {
    const known = cache.get(fn)

    if (known !== undefined) return known
    const body = fn.body

    if (body === null) return []

    if (body.type !== 'BlockStatement') return [body]
    const found: Node[] = []
    const pending: Node[] = [body]

    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      if (node.type === 'ReturnStatement' && node.argument !== null) found.push(node.argument)

      for (const child of childrenOf(node)) if (!isFunction(child)) pending.push(child)
    }

    const ordered = found.toSorted((a, b) => a.start - b.start)

    cache.set(fn, ordered)

    return ordered
  }
})()

/** `read`, which reads only a node's own code, kept for each node. */
const cached = <Key extends Node>(read: (node: Key) => boolean) => {
  const known = new WeakMap<Key, boolean>()

  return (node: Key) => {
    const found = known.get(node) ?? read(node)

    known.set(node, found)

    return found
  }
}

/** Whether `fn` has a `return` of its own with no value. */
const returnsNothing = cached((fn: FunctionLike) => {
  const pending: Node[] = fn.body === null ? [] : [fn.body]

  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.type === 'ReturnStatement' && node.argument === null) return true

    for (const child of childrenOf(node)) if (!isFunction(child)) pending.push(child)
  }

  return false
})

/** Whether a `return` in `node`, of the function around it, can leave that function. */
const returnsIn = cached((node: Node) => {
  const pending: Node[] = [node]

  for (let found = pending.pop(); found !== undefined; found = pending.pop()) {
    if (found.type === 'ReturnStatement') return true

    for (const child of childrenOf(found)) if (!isFunction(child)) pending.push(child)
  }

  return false
})

/**
 * `nodes` with each Step, call and failing end among them, nested ones too, marked as one a `return` before it may
 * leave first.
 */
const afterReturn = (nodes: readonly OutlineNode[]): OutlineNode[] =>
  nodes.map((node): OutlineNode => {
    const paths = (of: readonly OutlinePath[]) => of.map(path => ({ ...path, nodes: afterReturn(path.nodes) }))

    switch (node.kind) {
      case 'step':
      case 'call':
        return { ...node, afterReturn: true }
      case 'end':
        return endsFailing(node) ? { ...node, afterReturn: true } : node
      case 'branch':
        return {
          ...node,
          ...(node.nodes === undefined ? undefined : { nodes: afterReturn(node.nodes) }),
          paths: paths(node.paths)
        }
      case 'all':
      case 'first':
        return { ...node, paths: paths(node.paths) }
      case 'repeat':
      case 'many':
      case 'phase':
        return { ...node, nodes: afterReturn(node.nodes) }
      case 'runtime':
        return node
    }
  })

const isLoop = (node: Node) =>
  node.type === 'WhileStatement' ||
  node.type === 'DoWhileStatement' ||
  node.type === 'ForStatement' ||
  node.type === 'ForOfStatement' ||
  node.type === 'ForInStatement'

/** Whether a `break` in `node`, the body of a loop or a `switch`, leaves it. */
const breaksOut = (node: Node): boolean => {
  if (node.type === 'BreakStatement') return true

  if (isFunction(node)) return false

  const inner = node.type === 'SwitchStatement' || isLoop(node)

  return childrenOf(node).some(child => (inner ? breaksFurther(child) : breaksOut(child)))
}

/** Whether a labelled `break` in `node`, the body of an inner loop or `switch`, can leave the outer one. */
const breaksFurther = (node: Node): boolean =>
  node.type === 'BreakStatement' ? node.label !== null : !isFunction(node) && childrenOf(node).some(breaksFurther)

/** Whether a member read gives nothing, rather than failing, when what it reads from is nothing: `a?.b`, `a?.b.c`. */
const isOptional = (node: Node): boolean => {
  if (node.type === 'MemberExpression') return node.optional || isOptional(node.object)

  if (node.type === 'CallExpression') return node.optional || isOptional(node.callee)

  return node.type === 'TSNonNullExpression' && isOptional(node.expression)
}

/** Whether a statement in `node` leaves the code around it, as a check that returns early does. */
const leaves = cached((node: Node) => leavesBy(node, true, true))

/** `leaves`, with whether an unlabelled `break` or `continue` there still leaves the code around it. */
const leavesBy = (node: Node, breaks: boolean, continues: boolean): boolean => {
  if (isFunction(node)) return false

  if (node.type === 'ReturnStatement' || node.type === 'ThrowStatement') return true

  if (node.type === 'BreakStatement') return breaks || node.label !== null

  if (node.type === 'ContinueStatement') return continues || node.label !== null
  const loop = isLoop(node)

  return childrenOf(node).some(child =>
    leavesBy(child, breaks && !loop && node.type !== 'SwitchStatement', continues && !loop)
  )
}

/** Whether `test` reads `binding`, itself or through a name made from it. */
const reads = (module: SourceModule, test: Node, binding: Binding, seen = new Set<Binding>()): boolean => {
  if (test.type === 'Identifier') {
    const found = lookup(module, test.name, test)

    if (found === binding) return true

    if (found?.kind !== 'declarator' || found.declarator.init === null || seen.has(found)) return false

    if (found.declarator.init.type === 'YieldExpression') return false
    seen.add(found)

    return reads(module, found.declarator.init, binding, seen)
  }

  if (test.type === 'MemberExpression' && !test.computed) return reads(module, test.object, binding, seen)

  return childrenOf(test).some(child => reads(module, child, binding, seen))
}

/**
 * Whether the code checked the name `node` reads, or reads a member of, before getting to it: a condition it is under, or
 * one before it that can return early.
 */
const readsChecked = (module: SourceModule, node: Node): boolean => {
  let name = unwrap(node)

  while (name.type === 'MemberExpression') name = unwrap(name.object)

  const binding = name.type === 'Identifier' ? lookup(module, name.name, name) : undefined

  if (binding === undefined) return false
  const tests = (test: Node | null) => test !== null && reads(module, test, binding)

  const leftBefore = (statements: readonly Node[], at: Node) =>
    statements
      .slice(0, Math.max(statements.indexOf(at), 0))
      .some(
        statement =>
          (statement.type === 'IfStatement' && tests(statement.test) && leaves(statement)) ||
          (statement.type === 'SwitchStatement' && tests(statement.discriminant) && leaves(statement))
      )

  let at = node

  for (let parent = module.parents.get(at); parent !== undefined; parent = module.parents.get(at)) {
    switch (parent.type) {
      case 'IfStatement':
      case 'ConditionalExpression':
      case 'WhileStatement':
      case 'ForStatement':
        if (at !== parent.test && tests(parent.test)) return true
        break
      case 'LogicalExpression':
        if (at === parent.right && tests(parent.left)) return true
        break
      case 'SwitchStatement':
        if (at !== parent.discriminant && tests(parent.discriminant)) return true
        break
      case 'SwitchCase':
        if (leftBefore(parent.consequent, at) || (at !== parent.test && tests(parent.test))) return true
        break
      case 'BlockStatement':
      case 'Program':
        if (leftBefore(parent.body, at)) return true
        break
      default:
        break
    }

    at = parent
  }

  return false
}

const dedupe = (values: readonly string[]) => [...new Set(values)]

const sdkNames = new Set<string>([...lentSteps.keys(), ...Object.values(sdkForms)])

/**
 * The Loops one Kit's config lists, by id; `kit` and `version` are its package's, `at` where its `loops` is written and
 * `extendsAt` where its `extends` is, or its config when it has none.
 */
export type KitOutlines = {
  readonly kit: string | undefined
  readonly version: string | undefined
  readonly at: string
  readonly extendsAt: string
  /** Its `extends` names a Kit the reader cannot follow, such as one a call gives. */
  readonly extendsUnread: boolean
  readonly loops: ReadonlyMap<string, LoopOutline>
}

/**
 * Reads the Loops of a module graph into outlines, without running any of their code; `sdkSteps` gives the Steps the SDK
 * defines when the SDK the graph holds is a bundle.
 */
export const outlineReader = (
  graph: ModuleGraph,
  sdkSteps: ReadonlyMap<string, SdkStep> = new Map(Object.entries(generatedSdkSteps))
) => {
  /** Each tap's end, with the tags of its failure that handlers after it catch. */
  const tapEnds = new WeakMap<OutlineNode, Set<string>>()
  /** The outline of the Effect piped into a helper function's first parameter. */
  const pipedEffects = new WeakMap<Frame, { readonly nodes: OutlineNode[]; readonly ending: boolean; used: boolean }>()
  const defined = new WeakMap<CallExpression, LoopOutline>()
  const definingNow = new Set<CallExpression>()
  const endingNow = new Set<FunctionLike>()

  const checkedNames = new WeakMap<Node, boolean>()

  const isChecked = (module: SourceModule, node: Node) => {
    const found = checkedNames.get(node) ?? readsChecked(module, node)

    checkedNames.set(node, found)

    return found
  }

  const moduleAt = (path: string) => graph.modules.get(path)

  const frameOf = (frame: Frame | undefined, fn: FunctionLike) => {
    for (let at = frame; at !== undefined; at = at.parent) if (at.fn === fn) return at

    return undefined
  }

  /** The frame to read `node`'s code in: the one of its function that `frame` is inside, else that function unbound. */
  const frameFor = (module: SourceModule, node: Node, frame: Frame): Frame => {
    const fn = enclosingFunction(module, node)

    if (fn === undefined) return moduleFrame

    return frameOf(frame, fn) ?? { fn, args: [], caller: undefined, parent: undefined }
  }

  const callFrame = (fn: Extract<Value, { kind: 'fn' }>, call: CallExpression, caller: Place): Frame => ({
    fn: fn.fn,
    args: call.arguments,
    caller,
    parent: fn.place.frame
  })

  const unboundFrame = (fn: Extract<Value, { kind: 'fn' }>): Frame => ({
    fn: fn.fn,
    args: [],
    caller: undefined,
    parent: fn.place.frame
  })

  const assignmentsOf = (module: SourceModule, declarator: VariableDeclarator) => {
    if (module.assignments === undefined) {
      const assignments = new WeakMap<VariableDeclarator, Expression[]>()
      const pending: Node[] = [module.program]

      for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
        if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left.type === 'Identifier') {
          const binding = lookup(module, node.left.name, node)

          if (binding?.kind === 'declarator')
            assignments.set(binding.declarator, [...(assignments.get(binding.declarator) ?? []), node.right])
        }

        pending.push(...childrenOf(node))
      }

      module.assignments = assignments
    }

    return (module.assignments.get(declarator) ?? []).toSorted((a, b) => a.start - b.start)
  }

  const onlyYielded = new WeakMap<SourceModule, WeakSet<VariableDeclarator>>()

  /** Whether `declarator` binds an Effect only ever yielded, as `yield* v` or `yield* v.pipe(…)`, so it is read there. */
  const readWhereYielded = (module: SourceModule, declarator: VariableDeclarator) => {
    let found = onlyYielded.get(module)

    if (found === undefined) {
      const uses = new Map<VariableDeclarator, boolean>()
      const pending: Node[] = [module.program]
      const above = (node: Node | undefined) => (node === undefined ? undefined : module.parents.get(node))

      for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
        pending.push(...childrenOf(node))

        if (node.type !== 'Identifier') continue
        const parent = above(node)
        const call = above(parent)
        const yielded = above(call)

        const namesOnly =
          (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) ||
          (parent?.type === 'Property' && parent.key === node && !parent.computed && !parent.shorthand)

        if (!namesOnly) {
          const binding = lookup(module, node.name, node)

          if (binding?.kind === 'declarator' && binding.declarator.id !== node) {
            const isYield = (at: Node | undefined, argument: Node | undefined) =>
              at?.type === 'YieldExpression' && at.delegate && at.argument === argument

            const piped =
              parent?.type === 'MemberExpression' &&
              parent.object === node &&
              memberName(parent) === 'pipe' &&
              call?.type === 'CallExpression' &&
              call.callee === parent &&
              isYield(yielded, call)

            uses.set(binding.declarator, (uses.get(binding.declarator) ?? true) && (isYield(parent, node) || piped))
          }
        }
      }

      found = new WeakSet()

      for (const [bound, yieldedOnly] of uses) {
        const init = bound.init === null ? undefined : unwrap(bound.init)

        if (yieldedOnly && init !== undefined && init.type === 'CallExpression' && bound.id.type === 'Identifier')
          found.add(bound)
      }

      onlyYielded.set(module, found)
    }

    return found.has(declarator)
  }

  const readingNow = new Set<VariableDeclarator>()

  /** The module-level declarator an export binds, in the module that declares it. */
  const exportedDeclarator = (
    module: SourceModule,
    name: string,
    depth: number
  ): { module: SourceModule; declarator: VariableDeclarator } | undefined => {
    if (depth > maxDepth) return undefined
    const entry = module.exports.get(name)

    if (entry === undefined) {
      for (const target of module.stars) {
        const found = target.kind === 'file' ? importedDeclarator(target, name, depth + 1) : undefined

        if (found !== undefined) return found
      }

      return undefined
    }

    switch (entry.kind) {
      case 'local': {
        const binding = lookup(module, entry.name, module.program)

        if (binding?.kind === 'declarator') return { module: binding.module, declarator: binding.declarator }

        return binding?.kind === 'import' ? importedDeclarator(binding.target, binding.imported, depth + 1) : undefined
      }

      case 'reexport':
        return importedDeclarator(entry.target, entry.imported, depth + 1)
      default:
        return undefined
    }
  }

  const importedDeclarator = (target: Target, imported: string, depth: number) => {
    const module = target.kind === 'file' && imported !== '*' ? moduleAt(target.path) : undefined

    return module === undefined ? undefined : exportedDeclarator(module, imported, depth)
  }

  const declaratorOf = (binding: Binding | undefined) =>
    binding?.kind === 'declarator' ? { module: binding.module, declarator: binding.declarator } : undefined

  /** The Effect a yielded name holds, read where it is yielded: one bound at module level, imported, or only yielded. */
  const yieldedName = (identifier: Node, walk: Walk): OutlineNode[] => {
    if (identifier.type !== 'Identifier') return []
    const binding = lookup(walk.place.module, identifier.name, identifier)

    if (binding?.kind === 'param') {
      if (binding.index === 0 && binding.path.length === 0) {
        const bound = frameOf(walk.place.frame, binding.fn)
        const piped = bound === undefined ? undefined : pipedEffects.get(bound)

        if (piped !== undefined) {
          piped.used = true

          if (piped.ending) walk.reached.value = true

          return piped.nodes
        }
      }

      const arg = binding.path.length === 0 ? argumentOf(binding, walk.place.frame) : undefined
      const passed = arg === undefined ? undefined : unwrap(arg.node)

      return arg !== undefined && passed?.type === 'Identifier'
        ? yieldedName(passed, { ...walk, place: arg.place })
        : []
    }

    const bound =
      binding?.kind === 'import' ? importedDeclarator(binding.target, binding.imported, 0) : declaratorOf(binding)

    if (bound === undefined || bound.declarator.init === null || readingNow.has(bound.declarator)) return []
    const { module, declarator } = bound
    const atModule = enclosingFunction(module, declarator) === undefined

    if (!atModule && !readWhereYielded(module, declarator)) return []

    if (atModule && assignmentsOf(module, declarator).length > 0)
      return [
        { kind: 'runtime', label: textOf(walk.place.module, identifier), at: located(walk.place.module, identifier) }
      ]
    readingNow.add(declarator)

    try {
      return walkExpression(
        declarator.init,
        { ...walk, place: { module, frame: atModule ? moduleFrame : frameFor(module, declarator, walk.place.frame) } },
        true
      )
    } finally {
      readingNow.delete(declarator)
    }
  }

  /** An SDK export: one it defines with `step` is read, or else known from `sdkSteps`, and any other by its name. */
  const sdkExport = (module: SourceModule | undefined, name: string, depth: number): Value => {
    if (name === '*') return { kind: 'sdk', name, module }

    if (sdkNames.has(name)) return { kind: 'sdk', name }
    const value = module === undefined ? unknown : resolveExport(module, name, depth)

    if (value.kind === 'defined') return value
    const indexed = sdkSteps.get(name)

    return indexed === undefined ? { kind: 'sdk', name } : { kind: 'indexed', name, step: indexed }
  }

  const sdkModule = (target: Extract<Target, { kind: 'sdk' }>) =>
    target.path === undefined ? undefined : moduleAt(target.path)

  const resolveExport = (module: SourceModule, name: string, depth: number): Value => {
    if (depth > maxDepth) return unknown

    if (module.sdk && sdkNames.has(name)) return { kind: 'sdk', name }
    const entry = module.exports.get(name)

    if (entry === undefined) {
      for (const target of module.stars) {
        if (target.kind === 'sdk') return sdkExport(sdkModule(target), name, depth + 1)

        if (target.kind !== 'file') continue
        const starred = moduleAt(target.path)
        const value = starred === undefined ? unknown : resolveExport(starred, name, depth + 1)

        if (value.kind !== 'unknown') return value
      }

      return unknown
    }

    switch (entry.kind) {
      case 'local': {
        const binding = lookup(module, entry.name, module.program)

        return binding === undefined ? unknown : valueOfBinding(binding, { module, frame: moduleFrame }, depth + 1)
      }

      case 'default':
        if (entry.node.type === 'FunctionDeclaration')
          return { kind: 'fn', fn: entry.node, place: { module, frame: moduleFrame } }

        if (entry.node.type === 'ClassDeclaration') return { kind: 'class', node: entry.node, module }

        return resolveValue(entry.node, { module, frame: moduleFrame }, depth + 1)
      case 'reexport':
        return importedValue(entry.target, entry.imported, depth + 1)
    }
  }

  const importedValue = (target: Target, imported: string, depth: number): Value => {
    if (target.kind === 'sdk') return sdkExport(sdkModule(target), imported, depth)

    if (target.kind === 'external')
      return { kind: 'external', specifier: target.specifier, path: imported === '*' ? [] : [imported] }
    const module = moduleAt(target.path)

    if (module === undefined) return unknown

    return imported === '*' ? { kind: 'namespace', module } : resolveExport(module, imported, depth)
  }

  /** The argument a parameter was given, read where it was written, or its default; unknown if spread or not called. */
  const argumentOf = (binding: Extract<Binding, { kind: 'param' }>, frame: Frame) => {
    const bound = frameOf(frame, binding.fn)

    if (bound?.caller === undefined) return undefined
    const spread = bound.args.slice(0, binding.index + 1).some(arg => arg.type === 'SpreadElement')

    if (spread) return undefined
    const arg = bound.args[binding.index]

    if (arg !== undefined) return { node: arg, place: bound.caller }

    return binding.fallback === undefined
      ? undefined
      : { node: binding.fallback, place: { module: binding.module, frame: bound } }
  }

  const valueOfBinding = (binding: Binding, place: Place, depth: number): Value => {
    switch (binding.kind) {
      case 'import':
        return importedValue(binding.target, binding.imported, depth)
      case 'declarator':
        return binding.declarator.init === null
          ? unknown
          : resolveValue(
              binding.declarator.init,
              { module: binding.module, frame: frameFor(binding.module, binding.declarator, place.frame) },
              depth + 1
            )
      case 'function':
        return {
          kind: 'fn',
          fn: binding.node,
          place: { module: binding.module, frame: frameFor(binding.module, binding.node, place.frame) }
        }
      case 'class':
        return { kind: 'class', node: binding.node, module: binding.module }
      case 'param': {
        const arg = argumentOf(binding, place.frame)

        if (arg === undefined) return unknown
        let value = resolveValue(arg.node, arg.place, depth + 1)

        for (const key of binding.path) value = memberOf(value, key, depth + 1)

        return value
      }

      default:
        return unknown
    }
  }

  /** The property `key` of an object literal, the last one written winning, through spreads too. */
  const propertyOf = (value: Value, key: string, depth: number): { node: Node; place: Place } | undefined => {
    if (value.kind !== 'node' || depth > maxDepth) return undefined
    const object = unwrap(value.node)

    if (object.type !== 'ObjectExpression') return undefined

    for (const property of object.properties.toReversed()) {
      if (property.type === 'SpreadElement') {
        const found = propertyOf(resolveValue(property.argument, value.place, depth + 1), key, depth + 1)

        if (found !== undefined) return found
        continue
      }

      if (keyName(property.key, property.computed) === key) return { node: property.value, place: value.place }
    }

    return undefined
  }

  const memberOf = (value: Value, key: string, depth: number): Value => {
    switch (value.kind) {
      case 'sdk':
        return value.name === '*' ? sdkExport(value.module, key, depth + 1) : { kind: 'service' }
      case 'external':
        return { ...value, path: [...value.path, key] }
      case 'namespace':
        return resolveExport(value.module, key, depth + 1)
      case 'service':
        return { kind: 'service' }
      case 'node': {
        const found = propertyOf(value, key, depth)

        return found === undefined ? unknown : resolveValue(found.node, found.place, depth + 1)
      }

      default:
        return unknown
    }
  }

  /** What `node` is: the function, SDK export, Step or object it names, following names, members and simple calls. */
  const resolveValue = (raw: Node, place: Place, depth = 0): Value => {
    if (depth > maxDepth) return unknown
    const node = unwrap(raw)

    switch (node.type) {
      case 'Identifier': {
        if (node.name === 'undefined') return { kind: 'node', node, place }
        const binding = lookup(place.module, node.name, node)

        return binding === undefined ? unknown : valueOfBinding(binding, place, depth)
      }

      case 'MemberExpression': {
        const key = memberName(node)

        return key === undefined ? unknown : memberOf(resolveValue(node.object, place, depth + 1), key, depth)
      }

      case 'CallExpression': {
        const callee = resolveValue(node.callee, place, depth + 1)

        switch (callee.kind) {
          case 'sdk': {
            const first = node.arguments[0]

            if (callee.name === sdkForms.agent) return { kind: 'agent', role: literalName(first, place) }

            if (callee.name === sdkForms.step)
              return {
                kind: 'defined',
                call: node,
                place,
                name: literalName(first, place) ?? (first === undefined ? '${…}' : textOf(place.module, first)),
                names: namesOf(first, place)
              }

            if ((callee.name === sdkForms.defineLoop || callee.name === sdkForms.defineKit) && first !== undefined)
              return resolveValue(first, place, depth + 1)

            return { kind: 'service' }
          }

          case 'external':
            return { ...callee, path: [...callee.path, '()'] }
          case 'fn': {
            const frame = callFrame(callee, node, place)

            for (const returned of returnsOf(callee.fn)) {
              const value = resolveValue(returned, { module: callee.place.module, frame }, depth + 1)

              if (value.kind !== 'unknown') return value
            }

            return unknown
          }

          default:
            return unknown
        }
      }

      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
        return { kind: 'fn', fn: node, place }
      case 'ClassExpression':
        return { kind: 'class', node, module: place.module }
      case 'YieldExpression': {
        if (!node.delegate || node.argument === null) return unknown
        const yielded = resolveValue(node.argument, place, depth + 1)

        return yielded.kind === 'class' || (yielded.kind === 'sdk' && !lentSteps.has(yielded.name))
          ? { kind: 'service' }
          : unknown
      }

      default:
        return { kind: 'node', node, place }
    }
  }

  /** The expressions a name can hold: its initialiser and what is assigned to it, or the argument a parameter got. */
  const definitionsOf = (identifier: Node, place: Place, depth: number): { node: Node; place: Place }[] | undefined => {
    if (identifier.type !== 'Identifier') return undefined
    const binding = lookup(place.module, identifier.name, identifier)

    switch (binding?.kind) {
      case 'declarator': {
        const at = { module: binding.module, frame: frameFor(binding.module, binding.declarator, place.frame) }

        return [
          ...(binding.declarator.init === null ? [] : [{ node: binding.declarator.init, place: at }]),
          ...assignmentsOf(binding.module, binding.declarator).map(node => ({
            node,
            place: { module: binding.module, frame: frameFor(binding.module, node, place.frame) }
          }))
        ]
      }

      case 'param': {
        const arg = argumentOf(binding, place.frame)

        if (arg === undefined) return undefined

        if (binding.path.length === 0) return [arg]
        let found: { node: Node; place: Place } | undefined = arg

        for (const key of binding.path)
          found =
            found === undefined
              ? undefined
              : propertyOf(resolveValue(found.node, found.place, depth + 1), key, depth + 1)

        return found === undefined ? undefined : [found]
      }

      case 'import': {
        const value = valueOfBinding(binding, place, depth + 1)

        return value.kind === 'node' ? [{ node: value.node, place: value.place }] : undefined
      }

      default:
        return undefined
    }
  }

  /** The strings `node` can be, as written: `${round}` stays a pattern where the reader cannot tell its value. */
  const patternsOf = (raw: Node, place: Place, depth = 0): string[] | undefined => {
    if (depth > maxDepth) return undefined
    const node = unwrap(raw)
    const literal = stringLiteral(node)

    if (literal !== undefined) return [literal]
    const asWritten = (part: Node) => [`\${${textOf(place.module, part)}}`]
    const orRaw = (part: Node) => patternsOf(part, place, depth + 1) ?? asWritten(part)

    /** Too many names to list are one pattern, as written. */
    const capped = (names: readonly string[]) => {
      const distinct = dedupe(names)

      return distinct.length > maxPatterns ? asWritten(node) : distinct
    }

    switch (node.type) {
      case 'TemplateLiteral': {
        let combined = [node.quasis[0]?.value.raw ?? '']

        node.expressions.forEach((part, index) => {
          const parts = orRaw(part)
          const tail = node.quasis[index + 1]?.value.raw ?? ''
          const chosen = combined.length * parts.length > maxPatterns ? asWritten(part) : parts

          combined = combined.flatMap(head => chosen.map(middle => `${head}${middle}${tail}`))
        })

        return combined
      }

      case 'ConditionalExpression':
        return capped([...orRaw(node.consequent), ...orRaw(node.alternate)])
      case 'LogicalExpression':
        return node.operator === '&&'
          ? patternsOf(node.right, place, depth + 1)
          : capped([...orRaw(node.left), ...orRaw(node.right)])
      case 'BinaryExpression': {
        if (node.operator !== '+') return undefined
        const left = patternsOf(node.left, place, depth + 1)
        const right = patternsOf(node.right, place, depth + 1)

        if (left === undefined && right === undefined) return undefined

        return capped(
          (left ?? orRaw(node.left)).flatMap(head => (right ?? orRaw(node.right)).map(tail => `${head}${tail}`))
        )
      }

      case 'Identifier': {
        const definitions = definitionsOf(node, place, depth)

        if (definitions === undefined || definitions.length === 0) return undefined
        const all = definitions.map(definition => patternsOf(definition.node, definition.place, depth + 1))

        return all.some(patterns => patterns === undefined)
          ? undefined
          : capped(all.flatMap(patterns => patterns ?? []))
      }

      case 'CallExpression': {
        const callee = resolveValue(node.callee, place, depth + 1)

        if (callee.kind !== 'fn') return undefined
        const frame = callFrame(callee, node, place)

        const all = returnsOf(callee.fn).map(returned =>
          patternsOf(returned, { module: callee.place.module, frame }, depth + 1)
        )

        return all.length === 0 || all.some(patterns => patterns === undefined)
          ? undefined
          : capped(all.flatMap(patterns => patterns ?? []))
      }

      default:
        return undefined
    }
  }

  /** A Step's name, or each it can have, as written. */
  const namesOf = (node: Node | undefined, place: Place) =>
    node === undefined ? ['${…}'] : (patternsOf(node, place) ?? [`\${${textOf(place.module, node)}}`])

  /** A literal name with no part left to run time, such as an agent role or a Loop id. */
  const literalName = (node: Node | undefined, place: Place) => {
    const names = node === undefined ? undefined : patternsOf(node, place)

    return names?.length === 1 && names[0] !== undefined && !names[0].includes('${') ? names[0] : undefined
  }

  const classTag = (node: Class) => {
    for (let at: Node | null | undefined = node.superClass; at?.type === 'CallExpression'; at = unwrap(at.callee)) {
      const tag = stringLiteral(at.arguments[0])

      if (tag !== undefined) return tag
    }

    return node.id?.name
  }

  /** The tag a `new` failure is made with. */
  const tagOf = (node: Node, place: Place) => {
    const at = unwrap(node)

    if (at.type !== 'NewExpression') return undefined
    const made = resolveValue(at.callee, place)

    if (made.kind === 'class') return classTag(made.node)

    if (made.kind === 'sdk') return made.name

    if (made.kind === 'external') return made.path.at(-1)

    return textOf(place.module, at.callee)
  }

  /** Whether running `node` can go on past it, rather than returning, failing or never ending. */
  const goesOn = (node: Node | null, place: Place, depth: number): boolean => {
    switch (node?.type) {
      case 'ReturnStatement':
      case 'ThrowStatement':
      case 'ContinueStatement':
        return false
      case 'BlockStatement':
        return node.body.toReversed().every(statement => goesOn(statement, place, depth))
      case 'IfStatement':
        return node.alternate === null || goesOn(node.consequent, place, depth) || goesOn(node.alternate, place, depth)
      // ponytail: a `switch` with no default is taken to be exhaustive.
      case 'SwitchStatement':
        return (
          node.cases.length === 0 ||
          node.cases.some(branch => branch.consequent.some(breaksOut)) ||
          !node.cases.at(-1)?.consequent.some(statement => !goesOn(statement, place, depth))
        )
      case 'TryStatement':
        return (
          (node.finalizer === null || goesOn(node.finalizer, place, depth)) &&
          (goesOn(node.block, place, depth) || (node.handler !== null && goesOn(node.handler.body, place, depth)))
        )
      case 'WhileStatement':
      case 'DoWhileStatement':
        return !(node.test.type === 'Literal' && node.test.value === true) || breaksOut(node.body)
      case 'ForStatement':
        return node.test !== null || breaksOut(node.body)
      case 'ExpressionStatement': {
        if (node.expression.type !== 'YieldExpression') return true
        const { values, unknown: unresolved } = resultsOf(node.expression, place, depth + 1)

        return unresolved || values.length > 0
      }

      default:
        return true
    }
  }

  /** The Effect a `phase` call runs, whose result is the call's. */
  const phasedBy = (value: Value, call: CallExpression) =>
    value.kind === 'sdk' && value.name === sdkForms.phase ? call.arguments[1] : undefined

  /** What calling `fn` can give: each `return`, and nothing when it can end without one. */
  const returnedResults = (
    fn: FunctionLike,
    place: Place,
    depth: number,
    seen: ReadonlySet<Node> = new Set()
  ): Results => {
    const returned = union(returnsOf(fn).map(node => resultsOf(node, place, depth + 1, seen)))

    return returnsNothing(fn) || endsWithout(fn, place, depth) ? union([returned, emptyResults]) : returned
  }

  /** Whether `fn` can end without a `return`, as one that calls itself is taken to while it is read. */
  const endsWithout = (fn: FunctionLike, place: Place, depth: number) => {
    if (fn.body?.type !== 'BlockStatement') return false

    if (endingNow.has(fn)) return true
    endingNow.add(fn)
    const ends = goesOn(fn.body, place, depth + 1)

    endingNow.delete(fn)

    return ends
  }

  const callbackReturns = (raw: Node | undefined, place: Place, depth: number): Results => {
    if (raw === undefined) return unknownResults
    const callback = resolveValue(raw, place, depth + 1)

    if (callback.kind !== 'fn') return resultsOf(raw, place, depth + 1)

    return returnedResults(callback.fn, { module: callback.place.module, frame: unboundFrame(callback) }, depth)
  }

  const effectResults = (name: string, call: CallExpression, place: Place, depth: number): Results => {
    const [first, second] = call.arguments

    if (name === 'succeed') return first === undefined ? emptyResults : resultsOf(first, place, depth + 1)

    if (name === 'gen') return callbackReturns(call.arguments.at(-1), place, depth)

    if (name === 'fail' || name === 'die' || name === 'dieMessage') return noResults

    if ((name === 'map' || effectMethods.chains.has(name)) && second !== undefined && first !== undefined)
      return callbackReturns(second, place, depth)

    return unknownResults
  }

  const pipeResults = (call: CallExpression, object: Node, place: Place, depth: number): Results => {
    let results = resultsOf(object, place, depth + 1)

    for (const raw of call.arguments) {
      const op = unwrap(raw)

      if (op.type !== 'CallExpression') continue
      const name = effectName(resolveValue(op.callee, place, depth + 1))

      if (name === undefined) continue

      if (name === 'map' || name === 'flatMap' || name === 'andThen')
        results = callbackReturns(op.arguments[0], place, depth)
      else if (name === 'catchTag') results = union([results, callbackReturns(op.arguments.at(-1), place, depth)])
      else if (name === 'catchTags') {
        const handlers = unwrap(op.arguments[0] ?? op)

        if (handlers.type === 'ObjectExpression')
          results = union([
            results,
            ...handlers.properties.map(property =>
              property.type === 'Property' ? callbackReturns(property.value, place, depth) : unknownResults
            )
          ])
      } else if (effectMethods.catches.has(name))
        results = union([results, callbackReturns(op.arguments.at(-1), place, depth)])
    }

    return results
  }

  /** What an Effect the `effect` module exports as a value, such as `Effect.void`, gives. */
  const externalResults = (value: Value): Results => {
    switch (effectName(value)) {
      case 'void':
      case 'undefined':
        return emptyResults
      case 'never':
      case 'interrupt':
        return noResults
      default:
        return unknownResults
    }
  }

  /** What `node` can give: literal strings, object literals and tagged values, or that it cannot tell. */
  const resultsOf = (raw: Node, place: Place, depth = 0, seen: ReadonlySet<Node> = new Set()): Results => {
    if (depth > maxDepth || seen.has(raw)) return unknownResults
    const node = unwrap(raw)
    const next = new Set(seen).add(raw)
    const literal = stringLiteral(node)

    if (literal !== undefined) return { values: [{ kind: 'string', value: literal }], unknown: false }

    switch (node.type) {
      case 'TemplateLiteral':
        return { values: (patternsOf(node, place) ?? []).map(value => ({ kind: 'string', value })), unknown: false }
      case 'Literal':
        return node.raw === 'null' ? emptyResults : unknownResults
      case 'ObjectExpression':
        return { values: [{ kind: 'object', node, place }], unknown: false }
      case 'ConditionalExpression':
        return union([
          resultsOf(node.consequent, place, depth + 1, next),
          resultsOf(node.alternate, place, depth + 1, next)
        ])
      case 'LogicalExpression':
        return node.operator === '&&'
          ? union([emptyResults, resultsOf(node.right, place, depth + 1, next)])
          : union([
              notEmpty(resultsOf(node.left, place, depth + 1, next)),
              resultsOf(node.right, place, depth + 1, next)
            ])
      case 'NewExpression': {
        const tag = tagOf(node, place)

        return tag === undefined ? unknownResults : { values: [{ kind: 'tag', tag }], unknown: false }
      }

      case 'YieldExpression':
        if (node.delegate && node.argument !== null && unwrap(node.argument).type === 'NewExpression') return noResults

        return node.argument === null ? unknownResults : resultsOf(node.argument, place, depth + 1, next)
      case 'AwaitExpression':
        return node.argument === null ? unknownResults : resultsOf(node.argument, place, depth + 1, next)
      case 'Identifier': {
        if (node.name === 'undefined') return emptyResults
        const definitions = definitionsOf(node, place, depth)

        if (definitions === undefined) return unknownResults

        const held = union(definitions.map(definition => resultsOf(definition.node, definition.place, depth + 1, next)))

        return isChecked(place.module, node) ? checked(held) : held
      }

      case 'CallExpression': {
        const callee = unwrap(node.callee)

        if (callee.type === 'MemberExpression' && memberName(callee) === 'pipe')
          return pipeResults(node, callee.object, place, depth)
        const value = resolveValue(callee, place, depth + 1)
        const name = effectName(value)

        if (name !== undefined) return effectResults(name, node, place, depth)
        const phased = phasedBy(value, node)

        if (phased !== undefined) return resultsOf(phased, place, depth + 1, next)

        if (value.kind !== 'fn') return unknownResults
        const frame = callFrame(value, node, place)

        return returnedResults(value.fn, { module: value.place.module, frame }, depth, next)
      }

      case 'MemberExpression': {
        const value = resolveValue(node, place, depth + 1)

        if (value.kind === 'external') return externalResults(value)
        const key = memberName(node)
        const objects = resultsOf(node.object, place, depth + 1, next)

        const read = union([
          { values: [], unknown: objects.unknown },
          ...objects.values.map(object => {
            // Reading a member of it fails, or with `?.` gives nothing.
            if (isEmpty(object)) return isOptional(node) ? { values: [object], unknown: false } : noResults

            if (object.kind !== 'object') return unknownResults

            if (key !== undefined) {
              const found = propertyOf({ kind: 'node', node: object.node, place: object.place }, key, depth + 1)

              return found === undefined ? unknownResults : resultsOf(found.node, found.place, depth + 1, next)
            }

            return union(
              object.node.properties.map(property =>
                property.type === 'Property' ? resultsOf(property.value, object.place, depth + 1, next) : unknownResults
              )
            )
          })
        ])

        return isChecked(place.module, node) ? checked(read) : read
      }

      default:
        return unknownResults
    }
  }

  /** What an expression can hold: the results of `first` calls, ones other names hold, or something else. */
  type Held = {
    readonly calls: ReadonlySet<CallExpression>
    /** Of `calls`, those it holds through no name. */
    readonly direct: ReadonlySet<CallExpression>
    /** The names it holds the others through. */
    readonly names: ReadonlySet<string>
    readonly other: boolean
    /** It holds something else when what those calls are tried in fails. */
    readonly orElse: boolean
    /** It cannot be told. */
    readonly unresolved: boolean
  }

  const holdsNothing: Held = {
    calls: new Set(),
    direct: new Set(),
    names: new Set(),
    other: false,
    orElse: false,
    unresolved: false
  }

  const holdsOther: Held = { ...holdsNothing, other: true }

  const holdsUnresolved: Held = { ...holdsNothing, unresolved: true }

  const holdsAny = (all: readonly Held[]): Held => ({
    calls: new Set(all.flatMap(held => [...held.calls])),
    direct: new Set(all.flatMap(held => [...held.direct])),
    names: new Set(all.flatMap(held => [...held.names])),
    other: all.some(held => held.other),
    orElse: all.some(held => held.orElse),
    unresolved: all.some(held => held.unresolved)
  })

  const holdingNow = new Set<Node>()

  /** `held`, or when what gave it failed, one of `others`. */
  const holdsOrElse = (held: Held, others: readonly Held[]): Held => {
    const all = holdsAny([held, ...others])

    return held.calls.size === 0
      ? all
      : {
          ...all,
          other: held.other,
          unresolved: held.unresolved,
          orElse: all.orElse || others.some(({ other, unresolved }) => other || unresolved)
        }
  }

  const maxHeld = 500

  let heldLeft = 0

  /** What `raw` can hold, as far as reading so much of the code tells. */
  const holding = (raw: Node, place: Place) => {
    heldLeft = maxHeld

    return heldBy(raw, place, 0)
  }

  const holdsWinner = ({ calls, other, unresolved }: Held) => calls.size > 0 && !other && !unresolved

  const bindingName = (name: string, module: SourceModule, node: Node) => `${name}@${located(module, node)}`

  const nameOfBinding = (binding: Extract<Binding, { kind: 'declarator' | 'destructured' }>, name: string) =>
    bindingName(name, binding.module, binding.declarator)

  /** `nodes` with each `first` whose result is all that `value` gives `target` named so. */
  const nameFirsts = (
    nodes: readonly OutlineNode[],
    target: Node,
    value: Node,
    place: Place,
    name = target.type === 'Identifier' ? target.name : ''
  ): OutlineNode[] => {
    const binding = lookup(place.module, name, target)
    const held = holding(value, place)

    if ((binding?.kind !== 'declarator' && binding?.kind !== 'destructured') || !holdsWinner(held)) return [...nodes]
    const as = nameOfBinding(binding, name)

    const named = (inner: readonly OutlineNode[]): OutlineNode[] =>
      inner.map(node => {
        const call = calledFirst.get(node)

        return node.kind === 'first' && call !== undefined && held.direct.has(call)
          ? copiedFirst(node, { ...node, as: dedupe([...(node.as ?? []), as]) })
          : mapChildren(node, named)
      })

    const holdsGiven = (node: OutlineNode) =>
      holdsNamed(node, as) || [...held.names].some(name => holdsNamed(node, name))

    const given = (node: OutlineNode): readonly string[] => {
      if (node.kind !== 'branch' || !holdsGiven(node)) return []

      if (node.nodes !== undefined) return [...held.names, ...(held.direct.size > 0 ? [as] : [])]

      return held.names.has(as) ? [] : [as]
    }

    return named(nodes).map(node => {
      const names = given(node)

      return names.length === 0 || node.kind !== 'branch'
        ? node
        : { ...node, gives: dedupe([...(node.gives ?? []), ...names]) }
    })
  }

  const holdsNamed = (node: OutlineNode, as: string): boolean =>
    (node.kind === 'first' && node.as?.includes(as) === true) ||
    childLists(node).some(list => list.some(inner => holdsNamed(inner, as)))

  /** The names, as `nameFirsts` gives them, that each round of a loop with `body` declares, or writes before all else. */
  const boundEachRound = (body: Node, module: SourceModule): string[] => {
    const found: string[] = []
    const pending: Node[] = [body]

    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      if (node.type === 'VariableDeclarator')
        for (const { name } of patternNames(node.id)) found.push(bindingName(name, module, node))

      for (const child of childrenOf(node)) if (!isFunction(child)) pending.push(child)
    }

    for (const statement of body.type === 'BlockStatement' ? body.body : [body]) {
      const written = statement.type === 'ExpressionStatement' ? unwrap(statement.expression) : undefined

      if (written?.type !== 'AssignmentExpression' || written.left.type !== 'Identifier') continue
      const binding = lookup(module, written.left.name, written.left)

      if (binding?.kind === 'declarator') found.push(nameOfBinding(binding, written.left.name))
    }

    return found
  }

  /** What each name whose `_tag` `conditions` test holds there, as `tested` of a branch. */
  const testedIn = (conditions: readonly Node[], place: Place) => {
    const tested = new Map<string, Held>()
    const pending = [...conditions]

    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      const object = node.type === 'MemberExpression' && memberName(node) === '_tag' ? unwrap(node.object) : undefined
      const isTag = node.type === 'Identifier' && node.name === '_tag'
      const subject = object?.type === 'Identifier' ? object : isTag ? node : undefined

      if (subject?.type === 'Identifier') {
        const held = holding(subject, place)
        const before = tested.get(subject.name)

        tested.set(subject.name, before === undefined ? held : holdsAny([before, held]))
      }

      for (const child of childrenOf(node))
        if (node.type !== 'MemberExpression' || node.computed || child !== node.property) pending.push(child)
    }

    const read = [...tested].filter(([, { unresolved }]) => !unresolved)

    const orElse = read.flatMap(([name, held]) => (held.orElse && holdsWinner(held) ? [name] : []))

    return read.length === 0
      ? undefined
      : {
          tested: Object.fromEntries(read.map(([name, held]) => [name, holdsWinner(held) ? [...held.names] : []])),
          ...(orElse.length === 0 ? undefined : { orElse })
        }
  }

  const heldBy = (raw: Node, place: Place, depth: number): Held => {
    heldLeft -= 1

    if (depth > maxDepth || heldLeft < 0) return holdsOther
    const node = unwrap(raw)

    switch (node.type) {
      case 'YieldExpression':
      case 'AwaitExpression':
        return node.argument === null || unwrap(node.argument).type === 'NewExpression'
          ? holdsNothing
          : heldByRunning(heldBy(node.argument, place, depth + 1))
      case 'Literal':
        return holdsNothing
      case 'ConditionalExpression':
        return holdsAny([heldBy(node.consequent, place, depth + 1), heldBy(node.alternate, place, depth + 1)])
      case 'LogicalExpression':
        return node.operator === '&&'
          ? heldBy(node.right, place, depth + 1)
          : holdsOrElse(heldBy(node.left, place, depth + 1), [heldBy(node.right, place, depth + 1)])
      case 'ObjectExpression': {
        const tagged = node.properties.findLast(
          property =>
            property.type === 'SpreadElement' || [undefined, '_tag'].includes(keyName(property.key, property.computed))
        )

        return tagged?.type === 'SpreadElement' ? heldBy(tagged.argument, place, depth + 1) : holdsOther
      }

      case 'AssignmentExpression':
        return node.operator === '=' ? heldBy(node.right, place, depth + 1) : holdsOther
      case 'Identifier':
        return node.name === 'undefined' ? holdsNothing : heldByName(node, place, depth + 1)
      case 'MemberExpression':
        return ['void', 'undefined', 'never'].includes(effectName(resolveValue(node, place)) ?? '')
          ? holdsNothing
          : holdsOther
      case 'CallExpression':
        return heldByCall(node, place, depth)
      default:
        return holdsOther
    }
  }

  const heldByRunning = (held: Held): Held => ({ ...held, direct: held.calls })

  const heldByCall = (call: CallExpression, place: Place, depth: number): Held => {
    const callee = unwrap(call.callee)
    const [first] = call.arguments

    if (callee.type === 'MemberExpression' && memberName(callee) === 'pipe')
      return call.arguments.reduce<Held>(
        (held, raw) => {
          const op = unwrap(raw)
          const isCall = op.type === 'CallExpression'
          const name = effectName(resolveValue(isCall ? op.callee : op, place))

          return heldThrough(held, name, isCall ? op.arguments : [], place, depth)
        },
        heldBy(callee.object, place, depth + 1)
      )

    const value = resolveValue(callee, place)

    if (value.kind === 'sdk' && value.name === sdkForms.first)
      return { ...holdsNothing, calls: new Set([call]), direct: new Set([call]) }

    const phased = phasedBy(value, call)

    if (phased !== undefined) return heldBy(phased, place, depth + 1)

    if (value.kind === 'fn')
      return heldByReturns(value.fn, { module: value.place.module, frame: callFrame(value, call, place) }, depth)
    const name = effectName(value)

    if (name === 'gen') return heldByCallback(call.arguments.at(-1), place, depth)

    if (name === 'suspend' || name === 'sync') return heldByCallback(first, place, depth)

    if (name === 'fail' || name === 'die') return holdsNothing

    if (name === 'succeed') return first === undefined ? holdsNothing : heldBy(first, place, depth + 1)

    return first === undefined
      ? holdsOther
      : heldThrough(heldBy(first, place, depth + 1), name, call.arguments.slice(1), place, depth)
  }

  /** What the Effect method `name` gives of what the Effect before it holds. */
  const heldThrough = (
    held: Held,
    name: string | undefined,
    args: readonly Node[],
    place: Place,
    depth: number
  ): Held => {
    if (name === undefined) return holdsOther

    if (effectMethods.keeps.has(name)) return held

    if (name === 'catchTags') {
      const handlers = args[0] === undefined ? undefined : unwrap(args[0])

      return handlers?.type === 'ObjectExpression'
        ? holdsOrElse(
            held,
            handlers.properties.map(property =>
              property.type === 'Property' ? heldByCallback(property.value, place, depth) : holdsOther
            )
          )
        : holdsOther
    }

    if (name === 'catchTag' || name === 'orElseSucceed' || effectMethods.catches.has(name))
      return holdsOrElse(held, [heldByCallback(args.at(-1), place, depth)])

    if (effectMethods.matches.has(name) || effectMethods.effectMatches.has(name)) {
      const options = args[0] === undefined ? unknown : resolveValue(args[0], place)
      const onSuccess = propertyOf(options, 'onSuccess', 0)
      const onFailure = propertyOf(options, 'onFailure', 0)

      return onSuccess === undefined || onFailure === undefined
        ? holdsOther
        : holdsOrElse(heldByCallback(onSuccess.node, onSuccess.place, depth, held), [
            heldByCallback(onFailure.node, onFailure.place, depth)
          ])
    }

    if (name === 'as') return args[0] === undefined ? holdsOther : heldBy(args[0], place, depth + 1)

    if (name === 'asVoid') return holdsNothing

    return ['map', 'flatMap', 'andThen', 'zipRight'].includes(name)
      ? heldByCallback(args[0], place, depth, held)
      : holdsOther
  }

  /** What the first parameter of each callback being read holds. */
  const givenTo = new Map<FunctionLike, Held>()

  const heldByCallback = (raw: Node | undefined, place: Place, depth: number, given?: Held): Held => {
    if (raw === undefined) return holdsOther
    const callback = resolveValue(raw, place)

    if (callback.kind !== 'fn')
      return given !== undefined && effectName(callback) === 'succeed' ? given : heldBy(raw, place, depth + 1)

    if (given === undefined || givenTo.has(callback.fn))
      return heldByReturns(callback.fn, { module: callback.place.module, frame: unboundFrame(callback) }, depth)
    givenTo.set(callback.fn, given)
    const held = heldByReturns(callback.fn, { module: callback.place.module, frame: unboundFrame(callback) }, depth)

    givenTo.delete(callback.fn)

    return held
  }

  /** What calling `fn` gives; the names it is held by in there mean nothing outside. */
  const heldByReturns = (fn: FunctionLike, place: Place, depth: number): Held => {
    if (holdingNow.has(fn)) return holdsOther
    holdingNow.add(fn)
    const held = holdsAny(returnsOf(fn).map(node => heldBy(node, place, depth + 1)))

    holdingNow.delete(fn)

    return { ...held, direct: held.calls, names: new Set() }
  }

  const heldByName = (identifier: Extract<Node, { type: 'Identifier' }>, place: Place, depth: number): Held => {
    const binding = lookup(place.module, identifier.name, identifier)

    switch (binding?.kind) {
      case 'declarator':
      case 'destructured': {
        if (binding.kind === 'destructured' && binding.path.join('.') !== '_tag') return holdsUnresolved

        if (holdingNow.has(identifier)) return holdsNothing
        holdingNow.add(identifier)

        const reaching = writesReaching(binding, identifier).map(write => {
          const { value, first } = write

          const heldThere = () => {
            if (value === undefined) return holdsOther

            if (value === null) return first ? holdsNothing : holdsOther
            const at = { module: binding.module, frame: frameFor(binding.module, value, place.frame) }
            const held = heldBy(value, at, depth + 1)

            return first || held.calls.size > 0 ? held : holdsOther
          }

          return { write, held: heldThere() }
        })

        holdingNow.delete(identifier)
        const settling = reaching.filter(({ held }) => held.calls.size > 0)

        /** Whether it is written only as the code that gave it a `first`'s result failed. */
        const isCaught = ({ write, held }: (typeof reaching)[number]) => {
          const around = held.calls.size > 0 ? [] : ancestorsOf(binding.module, write.node)
          const clause = around.find(at => at.type === 'CatchClause')
          const statement = clause === undefined ? undefined : around[around.indexOf(clause) + 1]

          return (
            statement?.type === 'TryStatement' &&
            settling.every(
              ({ write: { node } }) => statement.block.start <= node.start && node.end <= statement.block.end
            )
          )
        }

        const held = holdsOrElse(
          holdsAny(reaching.filter(other => !isCaught(other)).map(other => other.held)),
          reaching.filter(isCaught).map(other => other.held)
        )

        return {
          ...held,
          direct: new Set(),
          names: new Set([...held.names, ...(held.direct.size > 0 ? [nameOfBinding(binding, identifier.name)] : [])])
        }
      }

      case 'param': {
        if (frameOf(place.frame, binding.fn)?.caller === undefined) {
          const given = binding.index === 0 && binding.path.length === 0 ? givenTo.get(binding.fn) : undefined

          return given === undefined || writesOf(binding).length > 0 ? holdsUnresolved : given
        }

        const arg =
          binding.path.length === 0 && writesOf(binding).length === 0 ? argumentOf(binding, place.frame) : undefined

        const given = arg === undefined ? undefined : unwrap(arg.node)

        if (arg === undefined || given === undefined) return holdsOther

        return given.type === 'Identifier' ? heldBy(given, arg.place, depth + 1) : holdsUnresolved
      }

      case undefined:
        return holdsUnresolved
      default:
        return holdsOther
    }
  }

  /** A place a name is given a value: undefined when it cannot be told which, null when it has none yet. */
  type Write = { readonly node: Node; readonly value: Node | null | undefined; readonly replaces: boolean }

  const writes = new WeakMap<SourceModule, ReadonlyMap<Binding, readonly Write[]>>()

  const withWrittenMembers = new WeakSet<Binding>()

  const memberRoot = (target: Node) => {
    let at = unwrap(target)

    if (at.type !== 'MemberExpression') return undefined

    while (at.type === 'MemberExpression') at = unwrap(at.object)

    return at.type === 'Identifier' ? at : undefined
  }

  const writesOf = (binding: Exclude<Binding, { kind: 'other' }>): readonly Write[] => {
    const { module } = binding
    const known = writes.get(module)

    if (known !== undefined) return known.get(binding) ?? []
    const found = new Map<Binding, Write[]>()

    const add = (target: Node, write: Write) => {
      const object = memberRoot(target)

      if (object !== undefined) {
        const changed = lookup(module, object.name, object)

        if (changed !== undefined) withWrittenMembers.add(changed)
      }

      for (const { name } of patternNames(target)) {
        const written = lookup(module, name, target)

        if (written !== undefined) found.set(written, [...(found.get(written) ?? []), write])
      }
    }

    const pending: Node[] = [module.program]

    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      if (node.type === 'AssignmentExpression')
        add(node.left, {
          node,
          value: node.left.type === 'Identifier' && node.operator === '=' ? node.right : undefined,
          replaces: node.operator === '='
        })
      else if (node.type === 'UpdateExpression') add(node.argument, { node, value: undefined, replaces: true })
      else if (
        (node.type === 'ForOfStatement' || node.type === 'ForInStatement') &&
        node.left.type !== 'VariableDeclaration'
      )
        add(node.left, { node: node.left, value: undefined, replaces: false })

      pending.push(...childrenOf(node))
    }

    for (const written of found.values()) written.sort((a, b) => a.node.start - b.node.start)
    writes.set(module, found)

    return found.get(binding) ?? []
  }

  const ancestorsOf = (module: SourceModule, node: Node) => {
    const found: Node[] = []

    for (let at = module.parents.get(node); at !== undefined; at = module.parents.get(at)) found.push(at)

    return found
  }

  /** The writes of `binding` whose value it can still have at `read`; `first` is the one before any other there. */
  const writesReaching = (
    binding: Extract<Binding, { kind: 'declarator' | 'destructured' }>,
    read: Node
  ): readonly (Write & { readonly first: boolean })[] => {
    const { module, declarator } = binding
    const around = ancestorsOf(module, read)
    const fn = enclosingFunction(module, read)
    const declared: Write = { node: declarator, value: declarator.init, replaces: true }
    const all = [declared, ...writesOf(binding)]
    const isBefore = ({ node }: Write) => node.end <= read.start
    const isHere = ({ node }: Write) => enclosingFunction(module, node) === fn

    /** Whether the code is never at `read` without having been there. */
    const surelyRan = ({ node }: Write) => {
      const statement = ancestorsOf(module, node).find(
        at => at.type !== 'ExpressionStatement' && at.type !== 'VariableDeclaration'
      )

      return statement !== undefined && around.includes(statement)
    }

    const latest = all.findLast(write => write.replaces && isBefore(write) && isHere(write) && surelyRan(write))

    if (latest === undefined) return all.map(write => ({ ...write, first: write === declared }))

    /** Whether they are on two sides of one branch. */
    const isBeside = ({ node }: Write) => {
      const other = new Set(ancestorsOf(module, node))
      const branch = around.find(at => other.has(at))

      if (branch?.type !== 'IfStatement' && branch?.type !== 'ConditionalExpression') return false
      const sides = [branch.consequent, branch.alternate].filter(side => side !== null)
      const sideOf = (at: Node) => sides.find(side => side.start <= at.start && at.end <= side.end)

      return sideOf(node) !== sideOf(read) && sideOf(node) !== undefined && sideOf(read) !== undefined
    }

    const roundsAfter = around.filter(at => isLoop(at) && at.start > latest.node.start)

    return all.flatMap(write => {
      const isBetween = write.node.start >= latest.node.end && isBefore(write) && !isBeside(write)

      const isReached =
        write === latest ||
        (write !== declared && !isHere(write)) ||
        isBetween ||
        roundsAfter.some(loop => loop.start <= write.node.start && write.node.end <= loop.end)

      return isReached ? [{ ...write, first: write === latest }] : []
    })
  }

  type Statuses = { readonly statuses: readonly string[]; readonly unknown: boolean }

  const statusesOfObject = (object: Extract<Result, { kind: 'object' }>, depth: number): Statuses | undefined => {
    let provider: (() => Statuses) | undefined

    for (const property of object.node.properties) {
      if (property.type === 'SpreadElement') {
        const spread = statusesOf(resultsOf(property.argument, object.place, depth + 1), depth + 1)

        if (spread.statuses.length > 0 || spread.unknown) provider = () => spread
        continue
      }

      const key = keyName(property.key, property.computed)

      if (key === 'status' || key === '_tag') {
        const value = property.value

        provider = () => {
          const results = resultsOf(value, object.place, depth + 1)

          return {
            statuses: results.values.flatMap(result => (result.kind === 'string' ? [result.value] : [])),
            unknown:
              results.unknown || results.values.some(result => result.kind !== 'string' && result.checked !== true)
          }
        }
      }
    }

    return provider?.()
  }

  const statusesOf = (results: Results, depth = 0): Statuses => {
    const statuses: string[] = []
    let unresolved = results.unknown
    let unnamed = false

    for (const result of results.values) {
      if (result.kind === 'tag') {
        statuses.push(result.tag)
        continue
      }

      const found = result.kind === 'object' ? statusesOfObject(result, depth) : undefined

      if (found === undefined) {
        unnamed ||= result.checked !== true
        continue
      }

      statuses.push(...found.statuses)
      unresolved ||= found.unknown
    }

    return { statuses: dedupe(statuses), unknown: unresolved || (unnamed && statuses.length > 0) }
  }

  const endOf = (node: Node | null, place: Place, at: string): OutlineNode =>
    node === null ? { kind: 'end', at } : endOfResults(resultsOf(node, place), at)

  const endOfResults = (results: Results, at: string): OutlineNode => {
    const { statuses, unknown: unresolved } = statusesOf(results)

    return {
      kind: 'end',
      ...(statuses.length === 0 ? undefined : { statuses }),
      ...(unresolved ? { runtime: true } : undefined),
      at
    }
  }

  /** The name of the `effect` module's `Effect` export `value` is, such as `gen`. */
  const effectName = (value: Value) => {
    if (value.kind !== 'external') return undefined

    if (value.specifier === 'effect/Effect' && value.path.length === 1) return value.path[0]

    return value.specifier === 'effect' && value.path.length === 2 && value.path[0] === 'Effect'
      ? value.path[1]
      : undefined
  }

  const inner = (walk: Walk): Walk => (walk.top ? { ...walk, top: false } : walk)

  const failureEnd = (made: Node, walk: Walk): OutlineNode[] => {
    const at = unwrap(made)
    const tag = tagOf(at, walk.place)
    const args = at.type === 'NewExpression' ? walkArguments(at.arguments, walk) : []

    return [
      ...args,
      { kind: 'end', ...(tag === undefined ? { fails: true } : { failure: tag }), at: located(walk.place.module, at) }
    ]
  }

  const walkArguments = (args: readonly Node[], walk: Walk): OutlineNode[] =>
    args.flatMap(arg => (isFunction(unwrap(arg)) ? [] : walkExpression(arg, inner(walk), false)))

  /** A function the reader stops at: one it is already inside, or one nested too deep. */
  const unread = (fn: Extract<Value, { kind: 'fn' }>, walk: Walk): OutlineNode => ({
    kind: 'runtime',
    label: walk.stack.includes(fn.fn) ? 'the same code again, by recursion' : 'code nested too deep to read',
    at: located(fn.place.module, fn.fn)
  })

  const yieldsPhase = (returned: Node, place: Place) => {
    const at = unwrap(returned)
    const call = at.type === 'YieldExpression' && at.argument !== null ? unwrap(at.argument) : at

    return call.type === 'CallExpression' && phasedBy(resolveValue(call.callee, place), call) !== undefined
  }

  /** An Effect that ends the Loop: an `Effect.gen` read for its own ends, else ended by what it gives. */
  const endingEffect = (returned: Node, walk: Walk, at: string): OutlineNode[] => {
    const reached = { value: false }
    const nodes = walkExpression(returned, { ...walk, endsByEffect: false, top: true, reached }, true)
    const last = nodes.at(-1)

    if (reached.value || (last?.kind === 'end' && endsFailing(last))) return nodes

    return [...nodes, endOf(returned, walk.place, at)]
  }

  /** A function whose results end the Loop: each Effect it returns, wherever its `return` is, ends it. */
  const endingFunction = (fn: Extract<Value, { kind: 'fn' }>, frame: Frame, walk: Walk): OutlineNode[] => {
    if (walk.stack.includes(fn.fn) || walk.stack.length > maxInlined) return [unread(fn, walk)]
    const place = { module: fn.place.module, frame }
    const body = fn.fn.body

    const within: Walk = {
      ...walk,
      place,
      ends: false,
      endsByEffect: true,
      returnsYielded: true,
      top: false,
      stack: [...walk.stack, fn.fn]
    }

    if (body === null) return []

    return body.type === 'BlockStatement'
      ? walkStatements(body.body, within)
      : endingEffect(body, within, located(place.module, body))
  }

  const walkFunction = (
    fn: Extract<Value, { kind: 'fn' }>,
    frame: Frame,
    walk: Walk,
    options: { readonly ends: boolean; readonly yielded: boolean; readonly top?: boolean }
  ): OutlineNode[] => {
    if (walk.stack.includes(fn.fn) || walk.stack.length > maxInlined) return [unread(fn, walk)]
    const place = { module: fn.place.module, frame }
    const body = fn.fn.body

    const within: Walk = {
      ...walk,
      place,
      ends: options.ends,
      endsByEffect: false,
      returnsYielded: !fn.fn.generator && options.yielded,
      top: options.top ?? false,
      stack: [...walk.stack, fn.fn]
    }

    if (body === null) return []

    if (body.type !== 'BlockStatement') return walkExpression(body, within, options.yielded)
    const nodes = walkStatements(body.body, within)
    const last = body.body.at(-1)

    if (options.ends && last?.type !== 'ReturnStatement' && last?.type !== 'ThrowStatement')
      nodes.push({ kind: 'end', at: located(place.module, { ...body, start: body.end - 1 }) })

    return nodes
  }

  /** A callback's nodes; with `ending`, what it gives ends the Loop. */
  const walkCallback = (raw: Node | undefined, walk: Walk, yielded: boolean, ending = false): OutlineNode[] => {
    if (raw === undefined) return []
    const callback = resolveValue(raw, walk.place)

    if (callback.kind !== 'fn') return isFunction(unwrap(raw)) ? [] : walkExpression(raw, inner(walk), yielded)

    return ending
      ? endingFunction(callback, unboundFrame(callback), walk)
      : walkFunction(callback, unboundFrame(callback), walk, { ends: false, yielded })
  }

  /** A tap's path: its callback, and then the failure it saw going on. */
  const tapPaths = (name: string, args: readonly Node[], walk: Walk, at: string): OutlinePath[] => {
    const tags = name === 'tapErrorTag' ? literalTags(args) : undefined

    return failurePaths(name === 'tapErrorTag' ? 'catchTag' : 'catch', args, walk, false).map(path => {
      const end: OutlineNode = {
        kind: 'end',
        ...(tags === undefined ? { fails: true } : { failure: tags.join(' | ') }),
        at
      }

      tapEnds.set(end, new Set())

      return { ...path, nodes: [...path.nodes, end] }
    })
  }

  /** The tags a `catchTag` or `tapErrorTag` names, each given or in a list, when every one is a literal. */
  const literalTags = (args: readonly Node[]): readonly string[] | undefined => {
    const tags = args.slice(0, -1).flatMap((arg): (Node | null)[] => {
      const at = unwrap(arg)

      return at.type === 'ArrayExpression' ? at.elements : [at]
    })

    const literals = tags.flatMap(tag => {
      const literal = tag === null ? undefined : stringLiteral(tag)

      return literal === undefined ? [] : [literal]
    })

    return literals.length > 0 && literals.length === tags.length ? literals : undefined
  }

  /** The failures a handler catches: all of them, or those of each literal tag. */
  const caughtBy = (name: string, args: readonly Node[]): 'all' | readonly string[] => {
    if (name === 'catchTag') return literalTags(args) ?? []

    if (name === 'catchTags') {
      const handlers = args[0] === undefined ? undefined : unwrap(args[0])

      return handlers?.type === 'ObjectExpression'
        ? handlers.properties.flatMap(property => {
            const key = property.type === 'Property' ? keyName(property.key, property.computed) : undefined

            return key === undefined ? [] : [key]
          })
        : []
    }

    return totalCatches.has(name) ? 'all' : []
  }

  /** `nodes` with a tap's end marked `caught` once the handlers after it catch every tag it names between them. */
  const markCaughtTaps = (nodes: readonly OutlineNode[], caught: 'all' | readonly string[]): OutlineNode[] =>
    nodes.map(node => {
      const caughtSoFar = tapEnds.get(node)

      if (caughtSoFar === undefined || node.kind !== 'end')
        return mapChildren(node, children => markCaughtTaps(children, caught))

      if (caught !== 'all') for (const tag of caught) caughtSoFar.add(tag)

      const catches =
        caught === 'all' || (node.failure !== undefined && node.failure.split(' | ').every(tag => caughtSoFar.has(tag)))

      return catches ? { ...node, caught: true } : node
    })

  /** Each path a failure handler gives, by the tags it catches; with `ending`, what a handler gives ends the Loop. */
  const failurePaths = (name: string, args: readonly Node[], walk: Walk, ending: boolean): OutlinePath[] => {
    if (name === 'catchTag') {
      const tags = args.slice(0, -1).flatMap((arg): Node[] => {
        const at = unwrap(arg)

        return at.type === 'ArrayExpression'
          ? at.elements.flatMap(element => (element === null ? [] : [element]))
          : [at]
      })

      return [
        {
          label: tags.map(tag => stringLiteral(tag) ?? textOf(walk.place.module, tag)).join(' | '),
          nodes: walkCallback(args.at(-1), walk, true, ending)
        }
      ]
    }

    if (name === 'catchTags') {
      const handlers = args[0] === undefined ? undefined : unwrap(args[0])

      if (handlers?.type !== 'ObjectExpression') return []

      return handlers.properties.flatMap(property =>
        property.type === 'Property'
          ? [
              {
                label: keyName(property.key, property.computed) ?? textOf(walk.place.module, property.key),
                nodes: walkCallback(property.value, walk, true, ending)
              }
            ]
          : []
      )
    }

    return [
      {
        label: name === 'catchIf' || name === 'catchSome' ? 'some failures' : anyFailure,
        nodes: walkCallback(args.at(-1), walk, true, ending)
      }
    ]
  }

  /** The nodes `tried`, with the paths taken when they fail. */
  const failureBranch = (tried: OutlineNode[], paths: OutlinePath[], at: string): OutlineNode[] =>
    tried.length === 0 && paths.every(path => path.nodes.length === 0)
      ? []
      : [{ kind: 'branch', on: 'failure', nodes: tried, paths, at }]

  /** A piped operator that handles a failure or repeats, so it wraps what comes before it. */
  const endsOrWraps = (raw: Node, walk: Walk) => {
    const op = unwrap(raw)
    const isCall = op.type === 'CallExpression'
    const value = resolveValue(isCall ? op.callee : op, walk.place)
    const name = effectName(value)

    if (name !== undefined) return isFailureHandler(name) || isRecovery(name) || effectMethods.repeats.has(name)

    return value.kind === 'fn' && (!isCall || resolveValue(op, walk.place).kind === 'fn')
  }

  const isFailureHandler = (name: string) =>
    name === 'catchTag' || name === 'catchTags' || effectMethods.catches.has(name) || effectMethods.taps.has(name)

  const handled = (
    name: string,
    tried: OutlineNode[],
    args: readonly Node[],
    walk: Walk,
    at: string,
    ending: boolean
  ) =>
    effectMethods.taps.has(name)
      ? failureBranch(tried, tapPaths(name, args, walk, at), at)
      : failureBranch(markCaughtTaps(tried, caughtBy(name, args)), failurePaths(name, args, walk, ending), at)

  const isRecovery = (name: string) =>
    name === 'orElseSucceed' ||
    effectMethods.takes.has(name) ||
    effectMethods.matches.has(name) ||
    effectMethods.effectMatches.has(name)

  /**
   * `nodes` with none of the ends that return, and no part left with nothing in it; each Step, call and failing end after
   * such a return is marked as it may be left first.
   */
  const withoutReturns = (nodes: readonly OutlineNode[]): OutlineNode[] => {
    let returned = false

    return nodes.flatMap((node): OutlineNode[] => {
      const after = returned
      const holdsReturn = holdsEnd(node, end => !endsFailing(end))

      returned ||= holdsReturn

      if (node.kind === 'end' && !endsFailing(node)) return []
      const kept = mapChildren(node, withoutReturns)
      const lists = childLists(kept)

      if (lists.length > 0 && kept.kind !== 'first' && lists.every(list => list.length === 0)) return []

      return after ? afterReturn([kept]) : [kept]
    })
  }

  /**
   * The nodes `tried` in a wrapper that takes what fails out of them as a value, with the callbacks it runs; with
   * `ending`, what it gives ends the Loop.
   */
  const recovered = (
    name: string,
    tried: OutlineNode[],
    args: readonly Node[],
    walk: Walk,
    at: string,
    ending: boolean
  ): OutlineNode[] => {
    const handled = markCaughtTaps(tried, 'all')

    if (name === 'orElseSucceed')
      return failureBranch(handled, [{ label: goesOnLabel, nodes: walkCallback(args[0], walk, false, ending) }], at)

    const options = args[0] === undefined ? unknown : resolveValue(args[0], walk.place)
    const isEffect = effectMethods.effectMatches.has(name)
    const replaced = ending ? withoutReturns(handled) : handled

    if (effectMethods.takes.has(name) || options.kind !== 'node')
      return [
        ...failureBranch(replaced, [{ label: goesOnLabel, nodes: [] }], at),
        ...(ending ? [endOfResults(takenResults(name), at)] : [])
      ]

    const written = (key: 'onFailure' | 'onSuccess') => propertyOf(options, key, 0)

    const callback = (key: 'onFailure' | 'onSuccess'): OutlineNode[] => {
      const found = written(key)
      const within = found === undefined ? walk : { ...walk, place: found.place }
      const nodes = walkCallback(found?.node, within, isEffect, ending)

      return ending && !hasEnd(nodes)
        ? [...nodes, endOfResults(callbackReturns(found?.node, within.place, 0), at)]
        : nodes
    }

    const onSuccess = callback('onSuccess')

    const handsOn =
      ending && onSuccess.every(node => node.kind === 'end' && node.runtime === true && node.statuses === undefined)

    const onFailure = { label: 'onFailure', nodes: callback('onFailure') }
    const successFirst = (written('onSuccess')?.node.start ?? Infinity) < (written('onFailure')?.node.start ?? Infinity)

    if (onSuccess.length === 0 || handsOn) return failureBranch(handsOn ? handled : replaced, [onFailure], at)
    const success = { label: 'onSuccess', on: 'success' as const, nodes: onSuccess }

    return failureBranch(replaced, successFirst ? [success, onFailure] : [onFailure, success], at)
  }

  const takenResults = (name: string) => (name === 'ignore' || name === 'ignoreCause' ? emptyResults : unknownResults)

  /**
   * `nodes` with `extra` run before each of their ends: each success end, or with `all` each end. `replaced`, when
   * given, is the end each success end becomes.
   */
  const beforeEnds = (
    nodes: readonly OutlineNode[],
    extra: readonly OutlineNode[],
    all: boolean,
    replaced?: OutlineNode
  ): OutlineNode[] =>
    nodes.flatMap((node): OutlineNode[] => {
      if (node.kind !== 'end') return [mapChildren(node, children => beforeEnds(children, extra, all, replaced))]

      if (node.caught === true) return [node]

      if (endsFailing(node)) return all ? [...extra, node] : [node]

      return [...extra, replaced ?? node]
    })

  /** The end an operator that replaces `run`'s result gives, when it writes out every status it can give. */
  const replacingEnd = (results: Results, at: string) => {
    const end = endOfResults(results, at)

    return end.kind === 'end' && end.statuses !== undefined && end.runtime !== true ? end : undefined
  }

  const resultReplacers = new Set(['map', 'as', 'flatMap', 'andThen'])

  /** An operator piped after the Effect `run` gives: what it runs comes before each way `prior` ends. */
  const afterRun = (raw: Node, walk: Walk, prior: OutlineNode[]): OutlineNode[] => {
    const extra = walkOperator(raw, walk, [], false)
    const op = unwrap(raw)
    const name = op.type === 'CallExpression' ? effectName(resolveValue(op.callee, walk.place)) : undefined

    const replaced =
      op.type === 'CallExpression' && name !== undefined && resultReplacers.has(name)
        ? replacingEnd(callbackReturns(op.arguments[0], walk.place, 0), located(walk.place.module, op))
        : undefined

    if (extra.length === 0 && replaced === undefined) return prior

    return hasEnd(prior) ? beforeEnds(prior, extra, name === 'ensuring', replaced) : [...prior, ...extra]
  }

  /** Runs a function given to `pipe` with `prior` as its first parameter's outline. */
  const walkPiped = (
    fn: Extract<Value, { kind: 'fn' }>,
    args: readonly Node[],
    prior: OutlineNode[],
    walk: Walk,
    ending: boolean
  ): OutlineNode[] => {
    const argNodes = walkArguments(args, walk)

    if (walk.stack.includes(fn.fn) || walk.stack.length > maxInlined) return [...prior, ...argNodes, unread(fn, walk)]

    const frame = unboundFrame(fn)
    const piped = { nodes: prior, ending, used: false }

    pipedEffects.set(frame, piped)
    const nextWalk = ending ? { ...walk, reached: { value: false } } : walk
    const nodes = walkFunction(fn, frame, nextWalk, { ends: false, yielded: true, top: ending })

    if (ending && nextWalk.reached.value) walk.reached.value = true

    return piped.used ? [...argNodes, ...nodes] : [...prior, ...argNodes, ...nodes]
  }

  /** One operator of a `pipe` after the nodes `prior`; with `ending`, the piped Effect is the one `run` gives. */
  const walkOperator = (raw: Node, walk: Walk, prior: OutlineNode[], ending: boolean): OutlineNode[] => {
    const op = unwrap(raw)

    if (op.type !== 'CallExpression') {
      const value = resolveValue(op, walk.place)
      const name = effectName(value)

      if (name?.startsWith('fork') === true) forks += 1

      if (name !== undefined && effectMethods.takes.has(name))
        return recovered(name, prior, [], walk, located(walk.place.module, op), ending)

      return value.kind === 'fn' ? walkPiped(value, [], prior, walk, ending) : prior
    }

    const callee = resolveValue(op.callee, walk.place)
    const name = effectName(callee)
    const at = located(walk.place.module, op)

    if (name === undefined) {
      const operator = callee.kind === 'fn' ? resolveValue(op, walk.place) : unknown

      return operator.kind === 'fn'
        ? walkPiped(operator, op.arguments, prior, walk, ending)
        : [...prior, ...generic(op, walk)]
    }

    if (name.startsWith('fork')) forks += 1

    if (effectMethods.repeats.has(name))
      return prior.length === 0 ? [] : [{ kind: 'repeat', label: textOf(walk.place.module, op), nodes: prior, at }]

    if (isFailureHandler(name)) return handled(name, prior, op.arguments, walk, at, ending)

    if (isRecovery(name)) return recovered(name, prior, op.arguments, walk, at, ending)

    if (name === 'map') return [...prior, ...walkCallback(op.arguments[0], walk, false)]

    if (effectMethods.chains.has(name)) return [...prior, ...walkCallback(op.arguments[0], walk, true)]

    return [...prior, ...generic(op, walk)]
  }

  /** A call the reader knows nothing of: its arguments, and the callbacks given it, side by side as a branch. */
  const generic = (call: CallExpression, walk: Walk): OutlineNode[] => {
    const callee = unwrap(call.callee)

    const nodes: OutlineNode[] = []

    if (callee.type === 'MemberExpression') nodes.push(...walkExpression(callee.object, inner(walk), false))

    if (callee.type === 'CallExpression') nodes.push(...walkExpression(callee, inner(walk), false))

    const callbacks: OutlinePath[] = []

    for (const raw of call.arguments) {
      const arg = unwrap(raw)

      if (isFunction(arg)) {
        callbacks.push({ label: `#${callbacks.length + 1}`, nodes: walkCallback(arg, walk, false) })
        continue
      }

      if (arg.type === 'ObjectExpression')
        for (const property of arg.properties)
          if (property.type === 'Property' && isFunction(unwrap(property.value)))
            callbacks.push({
              label: keyName(property.key, property.computed) ?? textOf(walk.place.module, property.key),
              nodes: walkCallback(property.value, walk, false)
            })

      nodes.push(...walkExpression(arg, inner(walk), false))
    }

    const reached = callbacks.filter(path => path.nodes.length > 0)
    const method = memberName(callee)
    const at = located(walk.place.module, call)

    if (reached.length === 1 && callee.type === 'MemberExpression' && method !== undefined && arrayMethods.has(method))
      return [
        ...nodes,
        {
          kind: 'many',
          label: `${textOf(walk.place.module, callee.object)}.${method}`,
          nodes: reached[0]?.nodes ?? [],
          at
        }
      ]

    if (reached.length === 1) return [...nodes, ...(reached[0]?.nodes ?? [])]

    return reached.length === 0 ? nodes : [...nodes, { kind: 'branch', paths: reached, at }]
  }

  const definedOutline = (step: Extract<Value, { kind: 'defined' }>, walk: Walk): LoopOutline => {
    const known = defined.get(step.call)

    if (known !== undefined) return known

    if (definingNow.has(step.call)) return []
    definingNow.add(step.call)
    const options = step.call.arguments[1]
    const run = options === undefined ? undefined : propertyOf(resolveValue(options, step.place), 'run', 0)
    const fn = run === undefined ? unknown : resolveValue(run.node, run.place)

    const outline =
      fn.kind === 'fn'
        ? walkFunction(
            fn,
            unboundFrame(fn),
            { ...walk, stack: [], reached: { value: false } },
            { ends: false, yielded: true, top: true }
          )
        : [{ kind: 'runtime' as const, label: `${step.name}'s run`, at: located(step.place.module, step.call) }]

    definingNow.delete(step.call)
    defined.set(step.call, outline)

    return outline
  }

  /** The agent role an agent Step's options name, or that it is picked at run time. */
  const agentOf = (raw: Node | undefined, place: Place): { agent?: string; runtime?: boolean } => {
    const option = raw === undefined ? undefined : propertyOf(resolveValue(raw, place), 'agent', 0)
    const role = option === undefined ? undefined : literalName(option.node, option.place)

    return role === undefined ? { runtime: true } : { agent: role }
  }

  const lentStep = (name: string, lent: LentStep, call: CallExpression, walk: Walk): OutlineNode => ({
    kind: 'step',
    step: name,
    names: namesOf(call.arguments[lent.name], walk.place),
    ...(lent.agent === undefined ? undefined : agentOf(call.arguments[lent.agent], walk.place)),
    at: located(walk.place.module, call)
  })

  const childRun = (call: CallExpression, walk: Walk): OutlineNode => {
    const loop =
      call.arguments[1] === undefined ? undefined : propertyOf(resolveValue(call.arguments[1], walk.place), 'id', 0)

    const id = loop === undefined ? undefined : literalName(loop.node, loop.place)

    return {
      kind: 'call',
      names: namesOf(call.arguments[0], walk.place),
      ...(id === undefined ? { runtime: true } : { loop: id }),
      at: located(walk.place.module, call)
    }
  }

  /** `phase(title, effect)`: what `effect` runs, titled when the source writes the title out. */
  const phaseOf = (call: CallExpression, walk: Walk): OutlineNode[] => {
    const [first, effect] = call.arguments
    const title = first === undefined ? undefined : literalName(first, walk.place)
    const nodes = walkExpression(effect, walk, true)

    return title === undefined ? nodes : [{ kind: 'phase', title, nodes, at: located(walk.place.module, call) }]
  }

  /** `first(name, { approved: …, built: … })`: one path for each entry, labelled with its key. */
  const alternatives = (call: CallExpression, walk: Walk): OutlineNode[] => {
    const [name, entries] = call.arguments
    const resolved = entries === undefined ? undefined : unwrap(entries)

    const paths =
      resolved?.type === 'ObjectExpression'
        ? sideBySide(resolved, walk)
        : entries === undefined
          ? []
          : [{ label: textOf(walk.place.module, entries), nodes: walkExpression(entries, inner(walk), true) }]

    const node: OutlineNode = {
      kind: 'first',
      names: namesOf(name, walk.place),
      paths: paths ?? [],
      at: located(walk.place.module, call)
    }

    calledFirst.set(node, call)

    return [node]
  }

  /** The effects `Effect.all` runs, each a path: an array's by position, an object's by key; none for another value. */
  const sideBySide = (all: Node, walk: Walk): OutlinePath[] | undefined => {
    if (all.type === 'ArrayExpression')
      return all.elements.flatMap((element, index) =>
        element === null ? [] : [{ label: `#${index + 1}`, nodes: walkExpression(element, inner(walk), true) }]
      )

    if (all.type !== 'ObjectExpression') return undefined

    return all.properties.map((property, index) =>
      property.type === 'Property'
        ? {
            label: keyName(property.key, property.computed) ?? `#${index + 1}`,
            nodes: walkExpression(property.value, inner(walk), true)
          }
        : { label: '...', nodes: walkExpression(property.argument, inner(walk), true) }
    )
  }

  /** Whether what `node` names is given once, with no member of it given later. */
  const isConstant = (node: Node, place: Place) => {
    const at = unwrap(node)

    if (at.type !== 'Identifier') return true
    const binding = lookup(place.module, at.name, at)

    return (
      binding === undefined ||
      binding.kind === 'other' ||
      (writesOf(binding).length === 0 && !withWrittenMembers.has(binding))
    )
  }

  /** Whether the `concurrency` that `options` give is known to run one Effect after another, as it does with none. */
  const inSequence = (options: Node | undefined, place: Place) => {
    const sequential = { sequential: true }

    if (options === undefined) return sequential
    const value = isConstant(options, place) ? resolveValue(options, place) : unknown
    const object = value.kind === 'node' ? unwrap(value.node) : undefined

    if (object?.type !== 'ObjectExpression') return undefined
    const concurrency = propertyOf(value, 'concurrency', 0)

    if (concurrency === undefined)
      return object.properties.every(property => property.type === 'Property' && !property.computed)
        ? sequential
        : undefined
    const isGivenOnce = isConstant(concurrency.node, concurrency.place)
    const given = isGivenOnce ? resolveValue(concurrency.node, concurrency.place) : unknown
    const at = given.kind === 'node' ? unwrap(given.node) : undefined

    return at?.type === 'Literal' && at.value === 1 ? sequential : undefined
  }

  /** The forks read so far: what a list's body forks runs on past it. */
  let forks = 0

  /** How a list or paths run whose `nodes` are read, as `order` says unless they fork. */
  const readInOrder = <Read>(order: ReturnType<typeof inSequence>, read: () => Read) => {
    const before = forks
    const nodes = read()

    return { nodes, order: forks === before ? order : undefined }
  }

  /** What an `Effect.all` of `items` runs, the last of them the list of those an array's `map` gives. */
  const allOf = (
    items: readonly OutlineNode[],
    isMapped: boolean,
    label: string,
    order: ReturnType<typeof inSequence>,
    at: string
  ): OutlineNode[] => {
    const last = items.at(-1)

    if (last?.kind === 'many') {
      if (isMapped) return [...items.slice(0, -1), { ...last, label, ...order, at }]

      if (items.length === 1) return [{ ...last, label, at }]
    }

    return last === undefined ? [] : [{ kind: 'many', label, nodes: items, at }]
  }

  const effectCall = (name: string, call: CallExpression, walk: Walk, yielded: boolean): OutlineNode[] => {
    const args = call.arguments
    const [first, second] = args
    const at = located(walk.place.module, call)
    const module = walk.place.module

    if (name === 'gen') {
      const body = args.at(-1)
      const fn = body === undefined ? unknown : resolveValue(body, walk.place)

      if (fn.kind !== 'fn') return []
      const ends = walk.top

      if (ends) walk.reached.value = true

      return walkFunction(fn, unboundFrame(fn), walk, { ends, yielded: false })
    }

    if (name === 'forEach') {
      if (first === undefined) return []
      const items = second === undefined ? [] : walkExpression(first, inner(walk), false)
      const label = second === undefined ? 'Effect.forEach' : `Effect.forEach(${textOf(module, first)})`

      const { nodes: body, order } = readInOrder(
        second === undefined ? undefined : inSequence(args[2], walk.place),
        () => walkCallback(second ?? first, walk, true)
      )

      return body.length === 0 ? items : [...items, { kind: 'many', label, ...order, nodes: body, at }]
    }

    if (name.startsWith('fork')) forks += 1

    if (name === 'all' && first !== undefined) {
      const all = unwrap(first)
      const given = inSequence(second, walk.place)
      const { nodes: paths, order } = readInOrder(given, () => sideBySide(all, walk))

      if (paths !== undefined)
        return paths.every(path => path.nodes.length === 0) ? [] : [{ kind: 'all', ...order, paths, at }]
      const method = all.type === 'CallExpression' ? (memberName(unwrap(all.callee)) ?? '') : ''

      const { nodes: items, order: ofItems } = readInOrder(given, () =>
        walkExpression(first, inner(walk), !arrayMethods.has(method))
      )

      return allOf(items, method === 'map', `Effect.all(${textOf(module, first)})`, ofItems, at)
    }

    if (effectMethods.repeats.has(name) && first !== undefined && second !== undefined) {
      const body = walkExpression(first, walk, true)

      return body.length === 0
        ? []
        : [{ kind: 'repeat', label: `Effect.${name}(${textOf(module, second)})`, nodes: body, at }]
    }

    if (
      ((name === 'catchTag' || name === 'tapErrorTag') && args.length >= 3) ||
      (name !== 'catchTag' && name !== 'tapErrorTag' && isFailureHandler(name) && args.length >= 2)
    ) {
      const reachedBefore = walk.reached.value
      const tried = walkExpression(first, walk, true)
      const ending = walk.top && !reachedBefore && walk.reached.value

      return handled(name, tried, args.slice(1), walk, at, ending)
    }

    if ((name === 'map' || effectMethods.chains.has(name)) && first !== undefined && second !== undefined)
      return [...walkExpression(first, inner(walk), true), ...walkCallback(second, walk, name !== 'map')]

    if (name === 'fail' && first !== undefined)
      return unwrap(first).type === 'NewExpression'
        ? failureEnd(first, walk)
        : [...walkExpression(first, inner(walk), false), { kind: 'end', fails: true, at }]

    if (effectMethods.thunks.has(name)) return walkCallback(first, walk, name === 'suspend' && yielded)

    if (isRecovery(name) && first !== undefined) {
      const reachedBefore = walk.reached.value
      const tried = walkExpression(first, walk, true)
      const ending = walk.top && !reachedBefore && walk.reached.value

      return recovered(name, tried, args.slice(1), inner(walk), at, ending)
    }

    if (name === 'if' && first !== undefined && second !== undefined) {
      const onTrue = propertyOf(resolveValue(second, walk.place), 'onTrue', 0)
      const onFalse = propertyOf(resolveValue(second, walk.place), 'onFalse', 0)

      const paths = [
        { label: textOf(module, first), nodes: onTrue === undefined ? [] : walkCallback(onTrue.node, walk, true) },
        { label: 'else', nodes: onFalse === undefined ? [] : walkCallback(onFalse.node, walk, true) }
      ]

      return [
        ...walkExpression(first, inner(walk), false),
        ...(paths.every(path => path.nodes.length === 0)
          ? []
          : [{ kind: 'branch' as const, ...testedIn([first], walk.place), paths, at }])
      ]
    }

    return generic(call, walk)
  }

  const walkCall = (call: CallExpression, walk: Walk, yielded: boolean): OutlineNode[] => {
    const callee = unwrap(call.callee)
    const place = walk.place

    if (callee.type === 'MemberExpression' && memberName(callee) === 'pipe') {
      const reachedBefore = walk.reached.value
      let nodes = walkExpression(callee.object, walk, yielded)
      const ending = walk.top && !reachedBefore && walk.reached.value

      for (const op of call.arguments)
        nodes =
          ending && !endsOrWraps(op, walk)
            ? afterRun(op, inner(walk), nodes)
            : walkOperator(op, inner(walk), nodes, ending)

      return nodes
    }

    const value = resolveValue(callee, place)

    switch (value.kind) {
      case 'sdk': {
        const lent = lentSteps.get(value.name)

        if (lent !== undefined) return [...walkArguments(call.arguments, walk), lentStep(value.name, lent, call, walk)]

        if (value.name === sdkForms.call) return [...walkArguments(call.arguments, walk), childRun(call, walk)]

        if (value.name === sdkForms.first) return alternatives(call, walk)

        if (value.name === sdkForms.phase) return phaseOf(call, walk)

        if (Object.values<string>(sdkForms).includes(value.name)) return []
        const nodes = generic(call, walk)

        return yielded
          ? [...nodes, { kind: 'runtime', label: textOf(place.module, callee), at: located(place.module, call) }]
          : nodes
      }

      case 'defined':
        return [
          ...walkArguments(call.arguments, walk),
          {
            kind: 'step',
            step: value.name,
            names: value.names,
            defined: true,
            outline: definedOutline(value, walk),
            at: located(place.module, call)
          }
        ]
      case 'indexed':
        return [
          ...walkArguments(call.arguments, walk),
          {
            kind: 'step',
            step: value.name,
            names: value.step.names,
            defined: true,
            outline: value.step.outline,
            at: located(place.module, call)
          }
        ]
      case 'agent':
        return [
          ...walkArguments(call.arguments, walk),
          {
            kind: 'step',
            step: sdkForms.agent,
            names: namesOf(call.arguments[0], place),
            ...(value.role === undefined ? { runtime: true } : { agent: value.role }),
            at: located(place.module, call)
          }
        ]
      case 'external': {
        const name = effectName(value)

        return name === undefined ? generic(call, walk) : effectCall(name, call, walk, yielded)
      }

      case 'fn': {
        const args = walkArguments(call.arguments, walk)

        if (walk.stack.includes(value.fn))
          return [
            ...args,
            {
              kind: 'runtime',
              label: `${textOf(place.module, callee)} again, by recursion`,
              at: located(place.module, call)
            }
          ]

        return [
          ...args,
          ...walkFunction(value, callFrame(value, call, place), inner(walk), { ends: false, yielded, top: walk.top })
        ]
      }

      default: {
        const nodes = generic(call, walk)

        return yielded && (value.kind === 'unknown' || value.kind === 'service')
          ? [...nodes, { kind: 'runtime', label: textOf(place.module, callee), at: located(place.module, call) }]
          : nodes
      }
    }
  }

  const walkExpression = (raw: Node | null | undefined, walk: Walk, yielded: boolean): OutlineNode[] => {
    if (raw === null || raw === undefined) return []
    const node = unwrap(raw)
    const within = inner(walk)

    switch (node.type) {
      case 'YieldExpression': {
        if (node.argument === null) return []

        if (node.delegate && unwrap(node.argument).type === 'NewExpression') return failureEnd(node.argument, walk)

        return walkExpression(node.argument, walk, node.delegate)
      }

      case 'AwaitExpression':
        return walkExpression(node.argument, walk, yielded)
      case 'CallExpression':
        return walkCall(node, walk, yielded)
      case 'NewExpression':
        return walkArguments(node.arguments, walk)
      case 'ConditionalExpression': {
        const test = walkExpression(node.test, within, false)
        const consequent = walkExpression(node.consequent, walk, yielded)
        const alternate = walkExpression(node.alternate, walk, yielded)

        if (consequent.length === 0 && alternate.length === 0) return test

        return [
          ...test,
          {
            kind: 'branch',
            ...testedIn([node.test], walk.place),
            paths: [
              { label: textOf(walk.place.module, node.test), nodes: consequent },
              { label: 'else', nodes: alternate }
            ],
            at: located(walk.place.module, node)
          }
        ]
      }

      case 'LogicalExpression':
      case 'BinaryExpression':
        return [...walkExpression(node.left, within, false), ...walkExpression(node.right, within, false)]
      case 'AssignmentExpression': {
        const nodes = walkExpression(node.right, within, false)

        return node.left.type === 'Identifier' ? nameFirsts(nodes, node.left, node.right, walk.place) : nodes
      }

      case 'UnaryExpression':
      case 'UpdateExpression':
      case 'SpreadElement':
        return walkExpression(node.argument, within, false)
      case 'ArrayExpression':
        return node.elements.flatMap(element => walkExpression(element, within, false))
      case 'ObjectExpression':
        return node.properties.flatMap(property =>
          property.type === 'SpreadElement'
            ? walkExpression(property.argument, within, false)
            : isFunction(unwrap(property.value))
              ? []
              : walkExpression(property.value, within, false)
        )
      case 'TemplateLiteral':
        return node.expressions.flatMap(part => walkExpression(part, within, false))
      case 'TaggedTemplateExpression':
        return node.quasi.expressions.flatMap(part => walkExpression(part, within, false))
      case 'MemberExpression':
        return [
          ...walkExpression(node.object, within, false),
          ...(node.computed ? walkExpression(node.property, within, false) : [])
        ]
      case 'SequenceExpression':
        return node.expressions.flatMap(part => walkExpression(part, within, false))
      case 'Identifier':
        return yielded ? yieldedName(node, walk) : []
      default:
        return []
    }
  }

  const loopLabel = (node: Statement, module: SourceModule) => {
    switch (node.type) {
      case 'ForStatement':
        return `for (${node.init === null ? '' : textOf(module, node.init)}; ${node.test === null ? '' : textOf(module, node.test)}; ${node.update === null ? '' : textOf(module, node.update)})`
      case 'ForOfStatement':
        return `for (${textOf(module, node.left)} of ${textOf(module, node.right)})`
      case 'ForInStatement':
        return `for (${textOf(module, node.left)} in ${textOf(module, node.right)})`
      case 'WhileStatement':
        return `while (${textOf(module, node.test)})`
      case 'DoWhileStatement':
        return `do … while (${textOf(module, node.test)})`
      default:
        return textOf(module, node)
    }
  }

  /** Without `ends`, the outline holds no `return`, so each Step, call and failing end after one is marked. */
  const walkStatements = (statements: readonly Node[], walk: Walk): OutlineNode[] => {
    let returned = false

    return statements.flatMap(statement => {
      const nodes = walkStatement(statement, walk)
      const marked = returned && !walk.ends && !walk.endsByEffect ? afterReturn(nodes) : nodes

      returned ||= statement.type !== 'ReturnStatement' && returnsIn(statement)

      return marked
    })
  }

  const walkStatement = (statement: Node, walk: Walk): OutlineNode[] => {
    const module = walk.place.module
    const at = located(module, statement)

    switch (statement.type) {
      case 'ExpressionStatement':
        return walkExpression(statement.expression, walk, false)
      case 'VariableDeclaration':
        return statement.declarations.flatMap(declarator => {
          if (readWhereYielded(module, declarator)) return []
          const nodes = walkExpression(declarator.init, inner(walk), false)

          return declarator.init === null
            ? nodes
            : patternNames(declarator.id).reduce(
                (named, { name, path }) =>
                  path.every(key => key === '_tag')
                    ? nameFirsts(named, declarator.id, declarator.init ?? declarator.id, walk.place, name)
                    : named,
                nodes
              )
        })
      case 'ReturnStatement': {
        if (walk.endsByEffect)
          return statement.argument === null ? [{ kind: 'end', at }] : endingEffect(statement.argument, walk, at)
        const nodes = walkExpression(statement.argument, walk, walk.returnsYielded)

        if (!walk.ends) return nodes

        if (statement.argument !== null && yieldsPhase(statement.argument, walk.place))
          return endingEffect(statement.argument, walk, at)
        const last = nodes.at(-1)

        if (last?.kind === 'end' && endsFailing(last)) return nodes

        return [...nodes, endOf(statement.argument, walk.place, at)]
      }

      case 'IfStatement': {
        const test = walkExpression(statement.test, inner(walk), false)
        const paths: OutlinePath[] = []
        const conditions: Node[] = []
        let current: Node | null = statement

        while (current?.type === 'IfStatement') {
          const condition = current.test

          conditions.push(condition)
          const consequent = walkStatement(current.consequent, walk)

          paths.push({
            label: textOf(module, condition),
            nodes:
              current === statement ? consequent : [...walkExpression(condition, inner(walk), false), ...consequent]
          })
          current = current.alternate
        }

        if (current !== null) paths.push({ label: 'else', nodes: walkStatement(current, walk) })

        return paths.every(path => path.nodes.length === 0)
          ? test
          : [...test, { kind: 'branch', ...testedIn(conditions, walk.place), paths, at }]
      }

      case 'SwitchStatement': {
        const test = walkExpression(statement.discriminant, inner(walk), false)
        const subject = textOf(module, statement.discriminant)
        const paths: OutlinePath[] = []
        let labels: string[] = []

        for (const branch of statement.cases) {
          labels.push(branch.test === null ? 'default' : `${subject} is ${textOf(module, branch.test)}`)

          if (branch.consequent.length === 0) continue
          paths.push({ label: labels.join(' or '), nodes: walkStatements(branch.consequent, walk) })
          labels = []
        }

        return paths.every(path => path.nodes.length === 0)
          ? test
          : [...test, { kind: 'branch', ...testedIn([statement.discriminant], walk.place), paths, at }]
      }

      case 'ForStatement':
      case 'ForOfStatement':
      case 'ForInStatement':
      case 'WhileStatement':
      case 'DoWhileStatement': {
        const before =
          statement.type === 'ForOfStatement' || statement.type === 'ForInStatement'
            ? walkExpression(statement.right, inner(walk), false)
            : statement.type === 'ForStatement' && statement.init !== null
              ? statement.init.type === 'VariableDeclaration'
                ? walkStatement(statement.init, walk)
                : walkExpression(statement.init, inner(walk), false)
              : []

        const test =
          statement.type === 'ForOfStatement' || statement.type === 'ForInStatement'
            ? []
            : walkExpression(statement.test, inner(walk), false)

        const body = [...test, ...walkStatement(statement.body, walk)]
        const named = new Set(body.flatMap(namesGiven))
        const binds = dedupe(boundEachRound(statement.body, module).filter(name => named.has(name)))

        return body.length === 0
          ? before
          : [
              ...before,
              {
                kind: 'repeat',
                label: loopLabel(statement, module),
                ...(binds.length === 0 ? undefined : { binds }),
                nodes: body,
                at
              }
            ]
      }

      case 'BlockStatement':
        return walkStatements(statement.body, walk)
      case 'TryStatement': {
        const tried = walkStatements(statement.block.body, walk)
        const caught = statement.handler === null ? [] : walkStatements(statement.handler.body.body, walk)
        const settled = statement.finalizer === null ? [] : walkStatements(statement.finalizer.body, walk)

        if (caught.length === 0) return [...tried, ...settled]

        return [...failureBranch(tried, [{ label: 'catch', nodes: caught }], at), ...settled]
      }

      case 'LabeledStatement':
        return walkStatement(statement.body, walk)
      case 'ThrowStatement':
        return walkExpression(statement.argument, inner(walk), false)
      default:
        return []
    }
  }

  /** The outline of a Loop's `run`, read in the frame its definition was made in. */
  const runOutline = (run: Extract<Value, { kind: 'fn' }>): LoopOutline => {
    const frame = unboundFrame(run)

    return endingFunction(run, frame, {
      place: { module: run.place.module, frame },
      ends: false,
      endsByEffect: false,
      returnsYielded: true,
      top: true,
      reached: { value: false },
      stack: []
    })
  }

  /** The elements of the list `found` names, through names and spreads of other lists; `missed` is set for a list it cannot read. */
  const listOf = (
    found: { node: Node; place: Place } | undefined,
    depth = 0,
    missed = { value: false }
  ): { node: Node; place: Place }[] => {
    if (found === undefined) return []
    const value = depth > maxDepth ? unknown : resolveValue(found.node, found.place)
    const list = value.kind === 'node' ? unwrap(value.node) : undefined

    if (value.kind !== 'node' || list?.type !== 'ArrayExpression') {
      missed.value = true

      return []
    }

    return list.elements.flatMap(element => {
      if (element === null) return []

      return element.type === 'SpreadElement'
        ? listOf({ node: element.argument, place: value.place }, depth + 1, missed)
        : [{ node: element, place: value.place }]
    })
  }

  /** Each Kit's config the reader reaches, its own first and then those it extends, depth first. */
  const kitsOf = (kit: Value, seen: Set<Node>): KitOutlines[] => {
    if (kit.kind !== 'node' || seen.has(kit.node)) return []
    seen.add(kit.node)
    const listed = propertyOf(kit, 'loops', 0)
    const loops = new Map<string, LoopOutline>()

    for (const { node, place } of listOf(listed)) {
      const definition = resolveValue(node, place)
      const idNode = propertyOf(definition, 'id', 0)
      const id = idNode === undefined ? undefined : literalName(idNode.node, idNode.place)

      if (id === undefined || loops.has(id)) continue
      const runNode = propertyOf(definition, 'run', 0)
      const run = runNode === undefined ? unknown : resolveValue(runNode.node, runNode.place)

      loops.set(
        id,
        run.kind === 'fn'
          ? runOutline(run)
          : [{ kind: 'runtime' as const, label: `${id}'s run`, at: located(place.module, node) }]
      )
    }

    const extended = propertyOf(kit, 'extends', 0)
    const missed = { value: false }

    const extendedKits = listOf(extended, 0, missed).map(({ node, place }) => {
      const value = resolveValue(node, place)

      if (value.kind !== 'node') missed.value = true

      return value
    })

    const own: KitOutlines = {
      kit: kit.place.module.kit,
      version: kit.place.module.version,
      at: located(listed?.place.module ?? kit.place.module, listed?.node ?? kit.node),
      extendsAt: located(extended?.place.module ?? kit.place.module, extended?.node ?? kit.node),
      extendsUnread: missed.value,
      loops
    }

    return [own, ...extendedKits.flatMap(value => kitsOf(value, seen))]
  }

  /** Each Kit's Loops by id, in priority order: the Kit in the graph's entry, then those it extends, depth first. */
  const kits = (): KitOutlines[] => {
    const entry = moduleAt(graph.entry)

    return entry === undefined ? [] : kitsOf(resolveExport(entry, 'default', 0), new Set())
  }

  return {
    kits,
    /** Each Loop's outline by id, the first Kit in priority order to list an id winning. */
    loops: () => {
      const outlines = new Map<string, LoopOutline>()

      for (const kit of kits()) for (const [id, outline] of kit.loops) if (!outlines.has(id)) outlines.set(id, outline)

      return outlines
    }
  }
}

/** Each Loop's outline in the Kit `graph` reads, by id. */
export const readLoopOutlines = (graph: ModuleGraph) => outlineReader(graph).loops()

/** Each Kit's Loops' outlines in the Kit `graph` reads, in priority order. */
export const readKitOutlines = (graph: ModuleGraph) => outlineReader(graph).kits()
