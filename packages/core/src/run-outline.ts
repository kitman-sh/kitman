import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type { Run, RunDisplayState, RunGraphNode } from './loop'
import {
  catchesAll,
  endsFailing,
  hasOtherwise,
  outlineLabel,
  type LoopOutline,
  type OutlineEnd,
  type OutlineNode,
  type OutlinePath,
  type OutlinePhase,
  type OutlineStep
} from './loop-outline'
import {
  alignOutline,
  isWritten,
  roundVariable,
  sequencesOf,
  type Happening,
  type HappeningOption,
  type ScopeEnd
} from './run-outline-align'
import type { FirstSettled } from './run-outline-condition'
import type { RunPhase } from './run-phases'
import { inOneGo, type Turns } from './turns'

/** Where a Run is on one node of its Loop's outline (ADR-0102). */
export const OutlineStates = ['upcoming', 'running', 'needs_you', 'succeeded', 'failed', 'not_taken'] as const

export type OutlineState = (typeof OutlineStates)[number]

/** One node of a Loop's outline with the Run's journal laid over it. */
export type RunOutlineNode = {
  /** `journaled`: a Step the journal holds and the outline places nowhere, or one a run-time part filled in with. */
  readonly kind: OutlineNode['kind'] | 'journaled'
  readonly label: string
  readonly state: OutlineState
  readonly at?: string
  /** The Run graph nodes, by id, this node is, oldest first; a defined Step's latest visit's record. */
  readonly steps?: readonly string[]
  /** The Loop a call node calls. */
  readonly loop?: string
  /** A part of it is decided at run time. */
  readonly runtime?: boolean
  /** A journaled Step the outline does not hold. */
  readonly unlisted?: boolean
  readonly tried?: readonly RunOutlineNode[]
  readonly paths?: readonly RunOutlinePath[]
  /** A repeat's or list's body and a defined Step's Steps, as their latest visit has them; a run-time part's fill. */
  readonly nodes?: readonly RunOutlineNode[]
  /**
   * Each time a repeat, list or defined Step ran, oldest first. In one that is over, but for the latest, a part the Run
   * reached no Step in has nothing inside it, as a Run of many visits would hold the Loop's whole outline once for each.
   */
  readonly visits?: readonly RunOutlineVisit[]
}

export type RunOutlinePath = {
  readonly label: string
  readonly taken: boolean
  readonly nodes: readonly RunOutlineNode[]
}

export type RunOutlineVisit = {
  readonly label: string
  readonly state: OutlineState
  readonly steps?: readonly string[]
  readonly nodes: readonly RunOutlineNode[]
}

const Nodes = Schema.Array(Schema.suspend((): Schema.Codec<RunOutlineNode> => RunOutlineNode))

export const RunOutlineNode: Schema.Codec<RunOutlineNode> = Schema.Struct({
  kind: Schema.Literals([
    'step',
    'branch',
    'repeat',
    'many',
    'all',
    'first',
    'phase',
    'call',
    'end',
    'runtime',
    'journaled'
  ]),
  label: Schema.String,
  state: Schema.Literals(OutlineStates),
  at: Schema.optionalKey(Schema.String),
  steps: Schema.optionalKey(Schema.Array(Schema.String)),
  loop: Schema.optionalKey(Schema.String),
  runtime: Schema.optionalKey(Schema.Boolean),
  unlisted: Schema.optionalKey(Schema.Boolean),
  tried: Schema.optionalKey(Nodes),
  paths: Schema.optionalKey(Schema.Array(Schema.Struct({ label: Schema.String, taken: Schema.Boolean, nodes: Nodes }))),
  nodes: Schema.optionalKey(Nodes),
  visits: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        label: Schema.String,
        state: Schema.Literals(OutlineStates),
        steps: Schema.optionalKey(Schema.Array(Schema.String)),
        nodes: Nodes
      })
    )
  )
}).annotate({ identifier: 'RunOutlineNode' })

export const RunOutline = Schema.Array(RunOutlineNode)

/** A `first` that settled: the entry that won, and the Steps and visits each entry it stopped or kept had taken. */
export type SettledFirst = {
  /** Its Step name, under the visit it ran in. */
  readonly name: string
  readonly winner: string
  readonly stopped: readonly FirstEntry[]
  readonly kept: readonly FirstEntry[]
  readonly at: string
}

const entriesOf = ({ winner, stopped, kept }: SettledFirst): FirstSettled => ({
  winner,
  entries: new Set([winner, ...[...stopped, ...kept].map(({ entry }) => entry)])
})

type FirstEntry = { readonly entry: string; readonly names: readonly string[] }

/** A journaled Step, keyed by its name under the visit it ran in, such as `green#2/pipeline:3`. */
type Entry = { readonly node: RunGraphNode; readonly key: string; readonly start: number }

type Visit = {
  readonly name: string
  readonly start: number
  readonly record?: Entry
  readonly entries: Entry[]
  readonly records: Entry[]
}

/** A journaled Step, a defined Step's visit or a settled `first` at the node it is, or that the scope ended there. */
type Item = {
  readonly start: number
  /** The first part of the name the code left to run time, such as a list item's key. */
  readonly capture?: string
  readonly entry?: Entry
  readonly visit?: Visit
  readonly settled?: SettledFirst
  /** The round of each repeat around the node. */
  readonly rounds: ReadonlyMap<OutlineNode, number>
}

type Draft = {
  kind: RunOutlineNode['kind']
  label: string
  state: OutlineState
  at?: string
  steps?: string[]
  loop?: string
  runtime?: boolean
  unlisted?: boolean
  newest?: RunGraphNode
  /** Its newest Step failed, as a red check does not. */
  broke?: boolean
  /** The full name of each Step or visit it is. */
  names?: string[]
  settled?: SettledFirst
  tried?: Draft[]
  /** `entry`: how the `first` whose entry it is left it. */
  paths?: { label: string; taken: boolean; nodes: Draft[]; entry?: 'won' | 'lost' | 'kept' }[]
  nodes?: Draft[]
  visits?: { label: string; state: OutlineState; steps?: string[]; nodes: Draft[]; over?: boolean }[]
  /** When its newest Step started, for the latest of its children. */
  last?: number | undefined
  first?: number | undefined
  source?: OutlineNode
}

const outlineStateOf = (status: RunDisplayState): OutlineState => {
  switch (status) {
    case 'queued':
    case 'running':
    case 'paused':
    case 'blocked':
      return 'running'
    case 'needs_you':
      return 'needs_you'
    case 'succeeded':
    case 'partial':
      return 'succeeded'
    case 'failed':
    case 'stopped':
      return 'failed'
  }
}

const reached = (state: OutlineState) => state !== 'upcoming' && state !== 'not_taken'

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/** What a name as written, such as `fix:${round}`, writes out, and what its `${…}` between that hold. */
const readWritten = (name: string) => {
  const parts = ['']
  const holes: string[] = []

  for (let index = 0; index < name.length;) {
    if (name.startsWith('${', index)) {
      let depth = 0
      let end = index + 1

      for (; end < name.length; end += 1) {
        if (name[end] === '{') depth += 1
        else if (name[end] === '}' && --depth === 0) break
      }

      parts.push('')
      holes.push(name.slice(index + 2, end))
      index = end + 1
    } else {
      parts.push(`${parts.pop() ?? ''}${name[index] ?? ''}`)
      index += 1
    }
  }

  return { parts, holes }
}

const writtenParts = (name: string) => readWritten(name).parts

/** What each `${…}` stands for in `text`, each the least it can, as long as `shortest`; undefined when it is no match. */
const filledIn = (
  parts: readonly string[],
  text: string,
  shortest: 0 | 1,
  boundsChecked = false
): readonly string[] | undefined => {
  if (parts.length === 2) {
    const head = parts[0] ?? ''
    const tail = parts[1] ?? ''

    if (!boundsChecked && (!text.startsWith(head) || !text.endsWith(tail))) return undefined

    return head.length + shortest + tail.length > text.length
      ? undefined
      : [text.slice(head.length, text.length - tail.length)]
  }

  const [head = '', ...rest] = parts
  const tail = rest.pop()

  if (tail === undefined) return text === head ? [] : undefined

  if (!boundsChecked && (!text.startsWith(head) || !text.endsWith(tail))) return undefined
  const filled: string[] = []
  const end = text.length - tail.length
  let from = head.length

  for (const part of rest) {
    const found = text.indexOf(part, from + shortest)

    if (found === -1) return undefined
    filled.push(text.slice(from, found))
    from = found + part.length
  }

  return from + shortest > end ? undefined : [...filled, text.slice(from, end)]
}

/** The functions before `agent` still stand in the outlines of Kits built with them. */
const launchedAgent = ['agent', 'agentWork', 'agentWorkOnce']

/** Their launch is an Activity too, and all of it when it fails. */
const launchedAsAgent = ['agentWorkAs', 'syncBase', 'syncBaseCleanly', 'applyChange']

/** `suggestVerification` still stands in the outlines of Kits built with it. */
const asked = ['ask', 'suggestVerification']

const launchedKinds = new Set<RunGraphNode['kind']>(['agent', 'question', 'child'])

/** Whether a journaled Step of `kind` can be the lent Step `step`. */
const kindFits = (node: OutlineNode, kind: RunGraphNode['kind']) => {
  if (node.kind === 'call') return kind === 'child'

  if (node.kind !== 'step') return false

  if (launchedAgent.includes(node.step)) return kind === 'agent'

  if (launchedAsAgent.includes(node.step)) return kind === 'agent' || kind === 'activity'

  if (asked.includes(node.step)) return kind === 'question'

  if (node.step === 'waitFor') return kind === 'wait'

  if (node.step === 'verify') return kind === 'check'

  return !launchedKinds.has(kind)
}

