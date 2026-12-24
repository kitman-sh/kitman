import * as Schema from 'effect/Schema'

/**
 * A Loop's outline, read from its source at build without running it (ADR-0102). Each node says where it is written,
 * as `src/release.ts:612`; a node marked `runtime` is a part the code leaves to run time.
 */
export type OutlineNode =
  | OutlineStep
  | OutlineBranch
  | OutlineRepeat
  | OutlineMany
  | OutlineAll
  | OutlineFirst
  | OutlinePhase
  | OutlineCall
  | OutlineEnd
  | OutlineRunTime

/** A Step `run` asks for: one Kitman lends, such as `ask`, or one defined with `step`, whose own outline it holds. */
export type OutlineStep = {
  readonly kind: 'step'
  /** The lent Step's function, such as `ask` or `agent`, or the defined Step's name. */
  readonly step: string
  /** Its name as written, one per way the code can spell it, such as `approve` and `approve:${round}`. */
  readonly names: readonly string[]
  /** The agent role an agent Step runs as. */
  readonly agent?: string
  readonly defined?: boolean
  readonly outline?: readonly OutlineNode[]
  /** The agent, or which Step this is, is picked at run time. */
  readonly runtime?: boolean
  /** A `return` before it, which the outline does not hold, may leave first. */
  readonly afterReturn?: boolean
  readonly at: string
}

/** One way through a branch, labelled with the condition, case or failure tag as written. */
export type OutlinePath = {
  readonly label: string
  /** A failure branch's path that is taken when its `nodes` do not fail, as `matchEffect`'s `onSuccess` is. */
  readonly on?: 'success'
  readonly nodes: readonly OutlineNode[]
}

/**
 * `if`, `switch` and `? :`, or with `on: 'failure'`, a `catchTag` handler or a wrapper such as `Effect.result`: its paths
 * are taken when `nodes` fail.
 */
export type OutlineBranch = {
  readonly kind: 'branch'
  readonly on?: 'failure'
  /**
   * For each name whose `_tag` its conditions test, what `as` gives each `first` whose result it can only hold there;
   * none when it can hold anything else.
   */
  readonly tested?: { readonly [name: string]: readonly string[] }
  /** Of the names of `tested`, those that hold something else when such a `first` fails, as a handler gives. */
  readonly orElse?: readonly string[]
  /**
   * The names, as a `first`'s `as`, the code gives what this branch gives on every side, as `x ? first(…) : undefined`
   * or a tried part's result does.
   */
  readonly gives?: readonly string[]
  readonly nodes?: readonly OutlineNode[]
  readonly paths: readonly OutlinePath[]
  readonly at: string
}

/** A loop, `Effect.repeat` or `Effect.retry`, labelled with its header or schedule as written. */
export type OutlineRepeat = {
  readonly kind: 'repeat'
  readonly label: string
  /** The names, as a `first`'s `as`, that each round declares or writes anew before it can give them a result. */
  readonly binds?: readonly string[]
  readonly nodes: readonly OutlineNode[]
  readonly at: string
}

/** `Effect.forEach`, or a map over items: its nodes run once for each. */
export type OutlineMany = {
  readonly kind: 'many'
  readonly label: string
  /** Each item is known to run only after the one before it. */
  readonly sequential?: boolean
  readonly nodes: readonly OutlineNode[]
  readonly at: string
}

/** `Effect.all`: its paths run side by side, or one after another. */
export type OutlineAll = {
  readonly kind: 'all'
  /** Each path is known to run only after the one before it. */
  readonly sequential?: boolean
  readonly paths: readonly OutlinePath[]
  readonly at: string
}

/**
 * `first`: one path for each entry, and the first to settle wins; `names` is its Step name as written, and `as` the names
 * the code gives its result, as a branch's `tested` refers to them.
 */
export type OutlineFirst = {
  readonly kind: 'first'
  readonly names: readonly string[]
  readonly as?: readonly string[]
  readonly paths: readonly OutlinePath[]
  readonly at: string
}