/** What a Step that goes on under other names adds to its own: to ask again, or to read what its first read lacked. */
const laterNames: ReadonlyMap<string, readonly string[]> = new Map([
  ['agentWorkOnce', [':again']],
  ['pipelineStatus', [':profile', ':again']]
])

const namedLater = (node: OutlineNode) =>
  node.kind === 'step'
    ? node.names.flatMap(name => (laterNames.get(node.step) ?? []).map(suffix => `${name}${suffix}`))
    : []

const isDefined = (node: OutlineNode): node is OutlineStep => node.kind === 'step' && node.defined === true

/**
 * What of a Step's name tells its list's items apart: the first part left to run time, and in a repeat the first that
 * tells neither the rounds of a repeat around the list nor of a loop in it.
 */
const itemKeys = (outline: readonly OutlineNode[], found: readonly HappeningOption[]) => {
  type Filled = readonly (readonly [hole: string, text: string])[]

  type List = {
    readonly rounds: Set<string>
    /** What the Steps of each of its nodes filled in, in order. */
    readonly filled: Map<OutlineNode, Filled[]>
    /** Its nodes that run more than once for an item. */
    readonly inner: Set<OutlineNode>
  }

  const listOf = new Map<OutlineNode, List>()

  /** What the names of a round's own Steps, in no loop or list in it, leave to run time. */
  const ownHoles = (nodes: readonly OutlineNode[]): readonly string[] =>
    nodes.flatMap(node =>
      node.kind === 'many' || node.kind === 'repeat'
        ? []
        : [
            ...(node.kind === 'step' || node.kind === 'call' || node.kind === 'first'
              ? node.names.flatMap(name => readWritten(name).holes.map(hole => hole.trim()))
              : []),
            ...sequencesOf(node).flatMap(ownHoles)
          ]
    )

  const walk = (
    nodes: readonly OutlineNode[],
    rounds: readonly string[] | undefined,
    list: List | undefined,
    isInner: boolean
  ): void => {
    for (const node of nodes) {
      if (list !== undefined) listOf.set(node, list)

      if (isInner) list?.inner.add(node)
      const variable = roundVariable(node)

      if (list !== undefined && variable !== undefined) list.rounds.add(variable)

      const inside =
        node.kind === 'repeat' && list === undefined
          ? [...(rounds ?? []), ...(variable === undefined ? [] : [variable]), ...ownHoles(node.nodes)]
          : rounds

      const listed: List | undefined =
        list ??
        (node.kind === 'many' && rounds !== undefined
          ? { rounds: new Set(rounds), filled: new Map(), inner: new Set() }
          : undefined)

      const isLoop = list !== undefined && (node.kind === 'repeat' || node.kind === 'many')

      for (const sequence of sequencesOf(node)) walk(sequence, inside, listed, isInner || isLoop)
    }
  }

  walk(outline, undefined, undefined, false)

  const itemHoles = ({ rounds }: List, filled: Filled) => filled.filter(([hole]) => !rounds.has(hole.trim()))

  for (const { node, filled } of found) {
    const list = listOf.get(node)

    if (list === undefined) continue
    const all = list.filled.get(node) ?? []

    all.push(itemHoles(list, [...filled]))
    list.filled.set(node, all)
  }

  const isCount = (text: string) => /^\d+$/u.test(text)
  const told = new Map<List, ReadonlySet<string>>()

  /** The parts of its Steps' names that can tell its items apart, less each a later rule tells is a round's. */
  const telling = (list: List): ReadonlySet<string> => {
    const known = told.get(list)

    if (known !== undefined) return known
    const steps = [...list.filled.values()].flat()
    const all = new Set(steps.flatMap(filled => filled.map(([hole]) => hole)))

    const narrowed = (parts: ReadonlySet<string>, keep: (part: string) => boolean) => {
      const kept = new Set([...parts].filter(keep))

      return kept.size === 0 ? parts : kept
    }

    const shared = narrowed(all, part => steps.every(filled => filled.some(([hole]) => hole === part)))

    const uncounted = narrowed(shared, part =>
      steps.some(filled => filled.some(([hole, text]) => hole === part && !isCount(text)))
    )

    const changes = [...list.filled].flatMap(([node, filled]) =>
      list.inner.has(node)
        ? []
        : filled
            .slice(1)
            .map((holes, index) =>
              holes
                .filter(([hole, text], at) => uncounted.has(hole) && filled[index]?.[at]?.[1] !== text)
                .map(([hole]) => hole)
            )
    )

    const alone = changes.find(holes => holes.length === 1)
    const telling = alone === undefined ? uncounted : new Set(alone)

    told.set(list, telling)

    return telling
  }

  return ({ node, filled }: HappeningOption) => {
    const list = listOf.get(node)
    const holes = [...filled]

    if (list === undefined) return holes[0]?.[1]
    const own = itemHoles(list, holes)

    return (own.find(([hole]) => telling(list).has(hole)) ?? own[0] ?? holes[0])?.[1]
  }
}

const visitPattern = (step: string) => new RegExp(`^${escaped(step)}(?:\\[([^\\]]*)\\])?(?:#\\d+)?`, 'u')

type Found = Happening & Omit<Item, 'rounds' | 'start' | 'capture'>

/** Gives each journaled Step of one scope to the outline node it is, and keeps the ones it is none of. */
const assign = function* (
  outline: readonly OutlineNode[],
  entries: readonly Entry[],
  records: readonly Entry[],
  { firsts, failures, phasesEntered }: Scope,
  prefix: string,
  ending: Ending | undefined
) {
  const candidates = nodesOf(outline)
  const phaseAround = phasesEntered.size === 0 ? undefined : phasesAround(outline)

  /** Of `options`, those in no phase the Run had yet to enter at `start`; all when that leaves none. */
  const enteredBy = (start: number, options: readonly HappeningOption[]) => {
    if (phaseAround === undefined) return options

    const entered = options.filter(({ node }) => {
      const title = phaseAround.get(node)

      return title === undefined || (phasesEntered.get(title) ?? Number.POSITIVE_INFINITY) <= start
    })

    return entered.length === 0 ? options : entered
  }

  const definedSteps = [...new Set(candidates.flatMap(node => (isDefined(node) ? [node.step] : [])))]

  type FoundVisit = Visit & { readonly capture?: string; readonly step: string }

  const visits = new Map<string, FoundVisit>()

  const visitOf = (key: string, whole: boolean) => {
    for (const step of definedSteps) {
      const matched = visitPattern(step).exec(key)

      if (matched === null) continue
      const rest = key.slice(matched[0].length)

      if (whole ? rest !== '' : !rest.startsWith('/')) continue

      return { name: matched[0], step, capture: matched[1], rest: rest.slice(1) }
    }

    return undefined
  }

  const visitNamed = (name: string, step: string, capture: string | undefined) => {
    const found = visits.get(name)

    if (found !== undefined) return found

    const made: FoundVisit = {
      name,
      step,
      start: Number.POSITIVE_INFINITY,
      entries: [],
      records: [],
      ...(capture === undefined ? undefined : { capture })
    }

    visits.set(name, made)

    return made
  }

  const local: Entry[] = []
  const unmatched: Entry[] = []

  for (const record of records) {
    const whole = visitOf(record.key, true)
    const inner = visitOf(record.key, false)

    if (whole !== undefined) {
      const visit = visitNamed(whole.name, whole.step, whole.capture)

      visits.set(whole.name, { ...visit, record, start: Math.min(visit.start, record.start) })
    } else if (inner !== undefined) {
      const visit = visitNamed(inner.name, inner.step, inner.capture)

      visit.records.push({ ...record, key: inner.rest })
      visits.set(inner.name, { ...visit, start: Math.min(visit.start, record.start) })
    } else unmatched.push(record)
  }

  for (const entry of entries) {
    const inner = visitOf(entry.key, false)

    if (inner === undefined) {
      local.push(entry)
      continue
    }

    const visit = visitNamed(inner.name, inner.step, inner.capture)

    visit.entries.push({ ...entry, key: inner.rest })
    visits.set(inner.name, { ...visit, start: Math.min(visit.start, entry.start) })
  }

  type WrittenName = {
    readonly node: OutlineNode
    readonly parts: readonly string[]
    readonly holes: readonly string[]
    readonly literal: number
    readonly again: boolean
    readonly head: string
    readonly tail: string
  }

  const exactByName = new Map<string, WrittenName[]>()
  const patternsByHead = new Map<string, WrittenName[]>()

  const addTo = (map: Map<string, WrittenName[]>, key: string, item: WrittenName) => {
    const bucket = map.get(key)

    if (bucket === undefined) map.set(key, [item])
    else bucket.push(item)
  }

  for (const node of candidates) {
    if (!((node.kind === 'step' && !isDefined(node)) || node.kind === 'call' || node.kind === 'first')) continue

    for (const { name, again } of [
      ...node.names.map(name => ({ name, again: false })),
      ...namedLater(node).map(name => ({ name, again: true }))
    ]) {
      const { parts, holes } = readWritten(name)
      const head = parts[0] ?? ''
      const tail = parts.length > 1 ? (parts.at(-1) ?? '') : ''
      const entry: WrittenName = { node, parts, holes, literal: parts.join('').length, again, head, tail }

      if (parts.length === 1) addTo(exactByName, head, entry)
      else addTo(patternsByHead, head[0] ?? '', entry)
    }
  }

  for (const bucket of patternsByHead.values()) bucket.sort((a, b) => b.literal - a.literal)

  const emptyFilled: ReadonlyMap<string, string> = new Map()

  /** The nodes whose name as written fits `key` with the most of it written out. */
  const fitting = (key: string, fits: (node: OutlineNode) => boolean) => {
    type Best = { literal: number; options: HappeningOption[]; seen: Set<OutlineNode> }

    const consider = (
      bucket: readonly WrittenName[] | undefined,
      sorted: boolean,
      initial?: Best
    ): Best | undefined => {
      if (bucket === undefined) return initial
      let best = initial

      for (const { node, parts, holes, literal, again, head, tail } of bucket) {
        if (sorted && best !== undefined && literal < best.literal) break

        if (!fits(node)) continue

        if (sorted && (!key.startsWith(head) || !key.endsWith(tail))) continue
        const texts = sorted ? filledIn(parts, key, 1, true) : undefined

        if (sorted && texts === undefined) continue

        if (best !== undefined && literal === best.literal && best.seen.has(node)) continue

        const option: HappeningOption = {
          node,
          filled:
            texts === undefined || texts.length === 0
              ? emptyFilled
              : new Map(texts.map((text, index) => [holes[index] ?? '', text])),
          ...(again ? { again } : undefined)
        }

        if (best === undefined || literal > best.literal) best = { literal, options: [option], seen: new Set([node]) }
        else {
          best.seen.add(node)
          best.options.push(option)
        }
      }

      return best
    }

    const exact = consider(exactByName.get(key), false)

    if (exact !== undefined) return exact.options

    const headMatches = key.length > 0 ? consider(patternsByHead.get(key[0] ?? ''), true, exact) : undefined
    const finalBest = consider(patternsByHead.get(''), true, headMatches)

    return finalBest?.options
  }

  const here = firsts.flatMap(first => (first.name.startsWith(prefix) ? [first] : []))

  const localNames = (taken: readonly FirstEntry[]) =>
    taken.flatMap(({ names }) => names.flatMap(name => (name.startsWith(prefix) ? [name.slice(prefix.length)] : [])))

  const keptAt = new Map<string, number>()

  for (const { kept, at } of here.toReversed()) for (const name of localNames(kept)) keptAt.set(name, Date.parse(at))

  const keptAtOf = (name: string) => {
    const time = keptAt.get(name)

    return time === undefined ? undefined : { keptAt: time }
  }

  const stoppedAt = new Map<string, number>()

  for (const { stopped, at } of here)
    for (const name of localNames(stopped)) stoppedAt.set(name, stoppedAt.get(name) ?? Date.parse(at))

  const endOf = (node: RunGraphNode | undefined) =>
    node?.endedAt === undefined
      ? undefined
      : { ended: Date.parse(node.endedAt), ...(failures.has(node.id) ? { failed: true } : undefined) }

  const happenings: Found[] = []

  const found: { readonly entry: Entry; readonly options: readonly HappeningOption[] }[] = []

  for (const entry of local) {
    yield
    const options = fitting(entry.key, node => kindFits(node, entry.node.kind))

    if (options === undefined) unmatched.push(entry)
    else found.push({ entry, options: enteredBy(entry.start, options) })
  }

  const keyOf = itemKeys(
    outline,
    found.flatMap(({ options: [option] }) => option ?? [])
  )

  const captured = (option: HappeningOption | undefined) => {
    const capture = option === undefined ? undefined : keyOf(option)

    return capture === undefined ? undefined : { capture }
  }

  const ofEntry = (entry: Entry) => ({
    name: entry.key,
    start: entry.start,
    entry,
    ...(entry.node.endedAt === undefined ? { running: true } : endOf(entry.node)),
    stuck: isStuck(entry.node, failures)
  })

  for (const { entry, options } of found)
    happenings.push({ ...ofEntry(entry), options, ...keptAtOf(entry.key), ...captured(options[0]) })

  const emptyFilledMap: ReadonlyMap<string, string> = new Map()

  const atRunTime = candidates.flatMap(node => (node.kind === 'runtime' ? [{ node, filled: emptyFilledMap }] : []))

  for (const entry of unmatched) happenings.push({ ...ofEntry(entry), options: atRunTime, unnamed: true })

  const definedByStep = new Map<string, HappeningOption[]>()

  if (visits.size > 0) {
    for (const node of candidates) {
      if (!isDefined(node)) continue
      let list = definedByStep.get(node.step)

      if (list === undefined) {
        list = []
        definedByStep.set(node.step, list)
      }

      list.push({ node, filled: emptyFilledMap })
    }
  }

  for (const visit of visits.values())
    happenings.push({
      name: visit.name,
      start: visit.start,
      visit,
      options: enteredBy(visit.start, definedByStep.get(visit.step) ?? []),
      ...(visit.record === undefined && stoppedAt.has(visit.name)
        ? { ended: stoppedAt.get(visit.name) ?? visit.start }
        : endOf(visit.record?.node)),
      stuck: visit.record === undefined || isStuck(visit.record.node, failures),
      ...keptAtOf(visit.name),
      ...(visit.capture === undefined ? undefined : { capture: visit.capture })
    })

  for (const settled of here) {
    const name = settled.name.slice(prefix.length)
    const options = visitOf(name, false) === undefined ? fitting(name, node => node.kind === 'first') : undefined

    if (options === undefined) continue

    const taken = new Map(
      [...settled.stopped, ...settled.kept].flatMap(entry =>
        localNames([entry]).map(local => [local, entry.entry] as const)
      )
    )

    const capture = happenings.find(happening => taken.has(happening.name))?.capture ?? captured(options[0])?.capture

    happenings.push({
      name,
      start: Date.parse(settled.at),
      ended: Date.parse(settled.at),
      settled,
      settles: { ...entriesOf(settled), taken },
      options,
      ...(capture === undefined ? undefined : { capture })
    })
  }

  const unended = ({ entry, visit }: Found) =>
    entry === undefined ? visit !== undefined && visit.record === undefined : entry.node.endedAt === undefined

  const mayWait = ending === undefined && unmatched.every(entry => entry.node.endedAt !== undefined)

  const items = new Map<OutlineNode, Item[]>()

  const itemOf = ({ entry, visit, settled }: Found, more: Pick<Item, 'start' | 'rounds' | 'capture'>): Item => ({
    ...more,
    ...(entry === undefined ? undefined : { entry }),
    ...(visit === undefined ? undefined : { visit }),
    ...(settled === undefined ? undefined : { settled })
  })

  const { placements, end } = yield* alignOutline(
    outline,
    happenings,
    happening => mayWait && unended(happening),
    ending === undefined ? undefined : scopeEnd(ending)
  )

  for (const { happening, node, start, rounds, capture } of placements)
    items.set(node, [
      ...(items.get(node) ?? []),
      itemOf(happening, { start, rounds, ...(capture === undefined ? undefined : { capture }) })
    ])

  if (end !== undefined) {
    const { node, ...item } = end

    items.set(node, [item])
  }

  for (const [node, placed] of items)
    items.set(
      node,
      placed.toSorted((a, b) => a.start - b.start)
    )

  const filling = new Set(placements.map(({ happening }) => happening.entry))

  return { items, unlisted: unmatched.filter(entry => !filling.has(entry)) }
}

type Scope = {
  readonly settled: boolean
  readonly firsts: readonly SettledFirst[]
  /** The Steps, by id, that resolved as a failure. */
  readonly failures: ReadonlySet<string>
  /** When the Run first entered each phase, by its title. */
  readonly phasesEntered: ReadonlyMap<string, number>
}

/** How a scope that ended did: a settled Run, with what names the value it returned, or a defined Step's visit. */
type Ending = { readonly state: 'succeeded' | 'failed'; readonly returned?: readonly string[] }

type Span = {
  /** When it was first seen. */
  readonly seen: number
  /** When it started; before any time when an Activity, journaled only once done, led it. */
  readonly start: number
  /** When its last Step ended; never while one has not. */
  readonly end: number
}

const spanOf = (items: ReadonlySet<Item>): Span => {
  const nodes = [...items].flatMap(item =>
    item.entry !== undefined
      ? [item.entry.node]
      : item.visit === undefined
        ? []
        : [
            ...item.visit.entries,
            ...item.visit.records,
            ...(item.visit.record === undefined ? [] : [item.visit.record])
          ].map(entry => entry.node)
  )

  const times = nodes.map(node => ({
    start: Date.parse(node.startedAt),
    end: node.endedAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(node.endedAt)
  }))

  const seen = Math.min(...times.map(time => time.start))

  return {
    seen,
    start: times.some(time => time.start === seen && time.end === seen) ? Number.NEGATIVE_INFINITY : seen,
    end: Math.max(...times.map(time => time.end))
  }
}

/**
 * Which items are over. At most as many run at once as can have been seen side by side, so each further item's start
 * means an earlier one has left; they are known only when no others can have.
 */
const overAmong = (spans: readonly Span[]) => {
  const sideBySide = Math.max(
    0,
    ...spans.map(({ start }) => spans.filter(span => span.start <= start && span.end > start).length)
  )

  const allLeft = spans.reduce((latest, { seen }) => {
    const started = spans.filter(span => span.seen <= seen).length
    const ended = spans.filter(span => span.end <= seen).length

    return ended <= started - sideBySide ? Math.max(latest, seen) : latest
  }, Number.NEGATIVE_INFINITY)

  return spans.map(span => span.end <= allLeft)
}