/** `phase`: a span of the Loop that every surface shows as one Step titled `title` (ADR-0118). */
export type OutlinePhase = {
  readonly kind: 'phase'
  readonly title: string
  readonly nodes: readonly OutlineNode[]
  readonly at: string
}

/** A Child Run of the Loop with id `loop`, whose own outline its manifest holds; no `loop` when it comes from data. */
export type OutlineCall = {
  readonly kind: 'call'
  readonly names: readonly string[]
  readonly loop?: string
  readonly runtime?: boolean
  readonly afterReturn?: boolean
  readonly at: string
}

/** A way `run` ends: a returned literal `status`, a typed failure's tag, or neither when the code does not say. */
export type OutlineEnd = {
  readonly kind: 'end'
  readonly statuses?: readonly string[]
  readonly failure?: string
  /** It ends failing, with a failure whose tag the code does not say. */
  readonly fails?: boolean
  /** A tap's failure that a handler around it catches: its path goes on into that handler, and does not end. */
  readonly caught?: boolean
  readonly afterReturn?: boolean
  readonly runtime?: boolean
  readonly at: string
}

export const endsFailing = (end: OutlineEnd) => end.failure !== undefined || end.fails === true

/** Whether a branch has a side for when no condition holds: an `else`, or a `switch` case merged with `default`. */
export const hasOtherwise = (paths: readonly { readonly label: string }[]) =>
  paths.some(path => path.label === 'else' || path.label.split(' or ').includes('default'))

/** Something the reader cannot follow, such as a service a Layer provides; it fills in when a Run reaches it. */
export type OutlineRunTime = { readonly kind: 'runtime'; readonly label: string; readonly at: string }

const at = Schema.String

const Nodes = Schema.Array(Schema.suspend((): Schema.Codec<OutlineNode> => OutlineNode))

export const OutlinePath: Schema.Codec<OutlinePath> = Schema.Struct({
  label: Schema.String,
  on: Schema.optionalKey(Schema.Literal('success')),
  nodes: Nodes
})

const Names = Schema.Array(Schema.String)

export const OutlineNode: Schema.Codec<OutlineNode> = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('step'),
    step: Schema.String,
    names: Names,
    agent: Schema.optionalKey(Schema.String),
    defined: Schema.optionalKey(Schema.Boolean),
    outline: Schema.optionalKey(Nodes),
    runtime: Schema.optionalKey(Schema.Boolean),
    afterReturn: Schema.optionalKey(Schema.Boolean),
    at
  }),
  Schema.Struct({
    kind: Schema.Literal('branch'),
    on: Schema.optionalKey(Schema.Literal('failure')),
    tested: Schema.optionalKey(Schema.Record(Schema.String, Names)),
    orElse: Schema.optionalKey(Names),
    gives: Schema.optionalKey(Names),
    nodes: Schema.optionalKey(Nodes),
    paths: Schema.Array(OutlinePath),
    at
  }),
  Schema.Struct({
    kind: Schema.Literal('repeat'),
    label: Schema.String,
    binds: Schema.optionalKey(Names),
    nodes: Nodes,
    at
  }),
  Schema.Struct({
    kind: Schema.Literal('many'),
    label: Schema.String,
    sequential: Schema.optionalKey(Schema.Boolean),
    nodes: Nodes,
    at
  }),
  Schema.Struct({
    kind: Schema.Literal('all'),
    sequential: Schema.optionalKey(Schema.Boolean),
    paths: Schema.Array(OutlinePath),
    at
  }),
  Schema.Struct({
    kind: Schema.Literal('first'),
    names: Names,
    as: Schema.optionalKey(Names),
    paths: Schema.Array(OutlinePath),
    at
  }),
  Schema.Struct({ kind: Schema.Literal('phase'), title: Schema.String, nodes: Nodes, at }),
  Schema.Struct({
    kind: Schema.Literal('call'),
    names: Names,
    loop: Schema.optionalKey(Schema.String),
    runtime: Schema.optionalKey(Schema.Boolean),
    afterReturn: Schema.optionalKey(Schema.Boolean),
    at
  }),
  Schema.Struct({
    kind: Schema.Literal('end'),
    statuses: Schema.optionalKey(Names),
    failure: Schema.optionalKey(Schema.String),
    fails: Schema.optionalKey(Schema.Boolean),
    caught: Schema.optionalKey(Schema.Boolean),
    afterReturn: Schema.optionalKey(Schema.Boolean),
    runtime: Schema.optionalKey(Schema.Boolean),
    at
  }),
  Schema.Struct({ kind: Schema.Literal('runtime'), label: Schema.String, at })
]).annotate({ identifier: 'OutlineNode' })