/** When the last Step of `items` that can hold up what follows it ended: none an Activity launched, or a `first` kept. */
const busyUntil = (items: ReadonlySet<Item>, keptNames: ReadonlySet<string>) =>
  Math.max(
    ...[...items].flatMap(({ entry, visit }) => {
      const held = keptNames.has(entry?.key ?? visit?.name ?? '')
        ? []
        : [...(entry ? [entry] : []), ...(visit?.entries ?? [])]

      return held.flatMap(({ node }) =>
        node.endedAt !== undefined
          ? [Date.parse(node.endedAt)]
          : node.kind === 'activity'
            ? []
            : [Number.POSITIVE_INFINITY]
      )
    })
  )

const isStuck = (node: RunGraphNode, failures: ReadonlySet<string>) =>
  failures.has(node.id) || (node.endedAt === undefined && outlineStateOf(node.status) === 'failed')

const leaf = (entry: Entry, prefix: string, { failures }: Scope, unlisted: boolean): Draft => ({
  kind: 'journaled',
  label: entry.node.name,
  state: outlineStateOf(entry.node.status),
  newest: entry.node,
  broke: failures.has(entry.node.id),
  names: [`${prefix}${entry.key}`],
  steps: [entry.node.id],
  first: entry.start,
  last: entry.start,
  ...(unlisted ? { unlisted: true } : undefined)
})

const visitLabel = (index: number) => `Visit ${index + 1}`

type PlacedItem = { readonly node: OutlineNode; readonly item: Item }

/** What is at or in each node that holds a Step, oldest first. */
type Held = ReadonlyMap<OutlineNode, readonly PlacedItem[]>

const parentsIn = (outline: readonly OutlineNode[]) => {
  const parents = new Map<OutlineNode, OutlineNode>()

  for (const node of nodesOf(outline)) for (const inner of sequencesOf(node).flat()) parents.set(inner, node)

  return parents
}

/** A scope's outline with its journaled Steps laid over it: a Loop's own, or one visit of a defined Step's. */
const overlayScope = function* (
  outline: readonly OutlineNode[],
  entries: readonly Entry[],
  records: readonly Entry[],
  scope: Scope,
  /** What its Steps' full names start with: its visit's name, as `green#2/`. */
  prefix: string,
  done: boolean,
  ending?: Ending,
  /** Whether a part with no Step in it is drawn with what is inside it. */
  whole = true
): Turns<Draft[]> {
  const apartOutline = apart(outline)
  const { items, unlisted } = yield* assign(apartOutline, entries, records, scope, prefix, ending)
  const parentOf = parentsIn(apartOutline)

  const heldBy = (placed: readonly PlacedItem[]): Held => {
    const held = new Map<OutlineNode, PlacedItem[]>()

    for (const one of placed)
      for (let node: OutlineNode | undefined = one.node; node !== undefined; node = parentOf.get(node)) {
        const inside = held.get(node)

        if (inside === undefined) held.set(node, [one])
        else inside.push(one)
      }

    return held
  }

  /** A repeat's Steps split into its rounds, and a list's into its items. */
  const rounds = (node: OutlineNode, held: Held) => {
    const groups = new Map<string | number, PlacedItem[]>()

    for (const placed of held.get(node) ?? []) {
      const { item } = placed
      const key = node.kind === 'many' ? (item.capture ?? '') : (item.rounds.get(node) ?? 0)
      const group = groups.get(key)

      if (group === undefined) groups.set(key, [placed])
      else group.push(placed)
    }

    return [...groups].map(([key, placed], index) => ({
      label: node.kind === 'many' && key !== '' ? `${key}` : visitLabel(index),
      placed,
      items: new Set(placed.map(({ item }) => item))
    }))
  }

  const keptNames = new Set(
    scope.firsts.flatMap(({ kept }) =>
      kept.flatMap(({ names }) => names.flatMap(name => (name.startsWith(prefix) ? [name.slice(prefix.length)] : [])))
    )
  )

  const sequence = function* (nodes: readonly OutlineNode[], held: Held, whole: boolean): Turns<Draft[]> {
    const drafts: Draft[] = []

    for (const node of nodes) drafts.push(yield* one(node, held, whole))

    return drafts
  }

  const emptyLabels: ReadonlySet<string> = new Set()

  const pathDrafts = function* (
    paths: readonly OutlinePath[],
    held: Held,
    whole: boolean,
    /** The paths that can run on once what holds them is over. */
    running: ReadonlySet<string> = emptyLabels
  ): Turns<DraftPath[]> {
    const drafts: DraftPath[] = []

    for (const { label, nodes } of paths)
      drafts.push({ label, taken: false, nodes: yield* sequence(nodes, held, whole || running.has(label)) })

    return drafts
  }

  const visitDraft = function* (node: OutlineStep, visit: Visit, whole: boolean): Turns<VisitDraft> {
    const recorded = visit.record === undefined ? undefined : outlineStateOf(visit.record.node.status)

    const nodes = yield* overlayScope(
      node.outline ?? [],
      visit.entries,
      visit.records,
      scope,
      `${prefix}${visit.name}/`,
      scope.settled || visit.record !== undefined,
      recorded === 'succeeded' || recorded === 'failed' ? { state: recorded } : undefined,
      whole
    )

    const starts = [...visit.entries, ...visit.records, ...(visit.record === undefined ? [] : [visit.record])].map(
      entry => entry.start
    )

    return {
      label: visit.name,
      state: recorded ?? aggregate(nodes, scope.settled ? undefined : 'running'),
      ...(visit.record === undefined ? undefined : { steps: [visit.record.node.id] }),
      nodes,
      last: Math.max(...starts)
    }
  }

  const stepDraft = function* (
    node: Extract<OutlineNode, { kind: 'step' | 'call' }>,
    base: Draft,
    mine: readonly Item[],
    whole: boolean
  ): Turns<Draft> {
    const [oldest] = mine
    const newest = mine.at(-1)
    const times = oldest === undefined || newest === undefined ? undefined : { first: oldest.start, last: newest.start }

    if (isDefined(node)) {
      const visits = mine.flatMap(item => (item.visit === undefined ? [] : [item.visit]))
      const drafts: VisitDraft[] = []

      for (const [index, visit] of visits.entries()) {
        const isOver = done || visit.record !== undefined

        // One a `first` kept can run on past the round it started in.
        drafts.push(yield* visitDraft(node, visit, !isOver || (whole && index === visits.length - 1)))
      }

      const latest = drafts.at(-1)

      return {
        ...base,
        ...times,
        names: visits.map(visit => `${prefix}${visit.name}`),
        state: latest?.state ?? 'upcoming',
        ...(latest?.steps === undefined
          ? undefined
          : { steps: latest.steps, broke: latest.steps.some(step => scope.failures.has(step)) }),
        nodes:
          latest?.nodes ?? (yield* overlayScope(node.outline ?? [], [], [], { ...scope, firsts: [] }, prefix, false)),
        ...(drafts.length === 0 ? undefined : { visits: drafts.map(({ last: _last, ...visit }) => visit) }),
        ...(latest === undefined || newest === undefined ? undefined : { last: Math.max(latest.last, newest.start) })
      }
    }

    const journaled = mine.flatMap(item => (item.entry === undefined ? [] : [item.entry]))
    const latest = journaled.at(-1)

    return {
      ...base,
      ...times,
      ...(latest === undefined
        ? undefined
        : {
            state: outlineStateOf(latest.node.status),
            newest: latest.node,
            broke: scope.failures.has(latest.node.id),
            names: journaled.map(entry => `${prefix}${entry.key}`),
            steps: journaled.map(entry => entry.node.id)
          })
    }
  }

  const one = function* (node: OutlineNode, held: Held, whole: boolean): Turns<Draft> {
    const inside = held.get(node)

    const base: Draft = {
      kind: node.kind,
      label: outlineLabel(node),
      state: 'upcoming',
      at: node.at,
      source: node,
      ...(node.kind === 'runtime' ? { nodes: [] } : undefined),
      ...(node.kind === 'runtime' || ('runtime' in node && node.runtime === true) ? { runtime: true } : undefined),
      ...(node.kind === 'call' && node.loop !== undefined ? { loop: node.loop } : undefined)
    }

    if (inside === undefined && !whole) return base
    const mine = (inside ?? []).flatMap(({ node: at, item }) => (at === node ? [item] : []))

    switch (node.kind) {
      case 'step':
      case 'call':
        return yield* stepDraft(node, base, mine, whole)
      case 'branch':
        return {
          ...base,
          ...(node.nodes === undefined ? undefined : { tried: yield* sequence(node.nodes, held, whole) }),
          paths: yield* pathDrafts(node.paths, held, whole)
        }
      case 'all':
      case 'first': {
        const settled = mine.find(item => item.settled !== undefined)?.settled

        return {
          ...base,
          ...(settled === undefined ? undefined : { settled }),
          paths: yield* pathDrafts(
            node.paths,
            held,
            whole,
            new Set(done ? [] : settled?.kept.map(({ entry }) => entry))
          )
        }
      }

      case 'repeat':
      case 'many': {
        const found = rounds(node, held)

        const spans = node.kind !== 'many' || done ? [] : found.map(round => spanOf(round.items))

        const ranSideBySide = found.some(
          ({ items: earlier }, index) =>
            (spans[index + 1]?.seen ?? Number.POSITIVE_INFINITY) < busyUntil(earlier, keptNames)
        )

        const over =
          node.kind === 'many' && node.sequential === true && !ranSideBySide
            ? spans.map((_, index) => index < spans.length - 1)
            : overAmong(spans)

        const visits: NonNullable<Draft['visits']> = []

        for (const [index, round] of found.entries()) {
          yield
          const isOver = done || node.kind === 'repeat' || over[index] === true

          visits.push({
            label: round.label,
            state: 'upcoming',
            nodes: yield* sequence(node.nodes, heldBy(round.placed), whole && (index === found.length - 1 || !isOver)),
            ...(over[index] === true ? { over: true } : undefined)
          })
        }

        return {
          ...base,
          nodes: visits.at(-1)?.nodes ?? (yield* sequence(node.nodes, new Map(), whole)),
          ...(visits.length === 0 ? undefined : { visits })
        }
      }

      case 'phase':
        return { ...base, nodes: yield* sequence(node.nodes, held, whole) }
      case 'end':
        return {
          ...base,
          ...(mine[0] === undefined
            ? undefined
            : { state: endsFailing(node) ? 'failed' : 'succeeded', last: mine[0].start })
        }
      case 'runtime':
        return {
          ...base,
          nodes: mine.flatMap(({ entry }) => (entry === undefined ? [] : [leaf(entry, prefix, scope, false)]))
        }
    }
  }

  const placed = nodesOf(apartOutline)
    .flatMap(node => (items.get(node) ?? []).map((item): PlacedItem => ({ node, item })))
    .toSorted((a, b) => a.item.start - b.item.start)

  yield
  const drafts = yield* sequence(apartOutline, heldBy(placed), whole)

  yield

  place(drafts, unlisted, prefix, scope)

  settleFirsts(drafts, scope.firsts)

  drafts.forEach(finish)
  takeInSilence(drafts, ending?.state === 'succeeded')
  settle(drafts, done)

  return drafts
}

const isDefinedDraft = (node: Draft) => node.source !== undefined && isDefined(node.source)

/** A part's child nodes: what a failure branch tries, its paths' nodes, and its body or fill. */
const childrenOf = (node: Draft): Draft[] => [
  ...(node.tried ?? []),
  ...(node.paths ?? []).flatMap(path => path.nodes),
  ...(node.nodes ?? [])
]

type DraftPath = NonNullable<Draft['paths']>[number]

type VisitDraft = NonNullable<Draft['visits']>[number] & { readonly last: number }

type Placed = { readonly node: Draft; readonly within: Draft[] }

/**
 * Every node of a scope in the order it is written, with no defined Step's own Steps; a repeat's or list's earlier
 * visits, before its latest, only when `earlier`.
 */
const positions = (nodes: Draft[], earlier = false): Placed[] =>
  nodes.flatMap(node => [
    { node, within: nodes },
    ...(isDefinedDraft(node)
      ? []
      : [
          ...positions(node.tried ?? [], earlier),
          ...(node.paths ?? []).flatMap(path => positions(path.nodes, earlier)),
          ...(earlier
            ? (node.visits ?? []).flatMap(visit => (visit.nodes === node.nodes ? [] : positions(visit.nodes, earlier)))
            : []),
          ...positions(node.nodes ?? [], earlier)
        ])
  ])

const isLeaf = (node: Draft) => node.kind === 'step' || node.kind === 'call' || node.kind === 'journaled'

/** Marks the Steps the outline lacks, each after the Step that started last before it, in the sequence that is in. */
const place = (drafts: Draft[], unlisted: readonly Entry[], prefix: string, scope: Scope) => {
  if (unlisted.length === 0) return

  const started = positions(drafts, true)
    .flatMap(({ node, within }) =>
      isLeaf(node) && node.first !== undefined ? [{ node, within, first: node.first }] : []
    )
    .toSorted((a, b) => a.first - b.first)

  let next = 0
  let previous: Placed | undefined

  for (const entry of unlisted.toSorted((a, b) => a.start - b.start)) {
    for (let at = started[next]; at !== undefined && at.first <= entry.start; at = started[next]) {
      previous = at
      next += 1
    }

    const node = leaf(entry, prefix, scope, true)
    const within: Draft[] = previous?.within ?? drafts

    within.splice(previous === undefined ? 0 : within.indexOf(previous.node) + 1, 0, node)
    previous = { node, within }
  }
}

const namesUnder = (nodes: Draft[]) => positions(nodes, true).flatMap(({ node }) => node.names ?? [])

/** Reads each `first` of a scope that settled by its record: the entry that won, and what it stopped as not taken. */
const settleFirsts = (drafts: Draft[], firsts: readonly SettledFirst[]) => {
  if (firsts.length === 0) return
  const stopped = new Set(firsts.flatMap(first => first.stopped.flatMap(({ names }) => names)))

  forgoUnended(drafts, firsts, name => stopped.has(name))

  for (const { node } of positions(drafts, true)) {
    if (node.settled === undefined) continue

    for (const path of node.paths ?? []) {
      const entry = entryOf(path, node.settled)

      if (entry === undefined) continue
      path.entry = entry

      if (entry === 'lost') forgoUnended(path.nodes, firsts)
    }
  }
}

/** What is under the entries of a settled `first` that can have won it. */
const wonNodes = (node: Draft) => {
  const paths = node.paths ?? []
  const won = paths.filter(path => path.entry === 'won')

  return (won.length > 0 ? won : paths.filter(path => path.entry === undefined)).flatMap(path => path.nodes)
}

/** How `settled` left the entry `path` is, by its name, or by the Steps it took when the source does not write that. */
const entryOf = ({ label, nodes }: DraftPath, { winner, stopped, kept }: SettledFirst) => {
  if (label === winner) return 'won'

  if (kept.some(({ entry }) => entry === label)) return 'kept'

  if (stopped.some(({ entry }) => entry === label)) return 'lost'
  const lost = new Set(stopped.flatMap(({ names }) => names))
  const names = namesUnder(nodes)

  return names.length > 0 && names.every(name => lost.has(name)) ? 'lost' : undefined
}

/** Marks the Steps and visits under `nodes` that a `first` stopped, as they had not ended, as not taken. */
const forgoUnended = (
  nodes: Draft[],
  firsts: readonly SettledFirst[],
  isStopped: (name: string) => boolean = () => true
): void => {
  const unended = ({ status, endedAt }: RunGraphNode) =>
    endedAt === undefined || (status === 'stopped' && firsts.some(({ at }) => at === endedAt))

  for (const { node } of positions(nodes, true)) {
    const { names = [] } = node

    if (node.newest !== undefined && unended(node.newest) && isStopped(names.at(-1) ?? '')) node.state = 'not_taken'

    if (!isDefinedDraft(node)) continue

    node.visits?.forEach((visit, index) => {
      if (visit.steps !== undefined || !isStopped(names[index] ?? '')) return
      forgoUnended(visit.nodes, firsts)
      visit.nodes.forEach(finish)
      settle(visit.nodes, true)
      visit.state = 'not_taken'
    })

    node.state = node.visits?.at(-1)?.state ?? node.state
  }
}

/** How closely what an end says is what was returned, closest first. */
const endFits = ['written', 'pattern', 'open', 'none'] as const

const fitOf = (end: OutlineEnd, { state, returned }: Ending): (typeof endFits)[number] => {
  if (state === 'failed' || returned === undefined) return 'written'
  const { statuses } = end

  if (statuses === undefined) return returned.length === 0 && end.runtime !== true ? 'written' : 'open'

  const fitting = statuses
    .map(writtenParts)
    .filter(parts => returned.some(name => filledIn(parts, name, 0) !== undefined))

  if (fitting.some(parts => parts.length === 1)) return 'written'

  if (fitting.some(parts => parts.join('') !== '')) return 'pattern'

  return fitting.length > 0 || end.runtime === true ? 'open' : 'none'
}

const scopeEnd = (ending: Ending): ScopeEnd => ({
  state: ending.state,
  closeness: end =>
    end.caught === true || endsFailing(end) !== (ending.state === 'failed') || fitOf(end, ending) === 'none'
      ? undefined
      : endFits.indexOf(fitOf(end, ending)),
  closenesses: endFits.flatMap((fit, closeness) => (fit === 'none' ? [] : [closeness])),
  mayFallOff: ending.state === 'succeeded' && (ending.returned ?? []).length === 0
})

const latestOf = (nodes: readonly Draft[]) =>
  nodes.reduce<Draft | undefined>(
    (latest, node) =>
      reached(node.state) && (latest === undefined || (node.last ?? 0) >= (latest.last ?? 0)) ? node : latest,
    undefined
  )

/** What a part reads as from its children: waiting on a person, running, or as its latest child ended. */
const aggregate = (nodes: readonly Draft[], unended?: OutlineState): OutlineState => {
  if (nodes.some(node => node.state === 'needs_you')) return 'needs_you'

  if (nodes.some(node => node.state === 'running')) return 'running'

  const latest = latestOf(nodes)

  if (latest === undefined) return 'upcoming'

  return unended ?? latest.state
}

/** Whether a Run left a part as a failure; `open` while the journal does not say. */
type Leaving = 'failing' | 'going on' | 'open'

type Handler = { readonly path: DraftPath; readonly written: OutlinePath }

const handlersOf = ({ source, paths = [] }: Draft): readonly Handler[] =>
  source?.kind === 'branch'
    ? paths.flatMap((path, index) => {
        const written = source.paths[index]

        return written === undefined || written.on === 'success' ? [] : [{ path, written }]
      })
    : []

const isFailingEnd = (node: OutlineNode) => node.kind === 'end' && endsFailing(node)

const goesOnFailing = ({ nodes }: OutlinePath) => nodes.some(isFailingEnd)