export const LoopOutline = Schema.Array(OutlineNode)

export type LoopOutline = readonly OutlineNode[]

const decidedAtRunTime = 'decided at run time'

const nameList = (names: readonly string[]) => names.join(' | ')

/** What a node says on one line, without its children. */
export const outlineLabel = (node: OutlineNode): string => {
  switch (node.kind) {
    case 'step': {
      const named = node.names.length === 1 && node.names[0] === node.step
      const step = node.defined === true ? `step ${node.step}` : node.step

      const agent =
        node.agent === undefined
          ? node.runtime === true
            ? ` as an agent ${decidedAtRunTime}`
            : ''
          : ` as ${node.agent}`

      return `${named ? step : `${step} ${nameList(node.names)}`}${agent}`
    }

    case 'branch':
      return node.on === 'failure' ? 'on failure' : 'branch'
    case 'repeat':
      return `repeat ${node.label}`
    case 'many':
      return `many ${node.label}`
    case 'all':
      return 'all'
    case 'first':
      return `first ${nameList(node.names)}`
    case 'phase':
      return `phase ${node.title}`
    case 'call':
      return `call ${nameList(node.names)} ${node.loop === undefined ? `a Loop ${decidedAtRunTime}` : `Loop ${node.loop}`}`
    case 'end': {
      if (node.caught === true)
        return `goes on failing${node.failure === undefined ? '' : ` ${node.failure}`} into the handlers that catch it`

      if (node.failure !== undefined) return `end failing ${node.failure}`

      if (node.fails === true) return `end failing, ${decidedAtRunTime}`

      if (node.statuses !== undefined)
        return `end ${nameList(node.statuses)}${node.runtime === true ? ` or ${decidedAtRunTime}` : ''}`

      return node.runtime === true ? `end ${decidedAtRunTime}` : 'end'
    }

    case 'runtime':
      return `${decidedAtRunTime}: ${node.label}`
  }
}

const pathsOf = (node: OutlineNode): readonly OutlinePath[] | undefined =>
  node.kind === 'branch' || node.kind === 'all' || node.kind === 'first' ? node.paths : undefined

const childrenOf = (node: OutlineNode): readonly OutlineNode[] | undefined => {
  if (node.kind === 'repeat' || node.kind === 'many' || node.kind === 'phase') return node.nodes

  return node.kind === 'step' ? node.outline : undefined
}

/** The outline as an indented list, one node a line with where it is written. */
export const outlineText = (outline: LoopOutline): string => {
  const lines: string[] = []

  const write = (nodes: readonly OutlineNode[], depth: number) => {
    for (const node of nodes) {
      lines.push(`${'  '.repeat(depth)}- ${outlineLabel(node)}  (${node.at})`)

      if (node.kind === 'branch' && node.nodes !== undefined) {
        lines.push(`${'  '.repeat(depth + 1)}- tried:`)
        write(node.nodes, depth + 2)
      }

      for (const path of pathsOf(node) ?? []) {
        lines.push(`${'  '.repeat(depth + 1)}- ${path.label}:`)
        write(path.nodes, depth + 2)
      }

      write(childrenOf(node) ?? [], depth + 1)
    }
  }

  write(outline, 0)

  return lines.join('\n')
}