const leavingAny = (all: readonly Leaving[]): Leaving =>
  all.includes('failing') ? 'failing' : all.includes('open') ? 'open' : 'going on'

/** Whether the Run returned in `node`: it reached an end there that does not fail, not one of a defined Step's own. */
const returnedIn = (node: Draft): boolean =>
  (node.kind === 'end' && reached(node.state) && !isFailing(node)) ||
  (!isDefinedDraft(node) && childrenOf(node).some(returnedIn))

/** How a Run left `nodes`, or is leaving them; `isPast` when it is surely past them. */
const leaving = (nodes: readonly Draft[], isPast: boolean): Leaving => {
  const latest = latestOf(nodes)

  if (latest === undefined) return 'going on'

  if (nodes.some(returnedIn)) return 'going on'
  const left = leavingNode(latest, isPast)

  if (left !== 'going on') return left
  const ahead = nodes.slice(nodes.indexOf(latest) + 1)
  const failingEnd = ahead.find(isFailing)

  if (failingEnd === undefined) return 'going on'

  if (failingEnd.source?.kind === 'end' && failingEnd.source.afterReturn === true) return 'open'

  return isPast || (ahead[0] === failingEnd && !hasMoreAhead(latest)) ? 'failing' : 'open'
}

const isFailing = ({ source }: Draft) => source !== undefined && isFailingEnd(source)

/** Whether a Run may still ask for a Step in a part that none has failed in. */
const hasMoreAhead = (node: Draft): boolean => {
  const inSequence = (nodes: readonly Draft[]): boolean => {
    const latest = latestOf(nodes)

    return latest === undefined ? nodes.length > 0 : latest !== nodes.at(-1) || hasMoreAhead(latest)
  }

  switch (node.source?.kind) {
    case 'repeat':
    case 'many':
      return true
    case 'all':
      return (node.paths ?? []).some(path => inSequence(path.nodes))
    case 'branch': {
      const taken = (node.paths ?? []).filter(path => path.taken)

      return taken.length > 0 ? taken.some(path => inSequence(path.nodes)) : inSequence(node.tried ?? [])
    }

    default:
      return false
  }
}

const leavingNode = (node: Draft, isPast: boolean): Leaving => {
  if (node.state === 'running' || node.state === 'needs_you') return isPast ? 'going on' : 'open'

  if (node.kind === 'end') return isFailing(node) ? 'failing' : 'going on'

  if (node.broke !== undefined) return node.broke ? 'failing' : 'going on'

  if (node.tried !== undefined) return leavingTried(node, isPast)

  switch (node.source?.kind) {
    case 'repeat': {
      const left = leaving(node.nodes ?? [], isPast)

      return left === 'failing' && !isPast && !isWritten(node.source) ? 'open' : left
    }

    case 'many':
      return leavingAny((node.visits ?? []).map(visit => leaving(visit.nodes, isPast)))
    case 'all':
      return leavingAny((node.paths ?? []).map(path => leaving(path.nodes, isPast)))
    case 'first':
      return node.settled === undefined
        ? leavingAny((node.paths ?? []).map(path => leaving(path.nodes, isPast)))
        : leaving(wonNodes(node), isPast)
    case 'branch':
      return leavingAny((node.paths ?? []).filter(path => path.taken).map(path => leaving(path.nodes, isPast)))
    default:
      return leaving(childrenOf(node), isPast)
  }
}

/** The failing end a Run left `nodes` through, when it surely reached one. */
const failingEndOf = (nodes: readonly Draft[]): Draft | undefined => {
  const latest = latestOf(nodes)

  if (latest === undefined) return undefined

  if (leavingNode(latest, true) !== 'failing') return nodes.slice(nodes.indexOf(latest) + 1).find(isFailing)

  if (latest.source?.kind === 'end') return latest

  if (latest.broke !== undefined) return undefined
  const taken = (latest.paths ?? []).filter(path => path.taken).flatMap(path => path.nodes)

  if (latest.tried !== undefined) return failingEndOf(taken.length > 0 ? taken : latest.tried)

  return failingEndOf(latest.source?.kind === 'branch' ? taken : childrenOf(latest))
}

/** The tag of the failure a Run left `nodes` with, when an end it reached there writes it. */
const failureOf = (nodes: readonly Draft[]): string | undefined => {
  const end = failingEndOf(nodes)?.source

  return end?.kind === 'end' ? end.failure : undefined
}

/** Whether code that runs `nodes` asks for a Step before it can be done with them. */
const mustAsk = (nodes: readonly OutlineNode[]): boolean => {
  for (const node of nodes) {
    switch (node.kind) {
      case 'step':
      case 'call':
        if (node.afterReturn !== true && node.names.some(name => name !== '')) return true
        break
      case 'end':
        return false
      case 'all':
        if (node.paths.some(path => mustAsk(path.nodes))) return true
        break
      case 'branch':
        if (node.nodes !== undefined) {
          if (mustAsk(node.nodes)) return true
        } else if (hasOtherwise(node.paths) && node.paths.every(path => mustAsk(path.nodes))) return true

        break
      default:
        break
    }
  }

  return false
}

/** The handlers of `node` that can have taken a failure tagged `failure`, as none of them shows a Step. */
const ableToTake = (node: Draft, failure: string | undefined) =>
  handlersOf(node).filter(
    ({ written }) =>
      !mustAsk(written.nodes) &&
      (failure === undefined || catchesAll([written]) || written.label.split(' | ').includes(failure))
  )

/** Whether a handler of `node` keeps what fails in it from going on to a handler around it. */
const catchesAround = (node: Draft) => handlersOf(node).some(({ written }) => !goesOnFailing(written))

/** How a Run left a failure branch: what it tried when that did not fail, else the handler that took it. */
const leavingTried = (node: Draft, isPast: boolean): Leaving => {
  const tried = leaving(node.tried ?? [], isPast)
  const taken = (node.paths ?? []).filter(path => path.taken)

  if (taken.length > 0) {
    const left = leaving(
      taken.flatMap(path => path.nodes),
      isPast
    )

    const isSilent = taken.every(path => !path.nodes.some(inner => reached(inner.state)))

    return isSilent && handlersOf(node).some(({ path, written }) => path.taken && goesOnFailing(written))
      ? 'failing'
      : left
  }

  if (tried !== 'failing') return tried

  if (isPast) {
    const failure = failureOf(node.tried ?? [])
    const able = ableToTake(node, failure).map(({ written }) => written)

    if (able.every(goesOnFailing)) return 'failing'

    return able.every(written => !goesOnFailing(written)) && (failure !== undefined || catchesAll(able))
      ? 'going on'
      : 'open'
  }

  const handlers = handlersOf(node).map(({ written }) => written)

  if (handlers.some(({ nodes }) => nodes.length > (nodes.some(isFailingEnd) ? 1 : 0))) return 'open'

  return handlers.every(goesOnFailing) ? 'failing' : 'open'
}

/**
 * The handler that took what `node` tried with nothing to show for it, when that surely failed into it; `enclosed` when
 * a handler around `node` can have taken the failure instead, as none can once the Run went on right after it.
 */
const takenInSilence = (node: Draft, isPast: boolean, enclosed: boolean) => {
  if (node.paths?.some(path => path.taken) === true || leaving(node.tried ?? [], isPast) !== 'failing') return undefined
  const failure = failureOf(node.tried ?? [])
  const [handler, ...others] = isPast ? ableToTake(node, failure) : handlersOf(node)

  if (handler === undefined || others.length > 0) return undefined
  const isTotal = catchesAll([handler.written])

  if (goesOnFailing(handler.written) && !isTotal) return undefined

  if (!isPast) return isEmpty(handler) && isTotal ? handler.path : undefined

  return isTotal || failure !== undefined || !enclosed ? handler.path : undefined
}

const isEmpty = ({ written }: Handler) => written.nodes.length === 0

/**
 * Marks each handler a Run went through without a Step in it; `isPast` when it went on from the last of `nodes`, and
 * `enclosed` when a handler around them can take what fails there.
 */
const takeInSilence = (nodes: readonly Draft[], isPast: boolean, enclosed = false): void => {
  nodes.forEach((node, index) => {
    if (!reached(node.state) || isDefinedDraft(node)) return
    const wentPast = nodes.slice(index + 1).some(next => reached(next.state))
    const isPastNode = isPast || wentPast
    const within = enclosed && !wentPast
    const visits = node.visits ?? []

    for (const [at, visit] of visits.entries()) {
      const wentOn =
        node.source?.kind === 'repeat' ? at < visits.length - 1 && isWritten(node.source) : visit.over === true

      takeInSilence(visit.nodes, isPastNode || wentOn, within && !wentOn)
    }

    if (visits.length === 0) takeInSilence(node.nodes ?? [], isPastNode, within)
    const wentOn = node.paths?.some(path => path.taken) === true && node.tried !== undefined

    takeInSilence(node.tried ?? [], isPastNode && !wentOn, within || catchesAround(node))

    for (const path of node.paths ?? [])
      takeInSilence(path.nodes, isPastNode && path.taken && path.entry !== 'lost', within)

    if (node.tried === undefined) return
    const handler = takenInSilence(node, isPastNode, within)

    if (handler === undefined) return
    handler.taken = true
    const end = failingEndOf(node.tried ?? [])

    if (end !== undefined && !reached(end.state)) end.state = 'failed'
  })
}

/** Works out each part's state, and the time of its newest Step, from its children. */
const finish = (node: Draft): void => {
  if (isDefinedDraft(node)) return
  const children = childrenOf(node)

  children.forEach(finish)

  for (const path of node.paths ?? [])
    path.taken = path.entry === 'won' || (path.entry !== 'lost' && path.nodes.some(inner => reached(inner.state)))

  if (node.kind === 'repeat' || node.kind === 'many') {
    for (const visit of node.visits ?? []) {
      if (visit.nodes !== node.nodes) visit.nodes.forEach(finish)
      visit.state = aggregate(visit.nodes)
    }

    const visited = (node.visits ?? []).flatMap(visit => visit.nodes)

    node.state = aggregate(visited)
    node.last = latestOf(visited)?.last

    return
  }

  if (node.kind === 'step' || node.kind === 'call' || node.kind === 'journaled' || node.kind === 'end') return

  if (node.settled !== undefined) {
    const won = wonNodes(node)
    const latest = latestOf(won)

    node.state = latest === undefined ? 'succeeded' : aggregate(won)
    node.last = latest?.last ?? Date.parse(node.settled.at)

    return
  }

  node.state = aggregate(children)
  node.last = latestOf(children)?.last
}

const forgo = (node: Draft): void => {
  if (node.state === 'upcoming') node.state = 'not_taken'

  for (const inner of childrenOf(node)) forgo(inner)

  for (const visit of node.visits ?? []) {
    if (visit.state === 'upcoming') visit.state = 'not_taken'

    if (visit.nodes !== node.nodes) visit.nodes.forEach(forgo)
  }
}

/**
 * Marks what a Run will no longer reach as not taken: everything once it settled, a node a later one passed, the paths
 * beside the branch side taken, what a repeat's earlier rounds skipped, and what a list's items that are over skipped.
 */
const settle = (nodes: readonly Draft[], done: boolean): void => {
  nodes.forEach((node, index) => {
    const passed = done || nodes.slice(index + 1).some(next => reached(next.state))

    if (!reached(node.state)) {
      if (passed) forgo(node)

      return
    }

    if (isDefinedDraft(node)) return

    const taken = (node.paths ?? []).some(path => path.taken)

    if (node.tried !== undefined) settle(node.tried, passed || taken)

    for (const path of node.paths ?? [])
      settle(
        path.nodes,
        passed || path.entry === 'won' || path.entry === 'lost' || (taken && !path.taken && node.kind === 'branch')
      )

    for (const visit of node.visits ?? []) {
      const latest = visit.nodes === node.nodes
      const left = passed || (!latest && (node.kind === 'many' ? visit.over === true : true))

      if (!latest) settle(visit.nodes, left)

      if (left && !reached(visit.state)) visit.state = 'not_taken'
    }

    if (node.nodes !== undefined) settle(node.nodes, passed)
  })
}

/** `nodes` with each run of them the source has in one phase held by it again. */
const stripped = (nodes: readonly Draft[]): RunOutlineNode[] => {
  let hasPhase = false

  for (let i = 0; i < nodes.length; i += 1) {
    const source = nodes[i]?.source

    if (source !== undefined && phaseOf.has(source)) {
      hasPhase = true
      break
    }
  }

  if (!hasPhase) return nodes.map(strip)

  const groups: { readonly phase: OutlinePhase | undefined; readonly nodes: Draft[] }[] = []

  for (const node of nodes) {
    const last = groups.at(-1)
    const phase = node.source === undefined ? last?.phase : phaseOf.get(node.source)

    if (last !== undefined && last.phase === phase) last.nodes.push(node)
    else groups.push({ phase, nodes: [node] })
  }

  return groups.flatMap(({ phase, nodes: held }) => {
    const inner = held.map(strip)

    if (phase === undefined) return inner
    const state = held.every(node => node.state === 'not_taken') ? 'not_taken' : aggregate(held)

    return [{ kind: phase.kind, label: outlineLabel(phase), state, at: phase.at, nodes: inner }]
  })
}

const strip = (node: Draft): RunOutlineNode => {
  const {
    last: _last,
    first: _first,
    source: _source,
    newest: _newest,
    broke: _broke,
    names: _names,
    settled: _settled,
    tried,
    paths,
    nodes,
    visits,
    ...rest
  } = node

  return {
    ...rest,
    ...(tried === undefined ? undefined : { tried: stripped(tried) }),
    ...(paths === undefined
      ? undefined
      : { paths: paths.map(({ entry: _entry, ...path }) => ({ ...path, nodes: stripped(path.nodes) })) }),
    ...(nodes === undefined ? undefined : { nodes: stripped(nodes) }),
    ...(visits === undefined
      ? undefined
      : { visits: visits.map(({ over: _over, ...visit }) => ({ ...visit, nodes: stripped(visit.nodes) })) })
  }
}

export type ReturnedRun = { readonly status: Run['status']; readonly output: unknown }

/** What of the value a Run's `run` returned can name the end that returned it. */
const decodeNamed = Schema.decodeUnknownOption(
  Schema.Struct({ status: Schema.optionalKey(Schema.Unknown), _tag: Schema.optionalKey(Schema.Unknown) })
)

/** What an Activity a Kitman Step runs is named under, and the Steps it runs for; an author's own has only its name. */
export const launchPrefixes: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    agent_work: ['agentWorkAs', ...launchedAgent],
    ask: ['ask', 'suggestVerification'],
    asker_reply: ['ask'],
    asker_writing: ['ask'],
    action: ['action'],
    call: ['call', 'childRetried'],
    converse: ['converse'],
    open_conversation: ['converse'],
    callable_loops: ['callableLoops'],
    wait_for: ['waitFor', 'pipelineMoved'],
    verify: ['verify'],
    command: ['command'],
    change_request: ['changeRequest'],
    write_back: ['writeBack'],
    artifact: ['artifact'],
    file: ['file'],
    page_sections: ['pageSections'],
    note: ['note'],
    comment: ['comment'],
    create_tasks: ['createTasks', 'alertTask', 'followUp', 'splitOff'],
    integration_branch: ['deliveryBase'],
    branch: ['branch', 'integrationBranch'],
    merge_change_request: ['mergeChangeRequest'],
    branch_pipeline: ['branchPipeline'],
    merge_queue: ['mergeQueue'],
    enqueue_change_request: ['enqueueChangeRequest'],
    dequeue_change_request: ['dequeueChangeRequest'],
    approve_change_request: ['approveChangeRequest'],
    close_change_request: ['closeChangeRequest'],
    discard_branch: ['discardBranch'],
    delete_branch: ['deleteBranch'],
    run_telemetry: ['runTelemetry'],
    comparison_tasks: ['comparisonTasks'],
    rerun_pipeline: ['rerunPipeline'],
    report_pipeline: ['reportPipeline'],
    release: ['release'],
    record_release: ['recordRelease'],
    prepare_command_release: ['prepareCommandRelease'],
    verify_command_release: ['verifyCommandRelease'],
    record_deploy: ['recordDeploy'],
    deploy_target: ['deployTarget'],
    live_branches: ['liveBranches'],
    claim_offers: ['claimOffers'],
    task_criteria: ['taskCriteria'],
    run_file_room: ['runFileRoom'],
    task_split: ['taskSplit'],
    pm_standing: ['pmStanding'],
    blockers_in_base: ['blockersInBase'],
    similar: ['similar'],
    finding_fates: ['findingFates'],
    suggest_relations: ['suggestRelations'],
    list_missions: ['listMissions'],
    get_mission: ['getMission'],
    mission_standing: ['missionStanding'],
    mission_work: ['missionWork'],
    move_target_date: ['moveTargetDate'],
    recover_run: ['recoverRun'],
    claim_mission_pm: ['claimMissionPm'],
    release_mission_pm: ['releaseMissionPm'],
    retry_run: ['retryRun'],
    pm_run_of: ['pmRunOf'],
    pm_answer: ['pmAnswer'],
    hand_on: ['handOn'],
    pass_turn: ['passTurn'],
    pm_question_grounds: ['pmQuestionGrounds'],
    decision_write_back_grounds: ['decisionWriteBackGrounds'],
    apply_decision_write_backs: ['applyDecisionWriteBacks'],
    mission_catch_up: ['missionCatchUp'],
    failure_standing: ['failureStanding'],
    proposal_grounds: ['proposalGrounds'],
    pm_conversation_grounds: ['pmConversationGrounds'],
    propose_mission: ['proposeMission'],
    revise_mission_proposal: ['reviseMissionProposal'],
    withdraw_mission_proposal: ['withdrawMissionProposal'],
    proposal_comments: ['proposalComments'],
    reply_to_proposal: ['replyToProposal'],
    record_proposal_round: ['recordProposalRound'],
    start_gate: ['startGate'],
    activate_mission: ['activateMission'],
    park_task: ['parkTask'],
    diagnosis_grounds: ['diagnosisGrounds'],
    narrow_task: ['narrowTask'],
    stop_idle_run: ['stopIdleRun'],
    landing_grounds: ['landingGrounds'],
    propose_lesson: ['proposeLesson'],
    file_kitman_bug: ['fileKitmanBug'],
    send_kitman_bug: ['sendKitmanBug'],
    confirm_kitman_bug: ['confirmKitmanBug'],
    block_on_feedback: ['blockOnFeedback'],
    unpark_tasks: ['unparkTasks'],
    release_backlog: ['releaseBacklog'],
    open_question: ['openQuestion'],
    withdraw: ['withdraw'],
    withdraw_question: ['withdrawQuestion'],
    proposal: ['proposal'],
    next_events: ['nextEvents'],
    next_events_again: ['nextEvents'],
    start_child: ['startChild'],
    stop_child: ['stopChild'],
    pause_child: ['pauseChild'],
    resume_child: ['resumeChild'],
    child_runs: ['childRuns'],
    start_run: ['startRun'],
    run_result: ['runResult'],
    run_artifact: ['runArtifact'],
    merged_change_request: ['mergedChangeRequest'],
    record_revert: ['recordRevert'],
    transcripts: ['transcripts'],
    propose: ['propose'],
    project_activity: ['projectActivity'],
    draft_update: ['draftUpdate'],
    record_measure: ['recordMeasure'],
    pipeline_status: ['pipelineStatus'],
    review_threads: ['reviewThreads'],
    open_change_requests: ['openChangeRequests'],
    own_change_requests: ['ownChangeRequests'],
    measure: ['measure'],
    claim: ['claim'],
    let_go: ['letGo'],
    claim_end: [],
    deploy: ['runDeploy'],
    profile: ['pipelineStatus'],
    release_build: ['releaseBuild'],
    resolve: ['resolveRevisions'],
    compare: ['compare'],
    surfaces: ['surfaces'],
    changed_surfaces: ['changedSurfaces'],
    deleted_files: ['deletedFiles'],
    capture: ['capture', 'captureBaseline'],
    profile_change: ['profileChange'],
    train: ['buildTrain'],
    versions: ['versions'],
    sync: ['syncBase', 'syncBaseCleanly'],
    apply: ['applyChange'],
    step: [],
    stop: ['childRetryDropped']
  })
)