export const anyFailure = 'any failure'

/** Takes any failure as a value or drops it, as `Effect.result` and `Effect.ignore` do. */
export const goesOn = 'goes on'

const totalHandlers = new Set([anyFailure, goesOn, 'catch', 'onFailure'])

/** Whether a failure branch's paths catch every failure. */
export const catchesAll = (paths: readonly OutlinePath[]) => paths.some(path => totalHandlers.has(path.label))

const tagsOf = (failure: string) => failure.split(' | ')

/** What of a caught exit's failure goes on past a handler with `paths`: none of it, or the tags it does not catch. */
const uncaught = (paths: readonly OutlinePath[], exit: Exit): Exit | undefined => {
  if (catchesAll(paths)) return undefined

  if (exit.failure === undefined) return exit

  const caught = new Set(paths.flatMap(path => tagsOf(path.label)))
  const tags = tagsOf(exit.failure)
  const rest = tags.filter(tag => !caught.has(tag))

  if (rest.length === tags.length) return exit

  return rest.length === 0 ? undefined : { ...exit, failure: rest.join(' | ') }
}

const mermaidText = (text: string) =>
  text.replaceAll('"', '#quot;').replaceAll('<', '#lt;').replaceAll('>', '#gt;').replaceAll('\n', ' ')

/**
 * Where an edge leaves from; `returned` when a defined Step's return leaves it, past any repeat inside it, and `caught`
 * when a tap's failure, `failure` when it is tagged, goes on into the handlers that catch it.
 */
type Exit = {
  readonly from: string
  readonly label?: string
  readonly returned?: boolean
  readonly caught?: boolean
  readonly failure?: string
}

/** An exit that goes past the nodes after it, to a defined Step's end or a failure handler. */
const leaves = (exit: Exit) => exit.returned === true || exit.caught === true

const plainExit = (exit: Exit): Exit => ({
  from: exit.from,
  ...(exit.label === undefined ? undefined : { label: exit.label })
})

/** The outline as a Mermaid flowchart: a branch is a decision, a repeat loops back, and an end stops its path. */
export const outlineMermaid = (title: string, outline: LoopOutline): string => {
  const lines = ['flowchart TD', `  start(["${mermaidText(title)}"])`]
  // Mermaid puts both ends of an edge written in a subgraph into it, so edges come after every node.
  const edges: string[] = []
  let count = 0

  const declare = (brackets: readonly [string, string], label: string) => {
    count += 1
    const id = `n${count}`

    lines.push(`  ${id}${brackets[0]}"${mermaidText(label)}"${brackets[1]}`)

    return id
  }

  const connect = (exits: readonly Exit[], to: string) => {
    for (const exit of exits)
      edges.push(
        exit.label === undefined ? `  ${exit.from} --> ${to}` : `  ${exit.from} -->|"${mermaidText(exit.label)}"| ${to}`
      )
  }

  /** `inStep`: the nodes are a defined Step's own, where a return goes on after the Step. */
  const sequence = (nodes: readonly OutlineNode[], entry: readonly Exit[], inStep: boolean): readonly Exit[] => {
    const leaving = entry.filter(leaves)
    let exits = entry.filter(exit => !leaves(exit))

    for (const node of nodes) {
      const out = one(node, exits, inStep)

      leaving.push(...out.filter(leaves))
      exits = out.filter(exit => !leaves(exit))
    }

    return [...exits, ...leaving]
  }

  const forked = (
    brackets: readonly [string, string],
    node: OutlineNode,
    paths: readonly OutlinePath[],
    entry: readonly Exit[],
    inStep: boolean
  ) => {
    const fork = declare(brackets, outlineLabel(node))

    connect(entry, fork)

    return { fork, exits: paths.flatMap(path => sequence(path.nodes, [{ from: fork, label: path.label }], inStep)) }
  }

  const plain = (node: OutlineNode, entry: readonly Exit[]): readonly Exit[] => {
    const id = declare(node.kind === 'runtime' ? ['[[', ']]'] : ['[', ']'], outlineLabel(node))

    connect(entry, id)

    return [{ from: id }]
  }

  /** `nodes` drawn in a box labelled `label`, which an edge can leave from as a whole. */
  const boxed = (label: string, nodes: readonly OutlineNode[], entry: readonly Exit[], inStep: boolean) => {
    count += 1
    const id = `n${count}`

    lines.push(`  subgraph ${id} ["${mermaidText(label)}"]`)
    const exits = sequence(nodes, entry, inStep)

    lines.push('  end')

    return { id, exits }
  }

  const one = (node: OutlineNode, entry: readonly Exit[], inStep: boolean): readonly Exit[] => {
    switch (node.kind) {
      case 'branch': {
        if (node.on === 'failure') {
          const tried = node.nodes ?? []
          const handlers = node.paths.filter(path => path.on !== 'success')
          const onSuccess = node.paths.find(path => path.on === 'success')

          const succeeded = (exits: readonly Exit[]) =>
            onSuccess === undefined
              ? exits
              : [
                  ...exits.filter(leaves),
                  ...sequence(
                    onSuccess.nodes,
                    exits.flatMap(exit => (leaves(exit) ? [] : [{ ...exit, label: onSuccess.label }])),
                    inStep
                  )
                ]

          if (tried.length === 0) {
            const { fork, exits } = forked(['{', '}'], node, handlers, entry, inStep)

            return [...succeeded([{ from: fork, label: 'no failure' }]), ...exits]
          }

          const box = boxed('tried', tried, entry, inStep)
          const caught = box.exits.filter(exit => exit.caught === true)
          const goesOn = caught.flatMap(exit => uncaught(handlers, exit) ?? [])

          const { exits } = forked(
            ['{', '}'],
            node,
            handlers,
            [
              { from: box.id, label: 'fails' },
              ...caught.filter(exit => uncaught(handlers, exit) !== exit).map(plainExit)
            ],
            inStep
          )

          return [...succeeded(box.exits.filter(exit => exit.caught !== true)), ...goesOn, ...exits]
        }

        const { fork, exits } = forked(['{', '}'], node, node.paths, entry, inStep)

        return hasOtherwise(node.paths) ? exits : [...exits, { from: fork, label: 'otherwise' }]
      }

      case 'all':
      case 'first':
        return forked(['[/', '/]'], node, node.paths, entry, inStep).exits
      case 'repeat':
      case 'many': {
        const head = declare(['{{', '}}'], outlineLabel(node))

        connect(entry, head)
        const body = sequence(node.nodes, [{ from: head }], inStep)

        connect(
          body.filter(exit => !leaves(exit)).map(exit => ({ ...exit, label: 'again' })),
          head
        )

        return [{ from: head, label: 'done' }, ...body.filter(leaves)]
      }

      case 'end': {
        if (node.caught === true)
          return entry.map(exit => ({
            ...plainExit(exit),
            caught: true,
            ...(node.failure === undefined ? undefined : { failure: node.failure })
          }))

        if (inStep && !endsFailing(node)) {
          const returned = declare(['[', ']'], outlineLabel(node).replace(/^end/u, 'returns'))

          connect(entry, returned)

          return [{ from: returned, returned: true }]
        }

        const end = declare(['([', '])'], outlineLabel(node))

        connect(entry, end)

        return []
      }

      case 'step':
        return node.outline !== undefined && node.outline.length > 0
          ? boxed(outlineLabel(node), node.outline, entry, true).exits.map(exit =>
              exit.caught === true ? exit : plainExit(exit)
            )
          : plain(node, entry)
      case 'phase':
        return boxed(outlineLabel(node), node.nodes, entry, inStep).exits
      default:
        return plain(node, entry)
    }
  }

  const exits = sequence(outline, [{ from: 'start' }], false)

  if (exits.length > 0) connect(exits, declare(['([', '])'], 'end'))

  return [...lines, ...edges].join('\n')
}