/** A scope's nodes in the order they are written, with no defined Step's own. */
const nodesOf = (outline: readonly OutlineNode[]): readonly OutlineNode[] =>
  outline.flatMap(node => [node, ...sequencesOf(node).flatMap(nodesOf)])

/** Whether a lent Step of `steps` can be named `key` in `outline`, or in a visit there that `key` names it under. */
const asksFor = (outline: readonly OutlineNode[], steps: readonly string[], key: string): boolean =>
  nodesOf(outline).some(node => {
    const named = (names: readonly string[]) => names.some(name => filledIn(writtenParts(name), key, 1) !== undefined)

    if (node.kind === 'call') return steps.includes('call') && named(node.names)

    if (node.kind !== 'step') return false

    if (node.defined !== true) return steps.includes(node.step) && named([...node.names, ...namedLater(node)])
    const visit = visitPattern(node.step).exec(key)?.[0]

    return (
      visit !== undefined &&
      key[visit.length] === '/' &&
      asksFor(node.outline ?? [], steps, key.slice(visit.length + 1))
    )
  })

/** An Activity's name under the visit it ran in, where `deploy/count` can also be one of an author's own in `deploy`. */
export const activityKeyIn = (outline: LoopOutline) => {
  const defined = new Set(nodesOf(outline).flatMap(node => (isDefined(node) ? [node.step] : [])))

  return (name: string) => {
    const launch = launchOf(name)

    if (launch === undefined) return name
    const { prefix, steps, key } = launch

    return defined.has(prefix) && !asksFor(outline, steps, key) ? name : key
  }
}

export const launchOf = (name: string) => {
  const prefix = name.slice(0, Math.max(0, name.indexOf('/')))
  const steps = launchPrefixes.get(prefix)

  return steps === undefined ? undefined : { prefix, steps, key: name.slice(prefix.length + 1) }
}

/** Whether a journal name is a lent Step's launch or deferred that `outline` takes, not an author's Activity named like one. */
export const takesLentStep = (outline: LoopOutline, name: string) => {
  const launch = launchOf(name)

  return launch !== undefined && asksFor(outline, launch.steps, launch.key)
}

const settledStatuses: readonly Run['status'][] = ['completed', 'failed', 'expired', 'canceled']

/**
 * A Loop's outline with a Run's journal laid over it (ADR-0102): each node upcoming, running, waiting on a person,
 * succeeded, failed or not taken, as the Steps the Run reached say. A Step is matched to the node by its name as
 * written, so `redraft:${round}` is each round's. Without a Run, every node is upcoming. `failures` holds the id of
 * each Step that resolved as a failure, as a red check does not; by default, of each that reads failed. `phases`, the
 * ones the Run entered, tell apart a Step written both in a phase and outside it.
 */
export const runOutline = (...laid: Parameters<typeof runOutlineInTurns>): RunOutlineNode[] =>
  inOneGo(runOutlineInTurns(...laid))

/** `runOutline`, a turn at a time. */
export const runOutlineInTurns = function* (
  outline: LoopOutline,
  nodes: readonly RunGraphNode[] = [],
  run?: ReturnedRun,
  firsts: readonly SettledFirst[] = [],
  failures: ReadonlySet<string> = new Set(nodes.flatMap(node => (node.status === 'failed' ? [node.id] : []))),
  phases: readonly RunPhase[] = []
): Turns<RunOutlineNode[]> {
  const settled = run !== undefined && settledStatuses.includes(run.status)
  const entries: Entry[] = []
  const records: Entry[] = []

  const activityKey = activityKeyIn(outline)
  const stops = new Set(firsts.map(({ name }) => `stop/${name}`))

  for (const node of nodes) {
    const start = Date.parse(node.startedAt)

    if (node.kind === 'activity' && stops.has(node.name)) continue

    if (node.kind !== 'activity') {
      entries.push({ node, key: node.name, start })
      continue
    }

    if (node.name.startsWith('step/')) records.push({ node, key: node.name.slice('step/'.length), start })
    else entries.push({ node, key: activityKey(node.name), start })
  }

  const state = run?.status === 'completed' ? 'succeeded' : run?.status === 'failed' ? 'failed' : undefined
  const named = Option.getOrUndefined(decodeNamed(run?.output))
  const returned = [named?.status, named?._tag].filter(Predicate.isString)
  const ending: Ending | undefined = state === undefined ? undefined : { state, returned }

  const inOrder = firsts.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at))

  const phasesEntered = new Map(phases.toReversed().map(({ title, enteredAt }) => [title, Date.parse(enteredAt)]))
  const scope: Scope = { settled, firsts: inOrder, failures, phasesEntered }
  const drafts = yield* overlayScope(outline, entries, records, scope, '', settled, ending)

  yield

  return stripped(drafts)
}

/** The phase that holds each node `apart` took out of one. */
const phaseOf = new WeakMap<OutlineNode, OutlinePhase>()

/**
 * The outline with every node an object of its own, as one drawn in two places has to be, and each phase's nodes in its
 * place, so the journal is laid over them as if the Loop marked none.
 */
const apart = (nodes: readonly OutlineNode[]): OutlineNode[] =>
  nodes.flatMap((node): OutlineNode | OutlineNode[] => {
    switch (node.kind) {
      case 'phase': {
        const held = apart(node.nodes)

        for (const inner of held) phaseOf.set(inner, node)

        return held
      }

      case 'branch':
        return {
          ...node,
          ...(node.nodes === undefined ? undefined : { nodes: apart(node.nodes) }),
          paths: node.paths.map(path => ({ ...path, nodes: apart(path.nodes) }))
        }
      case 'all':
      case 'first':
        return { ...node, paths: node.paths.map(path => ({ ...path, nodes: apart(path.nodes) })) }
      case 'repeat':
      case 'many':
        return { ...node, nodes: apart(node.nodes) }
      default:
        return { ...node }
    }
  })

/** The title of the phase around each node of an outline `apart` gave. */
const phasesAround = (outline: readonly OutlineNode[]): ReadonlyMap<OutlineNode, string> => {
  const around = new Map<OutlineNode, string>()

  const walk = (nodes: readonly OutlineNode[], outer: string | undefined) => {
    for (const node of nodes) {
      const title = outer ?? phaseOf.get(node)?.title

      if (title !== undefined) around.set(node, title)

      for (const inner of sequencesOf(node)) walk(inner, title)
    }
  }

  walk(outline, undefined)

  return around
}

const stateWords: Record<OutlineState, string> = {
  upcoming: 'upcoming',
  running: 'running',
  needs_you: 'needs you',
  succeeded: 'succeeded',
  failed: 'failed',
  not_taken: 'not taken'
}

export const outlineStateWords = (state: OutlineState) => stateWords[state]

/** How a node reads on one line: its label, how many times it ran, and that the outline lacks it. */
export const runOutlineNodeText = (node: RunOutlineNode) =>
  [
    node.label,
    node.visits !== undefined && (node.kind === 'repeat' || node.kind === 'many' || node.visits.length > 1)
      ? `ran ${node.visits.length} ${node.visits.length === 1 ? 'time' : 'times'}`
      : undefined,
    node.unlisted === true ? 'not in the outline' : undefined
  ]
    .filter(part => part !== undefined)
    .join(', ')

/** The outline with each node's state, one node a line, as `kitman run show` prints it. */
export const runOutlineText = (outline: readonly RunOutlineNode[]): string => {
  const lines: string[] = []

  const write = (nodes: readonly RunOutlineNode[], depth: number) => {
    const indent = '  '.repeat(depth)

    for (const node of nodes) {
      lines.push(`${indent}- ${runOutlineNodeText(node)}: ${stateWords[node.state]}`)

      if (node.tried !== undefined) {
        lines.push(`${indent}  - tried:`)
        write(node.tried, depth + 2)
      }

      for (const path of node.paths ?? []) {
        lines.push(`${indent}  - ${path.label}${path.taken ? ' (taken)' : ''}:`)
        write(path.nodes, depth + 2)
      }

      write(node.nodes ?? [], depth + 1)
    }
  }

  write(outline, 0)

  return lines.join('\n')
}
