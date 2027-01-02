import {
  catchesAll,
  endsFailing,
  hasOtherwise,
  type OutlineBranch,
  type OutlineEnd,
  type OutlineNode
} from './loop-outline'
import {
  firstsBefore,
  readBranch,
  type BranchReading,
  type FirstBefore,
  type FirstSettled
} from './run-outline-condition'
import { inOneGo, type Turns } from './turns'

/** One thing the journal says happened in a scope: a Step, a defined Step's visit, or a `first` that settled. */
export type Happening = {
  readonly name: string
  readonly start: number
  /** When it ended; undefined while it has not, or that is not known. */
  readonly ended?: number
  /** It is known not to have ended. */
  readonly running?: boolean
  /** It ended as a failure, which the code goes on past only where it handles it. */
  readonly failed?: boolean
  /** It ended as a failure, or was stopped. */
  readonly stuck?: boolean
  /** The first part of its name the code left to run time, such as a list item's key. */
  readonly capture?: string
  readonly options: readonly HappeningOption[]
  /** For a `first` that settled, its winner, and the entry that took each name its stopped and kept entries had. */
  readonly settles?: FirstSettled & { readonly taken: ReadonlyMap<string, string> }
  /** When a `first` kept it running, so that the Loop may ask for it again. */
  readonly keptAt?: number
  /** No node is named as it is, so it is in a run-time part or the outline lacks it. */
  readonly unnamed?: boolean
}

/** A node whose name as written it fits, and what each `${…}` in that name stands for. */
export type HappeningOption = {
  readonly node: OutlineNode
  readonly filled: ReadonlyMap<string, string>
  /** It is a later ask at the node, which asks more than once. */
  readonly again?: boolean
}

export type Placement<H extends Happening> = {
  readonly happening: H
  readonly node: OutlineNode
  /** When the Run asked for it here, which is again when a `first` kept it. */
  readonly start: number
  readonly capture?: string
  /** The round of each repeat around the node, and the visit of each list. */
  readonly rounds: ReadonlyMap<OutlineNode, number>
}

export type Aligned<H extends Happening> = {
  readonly placements: readonly Placement<H>[]
  /** The end a scope that is over reached. */
  readonly end?: Omit<Placement<H>, 'happening'>
}

const noSequences: readonly (readonly OutlineNode[])[] = []

const sequencesCache = new WeakMap<OutlineNode, readonly (readonly OutlineNode[])[]>()

/** A node's child sequences in its own scope, which stop at a defined Step's own outline. */
export const sequencesOf = (node: OutlineNode): readonly (readonly OutlineNode[])[] => {
  const cached = sequencesCache.get(node)

  if (cached !== undefined) return cached
  let result: readonly (readonly OutlineNode[])[]

  switch (node.kind) {
    case 'branch':
      result = [...(node.nodes === undefined ? [] : [node.nodes]), ...node.paths.map(path => path.nodes)]
      break
    case 'all':
    case 'first':
      result = node.paths.map(path => path.nodes)
      break
    case 'repeat':
    case 'many':
    case 'phase':
      result = [node.nodes]
      break
    default:
      result = noSequences
      break
  }

  sequencesCache.set(node, result)

  return result
}

type Frame = {
  readonly sequence: readonly OutlineNode[]
  readonly node: OutlineNode
  readonly index: number
  /** Which of its container's sequences this is. */
  readonly side: number
}

type Reached<H extends Happening> = {
  readonly index: number
  readonly within?: Within<H>
  /** Of a Step that failed there, when. */
  readonly failedAt?: number
  /** Of a Step there, when it ended. */
  readonly until?: number
  /** Of a Step there that the code goes on from only as a failure. */
  readonly stuck?: boolean
  /** Where in the order they happened the Step there is. */
  readonly order?: number
  /** The `first`s each node before it settled, by its index. */
  readonly won?: Won
}

/** The `first`s a node settled, the latest first. */
type Winners = readonly FirstSettled[]

type Won = ReadonlyMap<number, Winners>

type Within<H extends Happening> =
  | {
      readonly kind: 'one'
      readonly side: number
      readonly reached: Reached<H>
      /** Of a side taken after what the branch tried, the `first`s that settled. */
      readonly triedWon?: Winners
    }
  | {
      readonly kind: 'beside'
      readonly sides: ReadonlyMap<number, Alternatives<H>>
      /** The side each Step placed here is on. */
      readonly names: ReadonlyMap<string, number>
      readonly settled: boolean
      readonly won?: FirstSettled
    }
  | {
      readonly kind: 'round'
      readonly round: number
      readonly reached: Reached<H>
      /** What the variable its header declares is in this round. */
      readonly value: string | undefined
      readonly earlier: Earlier
      /** What each `${…}` stood for in the names of this round's Steps, and of those of the rounds before. */
      readonly filled: Filled
      readonly before: Before
      readonly wonBefore: Winners
    }
  | {
      readonly kind: 'visits'
      readonly visits: Visits<H>
      /** The key of the visit a Step was placed in last. */
      readonly latest: string
      /** When the last Step placed here ended, and whether two visits are known to have run at once. */
      readonly busyUntil: number
      readonly sideBySide: boolean
    }

/**
 * The ways one list item, or one path of several side by side, can have gone, the likeliest first at no cost. They are
 * held apart from other items' and paths', as none depends on another.
 */
type Alternatives<H extends Happening> = readonly Way<H>[]

type Visit<H extends Happening> = { readonly id: number; readonly ways: Alternatives<H> }

/** A list's visits by their key, in shards so that a long list is not copied whole for each Step. */
type Visits<H extends Happening> = readonly ReadonlyMap<string, Visit<H>>[]

const shards = 64

const shardOf = (key: string) => {
  let hash = 0

  for (let index = 0; index < key.length; index += 1) hash = (hash * 31 + key.charCodeAt(index)) % 65_521

  return hash % shards
}

const noVisits: Visits<never> = Array.from({ length: shards }, () => new Map<string, Visit<never>>())

const visitIn = <H extends Happening>(visits: Visits<H>, key: string) => visits[shardOf(key)]?.get(key)

/** Some of the visits that started last, the one at `latest` first of all. */
const latestVisits = function* <H extends Happening>(visits: Visits<H>, latest: string) {
  const first = visitIn(visits, latest)

  if (first !== undefined) yield [latest, first] as const
  yield* visits
    .flatMap(shard => [...shard])
    .filter(([key]) => key !== latest)
    .toSorted(([, { id }], [, other]) => other.id - id)
    .slice(0, mostVisits - 1)
}

const mostVisits = 16

const withVisitIn = <H extends Happening>(visits: Visits<H>, key: string, visit: Visit<H>): Visits<H> =>
  visits.with(shardOf(key), new Map([...(visits[shardOf(key)] ?? []), [key, visit]]))

const withoutVisitIn = <H extends Happening>(visits: Visits<H>, key: string): Visits<H> =>
  visits.with(shardOf(key), new Map([...(visits[shardOf(key)] ?? [])].filter(([other]) => other !== key)))

/** What the variable a repeat's header declares was in each earlier round, latest first. */
type Earlier = { readonly value: string; readonly before: Earlier } | undefined

const wasEarlier = (earlier: Earlier, value: string) => {
  for (let at = earlier; at !== undefined; at = at.before) if (at.value === value) return true

  return false
}

type Rounds = ReadonlyMap<OutlineNode, number>

type Filled = ReadonlyMap<string, ReadonlySet<string>>

/** What a repeat's rounds filled in last, and which of those differ from round to round. */
type Before = { readonly filled: Filled; readonly varying: ReadonlySet<string> }

/** Which round of each repeat around it, and which list item, a node is in. */
type Place = {
  readonly at: Rounds
  readonly item: string | undefined
  /** What the rounds around it filled in so far, and earlier ones of the same repeat. */
  readonly rounds: readonly {
    readonly filled: Filled
    readonly variable?: string | undefined
    readonly earlier: Earlier
    readonly before: Before
  }[]
}

/** What was placed, as a tree so that ways share what they have in common. */
type Trail<H extends Happening> =
  | { readonly placement: Placement<H> & { readonly order: number }; readonly before: Trail<H> }
  | { readonly both: readonly Trail<H>[] }
  /** Worked out only for the way found in the end. */
  | { readonly later: () => Trail<H> }
  /** Ancestor repeat rounds stamped onto a cached subtree trail only when flattened. */
  | { readonly withRounds: Rounds; readonly inner: Trail<H> }
  | undefined

const joined = <H extends Happening>(first?: Trail<H>, second?: Trail<H>, ...rest: readonly Trail<H>[]): Trail<H> => {
  if (rest.length === 0) {
    if (first === undefined) return second

    if (second === undefined) return first

    return { both: [first, second] }
  }

  const both: Trail<H>[] = []

  if (first !== undefined) both.push(first)

  if (second !== undefined) both.push(second)

  for (let i = 0; i < rest.length; i += 1) {
    const trail = rest[i]

    if (trail !== undefined) both.push(trail)
  }

  return both.length > 1 ? { both } : both[0]
}

const placementsIn = <H extends Happening>(from: Trail<H>) => {
  const found: (Placement<H> & { readonly order: number })[] = []
  const pending: { readonly trail: Trail<H>; readonly rounds?: Rounds }[] = [{ trail: from }]

  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const { trail, rounds } = item

    if (trail === undefined) continue

    if ('both' in trail)
      for (const part of trail.both) pending.push(rounds === undefined ? { trail: part } : { trail: part, rounds })
    else if ('later' in trail)
      pending.push(rounds === undefined ? { trail: trail.later() } : { trail: trail.later(), rounds })
    else if ('withRounds' in trail)
      pending.push({
        trail: trail.inner,
        rounds: rounds === undefined ? trail.withRounds : new Map([...rounds, ...trail.withRounds])
      })
    else {
      found.push(
        rounds === undefined || rounds.size === 0
          ? trail.placement
          : { ...trail.placement, rounds: new Map([...rounds, ...trail.placement.rounds]) }
      )
      pending.push(rounds === undefined ? { trail: trail.before } : { trail: trail.before, rounds })
    }
  }

  return found.toSorted((a, b) => a.order - b.order)
}

type Move<H extends Happening> = {
  readonly cost: number
  readonly reached: Reached<H>
  readonly trail: Trail<H>
}

/** A Step a `first` kept, where the Run asks for it again. */
type Asked<H extends Happening> = { readonly happening: H; readonly node: OutlineNode; readonly at: Rounds }

/** A way on without asking for a Step the journal does not hold, but for `skipped` of them. */
type Route<H extends Happening> = {
  readonly skipped: number
  /** How many sides it takes that the winner of a `first` speaks against. */
  readonly against: number
  /** How far out of the way it goes, between ways that skip as much. */
  readonly detour: number
  /** It goes past a failure nothing takes. */
  readonly pastFailure: boolean
  readonly pastRunning: boolean
  /** It goes on through a failure's handler. */
  readonly handled: boolean
  readonly again: readonly Asked<H>[]
  /** What the items and paths it leaves had placed. */
  readonly placed: Trail<H>
}

type EndRoute<H extends Happening> = Route<H> & { readonly end: { readonly node: OutlineEnd; readonly at: Rounds } }

/** The best ways on from a place: past what is ahead, out of it as a failure, to an end, and to a Step to wait for. */
type Onward<H extends Happening> = {
  readonly through?: Route<H> | undefined
  readonly fails?: Route<H> | undefined
  readonly end?: EndRoute<H> | undefined
  readonly waits?: Route<H> | undefined
}

type Weigh = (route: Omit<Route<never>, 'again' | 'placed'>) => number

/** A Step the outline lacks that came last: the order of the Step it came after, and how it ended. */
type Outside = { readonly after: number | undefined; readonly how: 'stuck' | 'ended' }

type Search<H extends Happening> = {
  readonly time: number
  readonly outside?: Outside | undefined
  readonly weigh: Weigh
  /** It looks for a way past what is ahead, as to a Step the journal holds, not for where the scope ended or is. */
  readonly passing?: boolean
  /** Whether the scope can have ended there. */
  readonly fits?: (end: OutlineEnd) => boolean
  /** Whether it goes past a failure no handler is written for. */
  readonly pastFailures?: boolean
  /** Whether the scope can wait for a Step a `first` kept. */
  readonly waits?: (happening: H) => boolean
  /** Whether code in a tried part can fail with none of its Steps asked for. */
  readonly throwsUnasked?: boolean
  /** What is past each node, where that is the same wherever it is asked. */
  readonly known?: Map<OutlineNode, Onward<H>>
}

/** How a scope that is over ended, and how closely an end says so: 0 as written, further up less. */
export type ScopeEnd = {
  readonly state: 'succeeded' | 'failed'
  /** Undefined when it cannot be it. */
  readonly closeness: (end: OutlineEnd) => number | undefined
  readonly closenesses: readonly number[]
  /** Whether it can have left without an end that says what it returned. */
  readonly mayFallOff: boolean
}

type Left<H extends Happening> = { readonly cost: number; readonly trail: Trail<H> }

/** What makes one way through the outline less likely than another; a Step skipped, as by an early return, costs 1. */
const costs = {
  roundLeft: 0.1,
  returnedBefore: 0.1,
  anotherRound: 0.5,
  sideBySideVisit: 1,
  handlerEntered: 0.5,
  otherRoundsName: 3,
  settledAlready: 4,
  otherEntries: 4,
  losersSide: 3,
  pastAFailure: 4,
  pastRunning: 4,
  pastAnEnd: 5,
  recordUnplaced: 6,
  stopped: 0.5,
  hopeless: 100,
  outside: 0.9,
  askedTwice: 500,
  backward: 1000
} as const

const beamWidth = 32

/** How many of the ways on it compares in one turn, a few milliseconds' work. */
const keysATurn = 256

/** A list's visit its Steps' names do not tell apart. */
const unkeyed = ''

const nothing = { index: -1 }

const straight = {
  skipped: 0,
  against: 0,
  detour: 0,
  pastFailure: false,
  pastRunning: false,
  handled: false,
  again: [],
  placed: undefined
}

const skipping = { ...straight, skipped: 1 }

/** A Step skipped as a `return` before it may have left first, which only breaks a tie. */
const returnedBefore = { ...straight, detour: costs.returnedBefore }

/** The Steps a Run skips count first, and a side the winner of a `first` speaks against as much as three of them. */
const likelier: Weigh = ({ skipped, against, detour, pastFailure, pastRunning }) =>
  skipped +
  against * costs.losersSide +
  detour +
  (pastFailure ? costs.pastAFailure : 0) +
  (pastRunning ? costs.pastRunning : 0)

const straighter: Weigh = ({ skipped, against, detour }) => skipped * 1000 + against + detour

const isName = /^[\w$.\s]+$/u

const declared = /\b(?:let|const|var)\s+([\w$]+)/u

const roundVariableCache = new WeakMap<OutlineNode, string | undefined>()

export const roundVariable = (repeat: OutlineNode) => {
  if (repeat.kind !== 'repeat') return undefined

  if (roundVariableCache.has(repeat)) return roundVariableCache.get(repeat)
  const found = declared.exec(repeat.label)?.[1]

  roundVariableCache.set(repeat, found)

  return found
}

/** Whether the code, and not a retry's schedule, says when a repeat goes round again. */
export const isWritten = (repeat: OutlineNode) => repeat.kind === 'repeat' && /^(?:for|while|do)\b/u.test(repeat.label)

const isSequential = (node: OutlineNode) => (node.kind === 'all' || node.kind === 'many') && node.sequential === true

const isTried = (node: OutlineNode, side: number) => node.kind === 'branch' && node.nodes !== undefined && side === 0

const handlersOf = ({ paths }: OutlineBranch) => paths.filter(path => path.on !== 'success')

const onSuccessOf = ({ paths }: OutlineBranch) => paths.find(path => path.on === 'success')

const isHandler = (node: OutlineNode, side: number) =>
  node.kind === 'branch' && node.nodes !== undefined && side > 0 && node.paths[side - 1]?.on !== 'success'

const holdsFirst = (node: OutlineNode): boolean => node.kind === 'first' || sequencesOf(node).flat().some(holdsFirst)

/** The names a Run passing `node` with no `first` of it settled gave something else; none when it holds no `first`. */
const assignedBy = (node: OutlineNode): readonly string[] | undefined =>
  !holdsFirst(node)
    ? undefined
    : node.kind === 'first'
      ? (node.as ?? [])
      : node.kind === 'branch'
        ? (node.gives ?? [])
        : []

/** Of `won`, what a round of `repeat` can still read, as it binds some names anew. */
const reachingRound = (repeat: OutlineNode, won: Winners): Winners => {
  const binds = repeat.kind === 'repeat' ? repeat.binds : undefined

  return binds === undefined
    ? won
    : won.filter(({ as = [] }) => as.length === 0 || as.some(name => !binds.includes(name)))
}

type Target = HappeningOption & { readonly frames: readonly Frame[] }

type Asking<H> = {
  readonly happening: H
  readonly start: number
  readonly order: number
}

type Way<H extends Happening> = {
  readonly cost: number
  readonly reached: Reached<H>
  readonly trail: Trail<H>
  /** The order of the Step it placed last. */
  readonly last?: number | undefined
  readonly outside?: Outside
}

/** Where a node sits, and the `first`s before it. */
type Around = { readonly firsts: readonly FirstBefore[]; readonly place: Place }

const grouped = <Item, Key>(items: readonly Item[], key: (item: Item) => Key) => {
  const groups = new Map<Key, Item[]>()

  for (const item of items) {
    const group = groups.get(key(item))

    if (group === undefined) groups.set(key(item), [item])
    else group.push(item)
  }

  return [...groups]
}

/**
 * Places what happened in a scope on its outline, in the order it happened: the likeliest way through the outline that
 * asks for those Steps, where a Run goes on past the Steps it was at, into one side of a branch, and back only in
 * another round of a repeat. Of ways as likely, the one written first. A Step no node is named as goes into a run-time
 * part with no Step unasked for before it, or nowhere. `waiting` is whether the Run goes on, so a Step it waits for that
 * a `first` kept can be one it asked for again; `ending` is how a scope that is over ended.
 */
export const alignOutline = function* <H extends Happening>(
  outline: readonly OutlineNode[],
  happenings: readonly H[],
  waiting: (happening: H) => boolean,
  ending: ScopeEnd | undefined
): Turns<Aligned<H>> {
  const framesOf = new Map<OutlineNode, readonly Frame[]>()
  const order = new Map<OutlineNode, number>()

  const walk = (sequence: readonly OutlineNode[], above: readonly Frame[], side: number) => {
    sequence.forEach((node, index) => {
      const frames = [...above, { sequence, node, index, side }]

      framesOf.set(node, frames)
      order.set(node, order.size)
      sequencesOf(node).forEach((inner, innerSide) => walk(inner, frames, innerSide))
    })
  }

  walk(outline, [], 0)

  const nodes = [...order.keys()]

  const hasFirst = nodes.some(node => node.kind === 'first')

  const testedNames = new Set(
    nodes.flatMap(node => (node.kind === 'branch' ? Object.values(node.tested ?? {}).flat() : []))
  )

  const testsWinners = new Set(
    nodes
      .filter(node => node.kind === 'branch' && node.paths.some(({ label }) => label.includes('_tag')))
      .flatMap(node => (framesOf.get(node) ?? []).map(frame => frame.node))
  )

  type Kept = { readonly happening: H; readonly filled: ReadonlyMap<string, string> }

  const keptFor = new Map<OutlineNode, Kept[]>()
  const keptInItem = new Map<OutlineNode, Map<string | undefined, Kept[]>>()
  /** The ones whose name fills in a `${…}` of the node's as each text. */
  const keptFilling = new Map<OutlineNode, Map<string, { count: number; readonly byText: Map<string, Kept[]> }>>()

  for (const happening of happenings)
    if (happening.keptAt !== undefined)
      for (const { node, filled } of happening.options) {
        const kept = { happening, filled }
        const all = keptFor.get(node) ?? []
        const byHole: NonNullable<ReturnType<typeof keptFilling.get>> = keptFilling.get(node) ?? new Map()

        all.push(kept)
        keptFor.set(node, all)
        keptInItem.set(node, keptInItem.get(node) ?? new Map<string | undefined, Kept[]>())
        const ofItem = keptInItem.get(node)?.get(happening.capture)

        if (ofItem === undefined) keptInItem.get(node)?.set(happening.capture, [kept])
        else ofItem.push(kept)
        keptFilling.set(node, byHole)

        for (const [hole, text] of filled) {
          const filling = byHole.get(hole) ?? { count: 0, byText: new Map<string, Kept[]>() }

          filling.count += 1
          filling.byText.set(text, [...(filling.byText.get(text) ?? []), kept])
          byHole.set(hole, filling)
        }
      }

  /** Where going past a node can ask again for a Step a `first` kept. */
  const holdsKept = new Set([...keptFor.keys()].flatMap(node => (framesOf.get(node) ?? []).map(frame => frame.node)))

  const inMany = new Set(nodes.filter(node => framesOf.get(node)?.some(frame => frame.node.kind === 'many')))

  const roundOfHole = (hole: string, { rounds }: Place) =>
    rounds.find(
      ({ filled, variable, before }) => filled.has(hole) || before.varying.has(hole) || variable === hole.trim()
    )

  /** Whether a name with `filled` in is named for another round than the one at `place`. */
  const isOtherRounds = (filled: ReadonlyMap<string, string>, place: Place) => {
    if (place.rounds.length === 0) return false

    for (const [hole, text] of filled) {
      const round = roundOfHole(hole, place)
      const here = round?.filled.get(hole)

      if (here !== undefined) {
        if (!here.has(text)) return true
      } else if (round !== undefined && (round.before.varying.has(hole) || wasEarlier(round.earlier, text))) return true
    }

    return false
  }

  /** The kept Steps `node` can be, less those of another round that are quick to tell apart. */
  const keptHere = (node: OutlineNode, place: Place): readonly Kept[] => {
    const byItem = keptInItem.get(node)
    const isItems = place.item !== undefined && inMany.has(node) && byItem?.has(undefined) === false
    const all = (isItems ? byItem.get(place.item) : keptFor.get(node)) ?? []

    if (all.length < 2 || place.rounds.length === 0) return all

    for (const [hole, { count, byText }] of keptFilling.get(node) ?? []) {
      if (isItems || count < all.length) continue
      const round = roundOfHole(hole, place)
      const here = round?.filled.get(hole)

      if (here === undefined && round?.before.varying.has(hole) === true) return []

      if (here?.size === 1) return [...here].flatMap(text => byText.get(text) ?? [])
    }

    return all
  }

  /** The Step a `first` had kept by `time` that the code asks for at `node`, in the list item and rounds of `place`. */
  const keptAsOf = (node: OutlineNode, time: number, place: Place): H | undefined =>
    keptFor.has(node)
      ? keptHere(node, place).findLast(
          ({ happening, filled }) =>
            (happening.keptAt ?? Number.POSITIVE_INFINITY) <= time &&
            (place.item === undefined || (happening.capture ?? place.item) === place.item || !inMany.has(node)) &&
            !isOtherRounds(filled, place)
        )?.happening
      : undefined

  let rounds = 0

  const nextRound = () => {
    rounds += 1

    return rounds
  }

  const readSides = (branch: OutlineBranch, firsts: readonly FirstBefore[]): BranchReading => readBranch(branch, firsts)

  const noFirsts: readonly FirstBefore[] = []

  /** The `first`s before the node at `index`, when `outside` are the ones before the sequence. */
  const firstsAt = (
    sequence: readonly OutlineNode[],
    index: number,
    won: Won | undefined,
    outside: readonly FirstBefore[]
  ) =>
    won === undefined && outside.length === 0
      ? noFirsts
      : firstsBefore(sequence, index, before => won?.get(before) ?? [], assignedBy, outside)

  /** Of `won`, the latest of each name that a branch tests. */
  const byName = (won: Winners): Winners => {
    const seen = new Set<string>()

    return won.flatMap(first => {
      const names = first.as?.filter(name => testedNames.has(name) && !seen.has(name)) ?? []

      for (const name of names) seen.add(name)

      return names.length === 0 ? [] : [{ ...first, byName: true }]
    })
  }

  /** `firsts` where only a test of their own names is about them, with those that settled after them. */
  const firstsFurther = (firsts: readonly FirstBefore[], later: Winners = []): readonly FirstBefore[] =>
    later.length === 0 && firsts.length === 0
      ? noFirsts
      : byName([...later, ...firsts]).map(first => ({ ...first, apart: true, far: true }))

  const keptSequences = new Set<readonly OutlineNode[]>()

  if (keptFor.size > 0)
    for (const node of holdsKept) for (const frame of framesOf.get(node) ?? []) keptSequences.add(frame.sequence)

  const aheadCache = new Map<readonly OutlineNode[], Map<number, { done: boolean; prefixes: Onward<H>[] }>>()

  const aheadCached = (sequence: readonly OutlineNode[], from: number, upTo: number, search: Search<H>): Onward<H> => {
    let byFrom = aheadCache.get(sequence)

    if (byFrom === undefined) {
      byFrom = new Map()
      aheadCache.set(sequence, byFrom)
    }

    let entry = byFrom.get(from)

    if (entry === undefined) {
      entry = { done: false, prefixes: [{ through: straight }] }
      byFrom.set(from, entry)
    }

    const needed = upTo - from

    if (needed <= 0) return entry.prefixes[0] ?? { through: straight }

    if (entry.prefixes.length > needed) return entry.prefixes[needed] ?? { through: straight }

    if (entry.done) return entry.prefixes.at(-1) ?? { through: straight }
    let so = entry.prefixes.at(-1) ?? { through: straight }

    for (let index = from + entry.prefixes.length - 1; index < upTo; index += 1) {
      const node = sequence[index]

      if (node === undefined || so.through === undefined) {
        entry.done = true

        return so
      }

      so = inTurn(so, () => across(node, nowhere, search), search)
      entry.prefixes.push(so)
    }

    return so
  }

  const ahead = (
    sequence: readonly OutlineNode[],
    from: number,
    { firsts, place }: Around,
    search: Search<H>,
    won?: Won,
    upTo = sequence.length
  ): Onward<H> => {
    if (search.known === passedNodes && firsts.length === 0 && won === undefined && !keptSequences.has(sequence))
      return aheadCached(sequence, from, upTo, search)
    let so: Onward<H> = { through: straight }

    for (let index = from; index < upTo; index += 1) {
      const node = sequence[index]

      if (node === undefined || so.through === undefined) break
      const before = sequencesOf(node).length === 0 ? noFirsts : firstsAt(sequence, index, won, firsts)

      so = inTurn(so, () => across(node, { firsts: before, place }, search), search)
    }

    return so
  }

  const better = <Found extends Route<H>>(a: Found | undefined, b: Found | undefined, { weigh }: Search<H>) =>
    a === undefined || (b !== undefined && weigh(b) < weigh(a)) ? b : a

  const either = (ways: readonly Onward<H>[], search: Search<H>): Onward<H> =>
    ways.reduce<Onward<H>>(
      (a, b) => ({
        through: better(a.through, b.through, search),
        fails: better(a.fails, b.fails, search),
        end: better(a.end, b.end, search),
        waits: better(a.waits, b.waits, search)
      }),
      {}
    )

  const joinedBy = <Next extends Route<H>>(route: Route<H>, next: Next): Next =>
    route === straight
      ? next
      : {
          ...next,
          skipped: route.skipped + next.skipped,
          against: route.against + next.against,
          detour: route.detour + next.detour,
          pastFailure: route.pastFailure || next.pastFailure,
          pastRunning: route.pastRunning || next.pastRunning,
          handled: route.handled || next.handled,
          again:
            route.again.length === 0
              ? next.again
              : next.again.length === 0
                ? route.again
                : [...route.again, ...next.again],
          placed: joined(route.placed, next.placed)
        }

  const after = (route: Route<H> | undefined, { through, fails, end, waits }: Onward<H>): Onward<H> =>
    route === undefined
      ? {}
      : {
          through: through && joinedBy(route, through),
          fails: fails && joinedBy(route, fails),
          end: end && joinedBy(route, end),
          waits: waits && joinedBy(route, waits)
        }

  const inTurn = (so: Onward<H>, next: () => Onward<H>, search: Search<H>): Onward<H> => {
    if (so.through === undefined) return so
    const then = after(so.through, next())

    return {
      through: then.through,
      fails: better(so.fails, then.fails, search),
      end: better(so.end, then.end, search),
      waits: better(so.waits, then.waits, search)
    }
  }

  /** Goes on from a tried part into its handlers, or past them with the failures they do not catch. */
  const handling = (
    so: Onward<H>,
    node: OutlineBranch,
    { firsts, place }: Around,
    search: Search<H>,
    triedWon?: Winners
  ): Onward<H> => {
    const inside = { firsts: firstsFurther(firsts, triedWon), place }
    const onSuccess = onSuccessOf(node)
    const isLast = triedWon !== undefined && search.outside?.how !== 'ended'

    const unasked: Route<H> | undefined =
      search.waits === undefined
        ? search.passing !== true && (isLast || search.throwsUnasked === true)
          ? skipping
          : undefined
        : // Code can have thrown only once no Step of it runs or lies ahead.
          isLast && straightOf(so.through) !== undefined
          ? { ...straight, detour: costs.handlerEntered }
          : undefined

    const failing = so.fails ?? unasked

    return either(
      [
        { end: so.end, waits: so.waits },
        onSuccess === undefined
          ? { through: so.through }
          : after(so.through, so.through === undefined ? {} : ahead(onSuccess.nodes, 0, inside, search)),
        failing === undefined
          ? {}
          : after(
              { ...failing, handled: true },
              either(
                handlersOf(node).map(path => ahead(path.nodes, 0, inside, search)),
                search
              )
            ),
        { fails: catchesAll(handlersOf(node)) ? undefined : so.fails }
      ],
      search
    )
  }

  const straightOf = (route: Route<H> | undefined) => (route?.skipped === 0 && route.against === 0 ? route : undefined)

  /** Where the Run goes on from entering `node`, with no Step in it asked for. */
  const across = (node: OutlineNode, around: Around, search: Search<H>): Onward<H> => {
    if (search.known === undefined || holdsKept.has(node) || (around.firsts.length > 0 && testsWinners.has(node)))
      return acrossOnce(node, around, search)
    const known = search.known.get(node)

    if (known !== undefined) return known
    const found = acrossOnce(node, around, search)

    search.known.set(node, found)

    return found
  }

  const acrossStep = (
    node: Extract<OutlineNode, { kind: 'step' | 'call' }>,
    { place }: Around,
    search: Search<H>
  ): Onward<H> => {
    const happening = keptAsOf(node, search.time, place)
    const asked = node.names.some(name => name !== '')
    const skipped = { through: node.afterReturn === true ? returnedBefore : asked ? skipping : straight }

    if (happening === undefined) return skipped
    const again = [{ happening, node, at: place.at }]

    if (search.waits?.(happening) === true) return { ...skipped, waits: { ...straight, again } }
    const ended = happening.ended !== undefined && happening.ended <= search.time

    if (!ended)
      return search.passing === true || happening.stuck !== true
        ? skipped
        : { fails: { ...straight, detour: costs.stopped, again } }

    if (happening.stuck !== true) return { through: { ...straight, again } }

    return {
      fails: { ...straight, again },
      ...(search.passing === true || search.pastFailures === true ? { through: { ...skipping, again } } : undefined)
    }
  }

  const acrossOnce = (node: OutlineNode, around: Around, search: Search<H>): Onward<H> => {
    const { firsts, place } = around

    switch (node.kind) {
      case 'step':
      case 'call':
        return acrossStep(node, around, search)
      case 'end':
        if (search.fits?.(node) === true) return { end: { ...straight, end: { node, at: place.at } } }

        if (node.caught === true) return { fails: straight }

        return {
          ...(endsFailing(node) ? { fails: straight } : undefined),
          ...(node.afterReturn === true
            ? { through: straight }
            : search.passing === true
              ? { through: { ...straight, skipped: costs.pastAnEnd } }
              : undefined)
        }
      case 'branch': {
        if (node.nodes !== undefined) return handling(ahead(node.nodes, 0, around, search), node, around, search)
        const { against, againstNone } = readSides(node, firsts)
        const opposed = { ...straight, against: 1 }

        return either(
          [
            ...(hasOtherwise(node.paths) ? [] : [{ through: againstNone ? opposed : straight }]),
            ...node.paths.map((path, side) =>
              after(against[side] === true ? opposed : straight, ahead(path.nodes, 0, around, search))
            )
          ],
          search
        )
      }

      case 'first': {
        const ways = node.paths.map(path => ahead(path.nodes, 0, around, search))
        const { through, waits, ...others } = either(ways, search)
        // A `first` asks for what each entry leads with at once.
        const isRaced = ways.every(way => [way.through, way.waits].some(route => route?.skipped === 0))

        return {
          ...others,
          ...(isRaced ? { waits } : undefined),
          // A Run past a `first` always has its record, so going past one with none skips it.
          ...(through === undefined
            ? undefined
            : { through: { ...through, skipped: Math.max(1, through.skipped), again: [] } })
        }
      }

      case 'all':
        return node.paths.reduce<Onward<H>>(
          (so, path) => inTurn(so, () => ahead(path.nodes, 0, around, search), search),
          { through: straight }
        )
      case 'repeat':
      case 'many': {
        if (search.passing === true) return { through: straight }

        const inside = {
          firsts: node.kind === 'many' ? firsts : firstsFurther(firsts),
          place: inRound(place, node, nextRound())
        }

        return either([{ through: straight }, { ...ahead(node.nodes, 0, inside, search), through: undefined }], search)
      }

      case 'phase':
        return ahead(node.nodes, 0, around, search)

      case 'runtime':
        return { through: search.passing === true ? straight : skipping }
    }
  }

  const inRound = (place: Place, node: OutlineNode, round: number): Place => ({
    ...place,
    at: new Map([...place.at, [node, round]])
  })

  const inRoundOf = (
    place: Place,
    node: OutlineNode,
    {
      round,
      filled,
      earlier,
      before
    }: Pick<Extract<Within<H>, { kind: 'round' }>, 'round' | 'filled' | 'earlier' | 'before'>
  ): Place => ({
    ...inRound(place, node, round),
    rounds: keptFor.size === 0 ? [] : [{ filled, earlier, before, variable: roundVariable(node) }, ...place.rounds]
  })

  const inItem = (place: Place, node: OutlineNode, id: number, key: string): Place => ({
    ...inRound(place, node, id),
    item: key === unkeyed ? place.item : key
  })

  const nowhere: Around = { firsts: [], place: { at: new Map(), item: undefined, rounds: [] } }

  const passedNodes = new Map<OutlineNode, Onward<H>>()

  const passingSearch: Search<H> = {
    time: Number.POSITIVE_INFINITY,
    weigh: likelier,
    passing: true,
    known: passedNodes
  }

  const passingByTime = new Map<number, Search<H>>()

  const passingAt = (time: number): Search<H> => {
    const known = passingByTime.get(time)

    if (known !== undefined) return known

    const search: Search<H> = {
      time,
      weigh: likelier,
      passing: true,
      known: passedNodes
    }

    passingByTime.set(time, search)

    return search
  }

  /** The likeliest way past, whether or not that is as a failure. */
  const past = ({ through, fails }: Onward<H>): Route<H> =>
    through ?? (fails === undefined ? { ...straight, skipped: costs.pastAnEnd } : { ...fails, pastFailure: true })

  const asFailure = (onward: Onward<H>): Route<H> => {
    const through = past(onward)

    return onward.fails ?? { ...through, detour: through.detour + costs.handlerEntered }
  }

  /** The `first`s a node the Run was in settled, of which the ones a tried part ends with are right before what follows. */
  const wonIn = (node: OutlineNode, within: Within<H> | undefined): Winners => {
    if (!hasFirst) return []

    switch (within?.kind) {
      case 'one': {
        const sequence = sequencesOf(node)[within.side] ?? []
        const won = wonInside(sequence, within.reached)

        if (!isTried(node, within.side)) return byName([...won, ...asFailed(within.triedWon ?? [])])

        return won.length > 0 && leavesFailing(sequence, within.reached) ? givenFailed(node, won) : won
      }

      case 'round':
        return byName([...wonInside(sequencesOf(node)[0] ?? [], within.reached), ...within.wonBefore])
      case 'beside':
        return within.won === undefined || node.kind !== 'first'
          ? []
          : [
              {
                ...within.won,
                as: node.as,
                failed:
                  onWithin(node, within, nowhere, passingAt(Number.POSITIVE_INFINITY)).through?.pastFailure === true
              }
            ]
      default:
        return []
    }
  }

  const asFailed = (won: Winners): Winners => won.map(first => ({ ...first, failed: true }))

  /** `won` in a tried part that failed: failed under the names its result is given, and as they were under others. */
  const givenFailed = (node: OutlineNode, won: Winners): Winners => {
    const gives = node.kind === 'branch' ? (node.gives ?? []) : []

    return won.flatMap(first => {
      const { as = [] } = first

      if (as.length === 0) return asFailed([first])
      const failing = as.filter(name => gives.includes(name))
      const kept = as.filter(name => !gives.includes(name))

      return [
        ...(failing.length === 0 ? [] : [{ ...first, as: failing, failed: true }]),
        ...(kept.length === 0 ? [] : [{ ...first, as: kept }])
      ]
    })
  }

  const leavesFailing = (sequence: readonly OutlineNode[], reached: Reached<H>) =>
    onFrom(sequence, reached, nowhere, passingAt(Number.POSITIVE_INFINITY), reached.index + 1).through?.pastFailure !==
    false

  /** The `first`s the Run settled in a sequence, the latest first. */
  const wonInside = (sequence: readonly OutlineNode[], reached: Reached<H>): Winners => {
    if (!hasFirst) return []
    const node = sequence[reached.index]
    const last = node === undefined ? [] : wonIn(node, reached.within)
    const earlier = [...(reached.won ?? [])].toSorted(([a], [b]) => b - a).flatMap(([, won]) => won)

    return earlier.length === 0 ? last : [...last, ...byName(earlier)]
  }

  const wonAfter = (sequence: readonly OutlineNode[], { index, within, won }: Reached<H>): Won | undefined => {
    if (!hasFirst) return won
    const node = sequence[index]
    const latest = node === undefined ? [] : wonIn(node, within)

    return latest.length === 0 ? won : new Map([...(won ?? []), [index, latest]])
  }

  /** The likeliest of an item's or path's ways, where it is over the one that skipped the fewest Steps. */
  const chosen = (sequence: readonly OutlineNode[], ways: Alternatives<H>, isOver: boolean) =>
    isOver && ways.length > 1
      ? ways
          .map(way => ({
            way,
            cost: way.cost + skippedIn(sequence, way.reached, nowhere, isTriedAround(sequence))
          }))
          .reduce((best, other) => (other.cost < best.cost ? other : best)).way
      : ways[0]

  /** Whether a failure that leaves a list's body, or a path, is tried where it is. */
  const isTriedAround = (sequence: readonly OutlineNode[]) => {
    const frames = (sequence[0] === undefined ? undefined : framesOf.get(sequence[0])) ?? []

    return frames.some(({ node }, depth) => isTried(node, frames[depth + 1]?.side ?? -1))
  }

  /** What the items and paths still open in a place had placed. */
  const trailOf = (sequence: readonly OutlineNode[], { index, within }: Reached<H>, isOver: boolean): Trail<H> => {
    const node = sequence[index]

    return node === undefined || within === undefined ? undefined : trailWithin(node, within, isOver)
  }

  const trailWithin = (node: OutlineNode, within: Within<H>, isOver: boolean): Trail<H> => {
    const sequences = sequencesOf(node)

    switch (within.kind) {
      case 'one':
        return trailOf(sequences[within.side] ?? [], within.reached, isOver)
      case 'round':
        return trailOf(sequences[0] ?? [], within.reached, isOver)
      case 'beside':
        return joined(
          ...[...within.sides].map(([side, ways]) =>
            trailOfWays(sequences[side] ?? [], ways, node.kind === 'all' && (isOver || isOverBy(node, within, side)))
          )
        )
      case 'visits':
        return joined(
          ...within.visits.flatMap(shard =>
            [...shard].map(([key, { ways }]) =>
              trailOfWays(sequences[0] ?? [], ways, isOver || (isSequential(node) && key !== within.latest))
            )
          )
        )
    }
  }

  const isOverBy = (node: OutlineNode, { sides }: Extract<Within<H>, { kind: 'beside' }>, side: number) =>
    isSequential(node) && side < Math.max(...sides.keys())

  const trailOfWays = (sequence: readonly OutlineNode[], ways: Alternatives<H>, isOver: boolean) => {
    const way = chosen(sequence, ways, isOver)

    return way === undefined ? undefined : joined(way.trail, trailOf(sequence, way.reached, isOver))
  }

  const askedAgain = (asked: readonly Asked<H>[], start: number, placed: number): Trail<H> => {
    if (asked.length === 0) return undefined

    let before: Trail<H> = undefined

    for (const { happening, node, at } of asked)
      before = { before, placement: { happening, node, start, rounds: at, order: placed } }

    return before
  }

  /** What going on past where the Run is in a sequence costs: the Steps after it there, and what it leaves inside. */
  const leave = (
    sequence: readonly OutlineNode[],
    reached: Reached<H>,
    upTo: number,
    around: Around,
    asking: Asking<H>
  ): Left<H> => leftBy(past(onFrom(sequence, reached, around, passingAt(asking.start), upTo)), asking)

  const leftBy = (route: Route<H>, { start, order: placed }: Asking<H>): Left<H> => ({
    cost: likelier(route),
    trail: joined(route.placed, askedAgain(route.again, start, placed - 0.5))
  })

  /**
   * The kept Steps a Run asks again for after what it has reached, with nothing to choose on the way. One that left
   * early may have left before any of them but those on the side its `first` sent it to.
   */
  const surelyAsked = (
    sequence: readonly OutlineNode[],
    from: Reached<H>,
    around: Around,
    time: number,
    isLeftEarly: boolean
  ) => {
    const asked: Asked<H>[] = []
    let endsThere = false
    let failures = 0

    const through = (
      nodes: readonly OutlineNode[],
      from: number,
      { firsts, place }: Around,
      won?: Won,
      upTo = nodes.length
    ): boolean =>
      nodes.slice(from, upTo).every((node, index) => {
        if (node.kind === 'branch') {
          const before = { firsts: firstsAt(nodes, from + index, won, firsts), place }

          if (node.nodes !== undefined) {
            const isCaught = catchesAll(handlersOf(node)) && handlersOf(node).every(path => path.nodes.length === 0)
            const failuresBefore = failures

            if (through(node.nodes, 0, before))
              return through(onSuccessOf(node)?.nodes ?? [], 0, { firsts: firstsFurther(before.firsts), place })
            const failed = failures > failuresBefore

            return failed && isCaught
          }

          const { sure, against } = readSides(node, before.firsts)

          return sure === undefined
            ? against.every(isAgainst => isAgainst)
            : through(node.paths[sure]?.nodes ?? [], 0, before)
        }

        if (node.kind === 'end') endsThere = true

        if (node.kind !== 'step' && node.kind !== 'call') return false
        const kept = keptAsOf(node, time, place)

        if (kept?.ended === undefined || kept.ended > time) return false
        asked.push({ happening: kept, node, at: place.at })

        if (kept.failed === true) failures += 1

        return kept.failed !== true
      })

    const throughSides = (nodes: readonly OutlineNode[], from: number, ...more: [Around, Reached<H>['won']]) => {
      for (let index = from; asked.length === 0 && index < nodes.length; index += 1) {
        const node = nodes[index]

        if (node?.kind !== 'branch' || node.nodes !== undefined) return false

        if (!through(nodes, index, ...more, index + 1)) {
          // One that took that side has not left early.
          if (endsThere) asked.length = 0

          return false
        }
      }

      return asked.length === 0
    }

    const onFrom = (nodes: readonly OutlineNode[], reached: Reached<H>, around: Around): boolean => {
      const { index, within } = reached
      const node = nodes[index]
      const sequences = node === undefined ? [] : sequencesOf(node)
      const firsts = firstsAt(nodes, index, reached.won, around.firsts)

      const inside = (side: number, inner: Reached<H> | undefined, more: Partial<Around> = {}) =>
        inner !== undefined && onFrom(sequences[side] ?? [], inner, { firsts, place: around.place, ...more })

      const goesOn = () => {
        if (node === undefined) return true

        switch (within?.kind) {
          case undefined:
            return reached.until !== undefined && reached.until <= time && reached.stuck !== true
          case 'one': {
            if (!inside(within.side, within.reached)) return false
            const onSuccess = node.kind === 'branch' && isTried(node, within.side) ? onSuccessOf(node) : undefined

            return through(onSuccess?.nodes ?? [], 0, { firsts: firstsFurther(firsts), place: around.place })
          }

          case 'round':
            inside(0, within.reached, aroundRound(node, within, { ...around, firsts }))

            return false
          case 'visits':
            for (const shard of within.visits)
              for (const [key, { id, ways }] of shard)
                inside(0, ways[0]?.reached, { place: inItem(around.place, node, id, key) })

            return false
          case 'beside': {
            if (node.kind === 'first')
              return (
                within.won !== undefined &&
                onWithin(node, within, around, passingAt(time)).through?.pastFailure === false
              )

            const goesOnIn = (_: readonly OutlineNode[], side: number) =>
              inside(side, (within.sides.get(side) ?? fresh)[0]?.reached)

            if (!isSequential(node)) return sequences.map(goesOnIn).every(isThrough => isThrough)
            const latest = Math.max(...within.sides.keys())

            sequences.slice(0, latest).forEach(goesOnIn)

            return sequences.every((sequence, side) => side < latest || goesOnIn(sequence, side))
          }
        }
      }

      return goesOn() && (isLeftEarly ? throughSides : through)(nodes, index + 1, around, wonAfter(nodes, reached))
    }

    if (keptFor.size > 0) onFrom(sequence, from, around)

    return asked
  }

  /** Where the Run goes on from what it has reached in a sequence, as far as before the node at `upTo`. */
  const onFrom = (
    sequence: readonly OutlineNode[],
    reached: Reached<H>,
    around: Around,
    search: Search<H>,
    upTo = sequence.length
  ): Onward<H> => {
    const node = sequence[reached.index]
    const firsts = firstsAt(sequence, reached.index, reached.won, around.firsts)

    const so =
      node === undefined
        ? { through: straight }
        : reached.within === undefined
          ? fromStep(reached, search)
          : onWithin(node, reached.within, firsts === around.firsts ? around : { firsts, place: around.place }, search)

    if (reached.index + 1 >= upTo) return so

    return inTurn(
      so,
      () => ahead(sequence, reached.index + 1, around, search, wonAfter(sequence, reached), upTo),
      search
    )
  }

  const fromStep = ({ stuck, until, failedAt, order: placed }: Reached<H>, search: Search<H>): Onward<H> => {
    if (search.waits !== undefined && (until === undefined || until > search.time)) return {}

    if (search.passing === true) {
      if ((until ?? 0) > search.time) return { through: { ...straight, pastRunning: true } }
      const pastFailure = failedAt !== undefined && failedAt <= search.time

      return {
        through: pastFailure ? { ...straight, pastFailure } : straight,
        ...(stuck === true ? { fails: straight } : undefined)
      }
    }

    const isStuck =
      search.outside === undefined || placed !== search.outside.after ? stuck === true : search.outside.how === 'stuck'

    if (!isStuck) return { through: straight }
    // One that had not ended was stopped by what made the scope fail, if anything else did.
    const isStopped = until === undefined || until > search.time

    return {
      fails: isStopped ? { ...straight, detour: costs.stopped } : straight,
      ...(search.pastFailures === true ? { through: straight } : undefined)
    }
  }

  type BesideWay = { readonly onward: Onward<H>; readonly sure: () => readonly Asked<H>[]; readonly placed: Trail<H> }

  /** Items or paths one after another: each of `over` is, so it asked again for what it surely does, or on its way on. */
  const inOrder = (over: readonly BesideWay[], rest: readonly (() => Onward<H>)[], search: Search<H>) =>
    rest.reduce<Onward<H>>((so, next) => inTurn(so, next, search), {
      through: {
        ...straight,
        again: over.flatMap(({ onward, sure }) => straightOf(onward.through)?.again ?? sure()),
        placed: joined(...over.map(way => way.placed))
      }
    })

  /** The kept Steps items or paths side by side ask again for: each what it surely does, or on its way on. */
  const beside = (ways: readonly BesideWay[], search: Search<H>): Onward<H> => {
    const waiting = ways.map(({ onward }) => straightOf(onward.waits))

    const together = (route: Route<H> | undefined, but?: number, isFailing = false) =>
      route && {
        ...route,
        again: ways.flatMap(({ onward, sure }, index) =>
          index === but
            ? route.again
            : ((waiting[index] ?? straightOf(onward.through) ?? (isFailing ? straightOf(onward.fails) : undefined))
                ?.again ?? sure())
        )
      }

    const leastSkipped = ways.reduce<Route<H> | undefined>(
      (least, { onward }) => better(least, onward.through, search),
      undefined
    )

    if (waiting.some(route => route !== undefined))
      return { waits: together(waiting.find(route => route !== undefined)) }

    const alone = either(
      ways.map(({ onward: { fails, end } }, index) => ({
        fails: together(fails, index, true),
        end: end && { ...end, ...together(end, index) }
      })),
      search
    )

    return {
      ...alone,
      ...(ways.every(({ onward }) => onward.through !== undefined) ? { through: together(leastSkipped) } : undefined)
    }
  }

  /** Leaves items or paths side by side, all of them or as the failure of one, which stops the others where they are. */
  const leavingBeside = (ways: readonly BesideWay[], search: Search<H>): Onward<H> => {
    const { fails } = either(
      ways.map(way => way.onward),
      search
    )

    const stopped = ({ onward, sure }: BesideWay): Route<H> => {
      const route = better(past(onward), onward.fails, search) ?? past(onward)

      return straightOf(route) === undefined ? { ...route, again: sure() } : route
    }

    const through = ways.reduce<Route<H>>((so, way) => joinedBy(so, past(way.onward)), straight)

    if (fails === undefined) return { through }
    const left = ways.map(way => (way.onward.fails === fails ? fails : stopped(way)))

    return {
      through,
      fails: {
        ...fails,
        placed: joined(...left.map(route => route.placed)),
        again: left.flatMap(route => route.again)
      }
    }
  }

  const aroundRound = (
    node: OutlineNode,
    round: Omit<Extract<Within<H>, { kind: 'round' }>, 'kind' | 'reached' | 'value'>,
    { firsts, place }: Around
  ): Around => ({ firsts: firstsFurther(firsts, round.wonBefore), place: inRoundOf(place, node, round) })

  const roundAfter = (node: OutlineNode, within: Extract<Within<H>, { kind: 'round' }>) => ({
    round: nextRound(),
    filled: noneFilled,
    earlier: within.value === undefined ? within.earlier : { value: within.value, before: within.earlier },
    before: beforeNext(within),
    wonBefore: reachingRound(node, wonIn(node, within))
  })

  const onWithin = (node: OutlineNode, within: Within<H>, around: Around, search: Search<H>): Onward<H> => {
    const sequences = sequencesOf(node)
    const isPassing = search.passing === true

    const besideWay = (side: number, ways: Alternatives<H>, inside: Around): BesideWay => {
      const sequence = sequences[side] ?? []
      const way = chosen(sequence, ways, true) ?? noWay
      const onward = onFrom(sequence, way.reached, inside, search)

      const left = (route: Route<H> | undefined) =>
        route && { ...route, detour: route.detour + way.cost, placed: joined(way.trail, route.placed) }

      return {
        onward: isPassing ? { through: left(onward.through), fails: left(onward.fails) } : onward,
        sure: () => surelyAsked(sequence, way.reached, inside, search.time, search.waits === undefined),
        placed: { later: () => joined(way.trail, trailOf(sequence, way.reached, true)) }
      }
    }

    switch (within.kind) {
      case 'one': {
        const inside =
          within.triedWon === undefined ? around : { ...around, firsts: firstsFurther(around.firsts, within.triedWon) }

        const sequence = sequences[within.side] ?? []
        const so = onFrom(sequence, within.reached, inside, search)

        return node.kind === 'branch' && isTried(node, within.side)
          ? handling(so, node, around, search, wonInside(sequence, within.reached))
          : so
      }

      case 'round': {
        const body = sequences[0] ?? []
        const inThis = aroundRound(node, within, around)
        const so = onFrom(body, within.reached, inThis, search)

        if (isPassing) return { ...so, through: leftEarly(body, within.reached, inThis, so, search) }

        const left = better(
          so.through,
          { ...skipping, again: surelyAsked(body, within.reached, inThis, search.time, true) },
          search
        )

        const {
          through: _through,
          end,
          ...again
        } = ahead(body, 0, aroundRound(node, roundAfter(node, within), around), search)

        const isUnasked = end !== undefined && end.skipped > 0 && end.again.length === 0
        const endAt = isUnasked ? new Map([...end.end.at, [node, within.round]]) : end?.end.at

        return either(
          [
            { ...so, through: left },
            after(left && (search.waits === undefined ? left : { ...left, detour: left.detour + costs.anotherRound }), {
              ...again,
              end: end && endAt && { ...end, end: { ...end.end, at: endAt } }
            })
          ],
          search
        )
      }

      case 'beside': {
        const wayOf = (side: number) => besideWay(side, within.sides.get(side) ?? fresh, around)
        const sides = sequences.map((_, side) => side)
        const latest = Math.max(...within.sides.keys())

        if (isSequential(node))
          return inOrder(
            sides.slice(0, latest).map(wayOf),
            sides.slice(latest).map(side => () => wayOf(side).onward),
            search
          )

        if (node.kind !== 'first')
          return isPassing ? leavingBeside(sides.map(wayOf), search) : beside(sides.map(wayOf), search)
        const { won } = within
        const side = node.paths.findIndex(path => path.label === won?.winner)
        const ways = within.sides.get(side)

        if (isPassing) {
          const { through, fails } = ways === undefined ? { through: straight } : besideWay(side, ways, around).onward
          const placed = { later: () => trailWithin(node, within, false) }

          return {
            through: { ...straight, pastFailure: through?.pastFailure ?? true, placed },
            ...(straightOf(fails) === undefined ? undefined : { fails: { ...straight, placed } })
          }
        }

        if (won === undefined) {
          const { through, ...ways } = either(
            [...within.sides].map(([side, ways]) => besideWay(side, ways, around).onward),
            search
          )

          return search.waits === undefined ? { ...ways, through } : ways
        }

        if (side !== -1 && ways !== undefined) return besideWay(side, ways, around).onward
        const { through, fails } = side === -1 ? { through: straight } : ahead(sequences[side] ?? [], 0, around, search)

        return { through: through && { ...through, again: [] }, fails: fails && { ...fails, again: [] } }
      }

      case 'visits': {
        if (isPassing) {
          const { pastFailure, again, fails, placed } = leavingAll(
            within.visits.flatMap(shard => (shard.size === 0 ? [] : [leavingShard(node, shard, around, search)]))
          )

          return {
            through: { ...straight, pastFailure, again, placed },
            ...(fails && { fails: { ...straight, again: fails, placed } })
          }
        }

        const items = within.visits.flatMap(shard =>
          [...shard].map(([key, { id, ways }]) => ({
            isLatest: key === within.latest,
            ways,
            around: { ...around, place: inItem(around.place, node, id, key) }
          }))
        )

        const wayOf = (item: (typeof items)[number]) => besideWay(0, item.ways, item.around)

        return isSequential(node)
          ? inOrder(
              items.filter(({ isLatest }) => !isLatest).map(wayOf),
              items.filter(({ isLatest }) => isLatest).map(item => () => wayOf(item).onward),
              search
            )
          : beside(items.map(wayOf), search)
      }
    }
  }

  /** Items that are over; `fails`, when they can have left as a failure, what they asked for again then. */
  type LeftItems = Pick<Route<H>, 'pastFailure' | 'again' | 'placed'> & {
    readonly fails: Route<H>['again'] | undefined
    /** Nothing later changes it: none has a Step that runs on. */
    readonly isSettled: boolean
  }

  const leavingAll = (left: readonly LeftItems[]): LeftItems => ({
    pastFailure: left.some(items => items.pastFailure),
    again: left.flatMap(items => items.again),
    fails: left.some(items => items.fails !== undefined)
      ? left.flatMap(items => items.fails ?? items.again)
      : undefined,
    placed: joined(...left.map(items => items.placed)),
    isSettled: left.every(items => items.isSettled)
  })

  const leftShards = new WeakMap<ReadonlyMap<string, Visit<H>>, { readonly time: number; readonly left: LeftItems }>()
  const leftItems = new WeakMap<Alternatives<H>, { readonly time: number; readonly left: LeftItems }>()

  const leavingShard = (
    list: OutlineNode,
    shard: ReadonlyMap<string, Visit<H>>,
    around: Around,
    search: Search<H>
  ): LeftItems => {
    const known = leftShards.get(shard)

    if (known !== undefined && known.time <= search.time) return known.left

    const left = leavingAll(
      [...shard].map(([key, { id, ways }]) =>
        leavingItem(list, ways, { ...around, place: inItem(around.place, list, id, key) }, search)
      )
    )

    if (left.isSettled) leftShards.set(shard, { time: search.time, left })

    return left
  }

  const leavingItem = (list: OutlineNode, ways: Alternatives<H>, around: Around, search: Search<H>): LeftItems => {
    const known = leftItems.get(ways)

    if (known !== undefined && known.time <= search.time) return known.left
    const [body = []] = sequencesOf(list)
    const way = chosen(body, ways, true) ?? noWay
    const so = onFrom(body, way.reached, around, search)
    const over = leftEarly(body, way.reached, around, so, search, true)

    const left = {
      pastFailure: over.pastFailure,
      again: over.again,
      fails: straightOf(so.fails)?.again,
      placed: joined(way.trail, over.placed),
      isSettled: keptFor.size === 0 && !past(so).pastRunning
    }

    if (left.isSettled) leftItems.set(ways, { time: search.time, left })

    return left
  }

  /** The way out of a round or an item that need not go on to its last node. */
  const leftEarly = (
    body: readonly OutlineNode[],
    reached: Reached<H>,
    around: Around,
    so: Onward<H>,
    search: Search<H>,
    isOver = false
  ): Route<H> => {
    const { pastFailure, pastRunning } = past(so)

    const early = { ...straight, detour: costs.roundLeft, pastFailure, pastRunning }

    return so.through !== undefined && likelier(so.through) <= likelier(early)
      ? so.through
      : {
          ...early,
          placed: { later: () => trailOf(body, reached, isOver) },
          again: surelyAsked(body, reached, around, search.time, true)
        }
  }

  const fits = (end: OutlineEnd) => ending?.closeness(end) !== undefined

  const overSearch: Search<H> = {
    time: Number.POSITIVE_INFINITY,
    weigh: likelier,
    ...(ending?.state === 'succeeded' ? { fits, throwsUnasked: true } : undefined),
    known: new Map<OutlineNode, Onward<H>>()
  }

  /** The Steps skipped when a scope is over: on to an end it can have reached, or through to its last node. */
  const skippedIn = (sequence: readonly OutlineNode[], at: Reached<H>, around: Around, mayFail = false) => {
    const { through, fails, end } = onFrom(sequence, at, around, overSearch)
    const routes = [through, end, mayFail ? fails : undefined]
    const skipped = Math.min(...routes.map(route => (route === undefined ? costs.hopeless : likelier(route))))

    return skipped < costs.hopeless ? skipped : costs.pastAnEnd
  }

  const noWay: Way<H> = { cost: 0, reached: nothing, trail: undefined }

  const fresh: Alternatives<H> = [noWay]

  const placedAt = (node: OutlineNode, { at }: Place, { happening, start, order: placed }: Asking<H>): Trail<H> => {
    const placement: Placement<H> & { readonly order: number } =
      happening.capture === undefined
        ? { happening, node, start, rounds: at, order: placed }
        : { happening, node, start, rounds: at, order: placed, capture: happening.capture }

    return { before: undefined, placement }
  }

  const backward = (target: Target, reached: Reached<H>, place: Place, asking: Asking<H>): Move<H> => ({
    cost: costs.backward,
    reached,
    trail: placedAt(target.node, place, asking)
  })

  type RoundTargets = {
    readonly value: string | undefined
    readonly targets: readonly Target[]
    readonly inner: TargetList
  }

  type TargetGroup = {
    readonly index: number
    readonly frame: Frame | undefined
    readonly targets: readonly Target[]
    readonly here: readonly Target[]
    readonly inner: readonly Target[]
    readonly sides: readonly (readonly [side: number, inner: TargetList])[]
    readonly rounds: readonly RoundTargets[]
    /** True when entering from `nothing` cannot create repeat rounds or run `many`/`all`/`first`. */
    readonly cacheable: boolean
  }

  type TargetList = {
    readonly targets: readonly Target[]
    readonly groups: readonly TargetGroup[]
    readonly cacheable: boolean
  }

  const emptyTargetList: TargetList = { targets: [], groups: [], cacheable: true }

  const ancestorRoundVars = new Map<OutlineNode, readonly string[]>()

  for (const node of nodes) {
    const vars: string[] = []

    for (const frame of framesOf.get(node) ?? []) {
      const v = roundVariable(frame.node)

      if (v !== undefined) vars.push(v)
    }

    if (vars.length > 0) ancestorRoundVars.set(node, vars)
  }

  const targetListCache = new Map<string, TargetList>()

  const buildTargetList = (targets: readonly Target[], depth: number): TargetList => {
    if (targets.length === 0) return emptyTargetList
    const groups: TargetGroup[] = []
    let allCacheable = true

    for (const [index, groupTargets] of grouped(targets, target => target.frames[depth]?.index ?? -1)) {
      const frame = groupTargets[0]?.frames[depth]

      if (frame === undefined) {
        groups.push({
          index,
          frame,
          targets: groupTargets,
          here: groupTargets,
          inner: [],
          sides: [],
          rounds: [],
          cacheable: true
        })
        continue
      }

      const here: Target[] = []
      const inner: Target[] = []

      for (const target of groupTargets) {
        if (target.frames[depth + 1] === undefined) here.push(target)
        else inner.push(target)
      }

      const isRepeat = frame.node.kind === 'repeat'

      const sides =
        inner.length === 0 || isRepeat
          ? []
          : grouped(inner, target => target.frames[depth + 1]?.side ?? 0).map(
              ([side, sideTargets]) => [side, buildTargetList(sideTargets, depth + 1)] as const
            )

      const rounds =
        inner.length === 0 || !isRepeat
          ? []
          : grouped(inner, target => roundValue(frame.node, target)).map(([value, roundTargets]) => ({
              value,
              targets: roundTargets,
              inner: buildTargetList(roundTargets, depth + 1)
            }))

      const cacheable =
        inner.length === 0 ? true : frame.node.kind === 'branch' && sides.every(([, children]) => children.cacheable)

      if (!cacheable) allCacheable = false

      groups.push({ index, frame, targets: groupTargets, here, inner, sides, rounds, cacheable })
    }

    return { targets, groups, cacheable: allCacheable }
  }

  const targetListFor = (options: readonly HappeningOption[]): TargetList => {
    if (keptFor.size === 0) {
      let cacheable = true
      let sig = ''

      for (const option of options) {
        if (option.again === true) {
          cacheable = false
          break
        }

        const id = order.get(option.node)

        if (id === undefined) {
          cacheable = false
          break
        }

        const vars = ancestorRoundVars.get(option.node)

        if (vars !== undefined && option.filled.size > 0) {
          for (const hole of option.filled.keys()) {
            if (vars.includes(hole.trim())) {
              cacheable = false
              break
            }
          }

          if (!cacheable) break
        }

        sig += `${id},`
      }

      if (cacheable) {
        const cached = targetListCache.get(sig)

        if (cached !== undefined) return cached

        const built = buildTargetList(
          options.map(option => ({ ...option, frames: framesOf.get(option.node) ?? [] })),
          0
        )

        targetListCache.set(sig, built)

        return built
      }
    }

    return buildTargetList(
      options.map(option => ({ ...option, frames: framesOf.get(option.node) ?? [] })),
      0
    )
  }

  const costSlack = 1e-9

  const newBeam = () => {
    let least = Number.POSITIVE_INFINITY
    const kept = new Map<number, number>()
    let keptMax = Number.POSITIVE_INFINITY

    const refreshMax = () => {
      let max = Number.NEGATIVE_INFINITY

      for (const cost of kept.values()) if (cost > max) max = cost
      keptMax = max
    }

    const record = (cost: number, reached: Reached<H>) => {
      if (cost < least) least = cost

      if (kept.size >= beamWidth && cost >= keptMax) return
      const key = keyOf(reached)
      const prev = kept.get(key)

      if (prev === undefined) {
        if (kept.size < beamWidth) {
          kept.set(key, cost)

          if (kept.size === beamWidth) refreshMax()
        } else {
          for (const [oldKey, oldCost] of kept)
            if (oldCost === keptMax) {
              kept.delete(oldKey)
              break
            }

          kept.set(key, cost)
          refreshMax()
        }
      } else if (cost < prev) {
        kept.set(key, cost)

        if (prev === keptMax) refreshMax()
      }
    }

    const limit = () => {
      const hopeless = least + costs.hopeless

      return kept.size === beamWidth && keptMax < hopeless ? keptMax : hopeless
    }

    return { record, limit }
  }

  type Beam = ReturnType<typeof newBeam>

  const minGoCache = new WeakMap<TargetList, number>()
  const minEnterCache = new WeakMap<TargetGroup, number>()

  const minEnterCost = (group: TargetGroup): number => {
    const cached = minEnterCache.get(group)

    if (cached !== undefined) return cached
    let best = Number.POSITIVE_INFINITY
    const node = group.frame?.node

    if (node === undefined) best = costs.backward
    else if (group.here.length > 0) best = 0
    else if (node.kind === 'branch') {
      const tried = node.nodes

      for (const [side, children] of group.sides) {
        const isAfter = tried !== undefined && side > 0

        const skippedCost = isAfter
          ? likelier((isHandler(node, side) ? asFailure : past)(ahead(tried, 0, nowhere, passingSearch)))
          : 0

        const total = skippedCost + minGoCost(children)

        if (total < best) best = total
      }
    } else if (node.kind === 'repeat') {
      for (const { inner: children } of group.rounds) {
        const total = minGoCost(children)

        if (total < best) best = total
      }
    } else best = 0

    minEnterCache.set(group, best)

    return best
  }

  const minGoCost = (targetList: TargetList): number => {
    const cached = minGoCache.get(targetList)

    if (cached !== undefined) return cached
    let best = Number.POSITIVE_INFINITY

    for (const group of targetList.groups) {
      const { frame, index } = group

      if (frame === undefined) {
        if (costs.backward < best) best = costs.backward
        continue
      }

      if (keptSequences.has(frame.sequence)) return 0
      const skipCost = likelier(past(aheadCached(frame.sequence, 0, index, passingSearch)))
      const total = skipCost + minEnterCost(group)

      if (total < best) best = total
    }

    const result = Number.isFinite(best) ? best : 0

    minGoCache.set(targetList, result)

    return result
  }

  const canUseLowerBound = (around: Around) => keptFor.size === 0 && around.firsts.length === 0

  let fromNothingCache = new Map<TargetList, readonly Move<H>[]>()

  const goFromNothing = (asking: Asking<H>, targetList: TargetList): readonly Move<H>[] => {
    const cached = fromNothingCache.get(targetList)

    if (cached !== undefined) return cached
    const useBeam = targetList.targets.length >= 16

    const raw = computeGo(
      asking,
      targetList,
      nothing,
      { firsts: noFirsts, place: { at: emptyRounds, item: asking.happening.capture, rounds: [] } },
      0,
      useBeam ? newBeam() : undefined,
      useBeam
    )

    if (raw.length <= 1) {
      fromNothingCache.set(targetList, raw)

      return raw
    }

    const best = raw.toSorted((a, b) => a.cost - b.cost)
    const kept = new Map<number, Move<H>>()

    for (const move of best) {
      const key = keyOf(move.reached)

      if (!kept.has(key)) kept.set(key, move)

      if (kept.size === beamWidth) break
    }

    const result = [...kept.values()]

    fromNothingCache.set(targetList, result)

    return result
  }

  const emptyRounds: Rounds = new Map()

  /** Every way to go from where the Run is in the sequence at `depth` on to one of `targetList`. */
  const go = (
    asking: Asking<H>,
    targetList: TargetList,
    reached: Reached<H>,
    around: Around,
    baseCost: number,
    beam: Beam | undefined,
    recordTop = false
  ): readonly Move<H>[] => {
    if (
      reached === nothing &&
      !recordTop &&
      targetList.targets.length >= 2 &&
      targetList.cacheable &&
      canUseLowerBound(around) &&
      !asking.happening.unnamed
    ) {
      const cached = goFromNothing(asking, targetList)
      const hasRounds = around.place.at.size > 0

      if (!hasRounds && (beam === undefined || cached.length === 0)) return cached
      const out: Move<H>[] = []

      for (const move of cached) {
        if (beam !== undefined && baseCost + move.cost > beam.limit() + costSlack) break
        out.push(
          hasRounds && move.trail !== undefined
            ? { cost: move.cost, reached: move.reached, trail: { withRounds: around.place.at, inner: move.trail } }
            : move
        )
      }

      return out
    }

    return computeGo(asking, targetList, reached, around, baseCost, beam, recordTop)
  }

  const computeGo = (
    asking: Asking<H>,
    targetList: TargetList,
    reached: Reached<H>,
    around: Around,
    baseCost: number,
    beam: Beam | undefined,
    recordTop = false
  ): readonly Move<H>[] => {
    const out: Move<H>[] = []
    const unnamed = asking.happening.unnamed === true
    const useBound = beam !== undefined && canUseLowerBound(around)
    let hasWon = false
    let cachedWon: Won | undefined

    const emit = (move: Move<H>) => {
      if (recordTop && beam !== undefined && (!unnamed || move.cost < likelier(skipping)))
        beam.record(baseCost + move.cost, move.reached)
      out.push(move)
    }

    for (const group of targetList.groups) {
      const { index, frame } = group

      if (frame === undefined || index < reached.index) {
        if (beam !== undefined && baseCost + costs.backward > beam.limit() + costSlack) continue

        for (const target of group.targets) emit(backward(target, reached, around.place, asking))
        continue
      }

      const { node, sequence } = frame

      const before = (won: Won | undefined) => {
        const nextFirsts = firstsAt(sequence, index, won, around.firsts)

        return nextFirsts === around.firsts ? around : { firsts: nextFirsts, place: around.place }
      }

      if (index === reached.index) {
        for (const { move, within } of goOn(asking, group, node, reached.within, before(reached.won), baseCost, beam))
          emit({
            cost: move.cost,
            trail: move.trail,
            reached: placeReached(index, within, reached.won, move)
          })
        continue
      }

      if (useBound && reached === nothing && baseCost + minGoCost(targetList) > beam.limit() + costSlack) break

      if (!hasWon) {
        cachedWon = reached.index < 0 ? reached.won : wonAfter(sequence, reached)
        hasWon = true
      }

      const left = leave(sequence, reached, index, around, asking)

      if (beam !== undefined && baseCost + left.cost + (useBound ? minEnterCost(group) : 0) > beam.limit() + costSlack)
        continue

      for (const { move, within } of enter(asking, group, node, before(cachedWon), baseCost + left.cost, beam))
        emit({
          cost: move.cost + left.cost,
          reached: placeReached(index, within, cachedWon, move),
          trail: joined(left.trail, move.trail)
        })
    }

    return out
  }

  type MutableReached = { -readonly [K in keyof Reached<H>]: Reached<H>[K] }

  const placeReached = (
    index: number,
    within: Within<H> | undefined,
    won: Won | undefined,
    move: Move<H>
  ): Reached<H> => {
    const mr = move.reached

    if (mr === nothing || mr.index !== nothing.index) {
      if (within === undefined && won === undefined) return { index }

      const out: MutableReached = { index }

      if (within !== undefined) out.within = within

      if (won !== undefined) out.won = won

      return out
    }

    const out: MutableReached = { index }

    if (within !== undefined) out.within = within

    if (won !== undefined) out.won = won

    if (mr.order !== undefined) out.order = mr.order

    if (mr.until !== undefined) out.until = mr.until

    if (mr.failedAt !== undefined) out.failedAt = mr.failedAt

    if (mr.stuck !== undefined) out.stuck = mr.stuck

    return out
  }

  type Inside = { readonly move: Move<H>; readonly within: Within<H> | undefined }

  const arriving = (node: OutlineNode, place: Place, asking: Asking<H>, cost = 0): Move<H> => {
    const { happening, start, order: placed } = asking
    const { failed, running, ended } = happening
    const until = running === true ? Number.POSITIVE_INFINITY : ended
    const kept = keptAsOf(node, start, place)

    const misnamed =
      kept !== undefined &&
      kept.name !== happening.name &&
      (() => {
        const found = happening.options.find(option => option.node === node)

        return found !== undefined && found.filled.size > 0 && isOtherRounds(found.filled, place)
      })()

    const nextReached: MutableReached = { index: nothing.index, order: placed }

    if (until !== undefined) {
      nextReached.until = until

      if (failed === true) nextReached.failedAt = until
    }

    if (happening.stuck === true) nextReached.stuck = true

    return {
      cost: cost + (misnamed ? costs.otherRoundsName : 0),
      reached: nextReached,
      trail: placedAt(node, place, asking)
    }
  }

  const roundValue = (node: OutlineNode, { filled }: Target) => {
    const variable = roundVariable(node)

    if (variable === undefined) return undefined

    for (const [hole, text] of filled) if (hole.trim() === variable) return text

    return undefined
  }

  /** Goes on from each of `ways`, which stay apart from whatever goes on beside them. */
  const goAmong = (ways: Alternatives<H>, goFrom: (reached: Reached<H>) => readonly Move<H>[]) => {
    const found = inOneGo(
      likeliest(
        ways.flatMap(way =>
          goFrom(way.reached).map(move => ({
            cost: way.cost + move.cost,
            reached: move.reached,
            trail: joined(way.trail, move.trail)
          }))
        )
      )
    )

    const cost = found[0]?.cost ?? costs.backward

    return { cost, ways: found.map(way => ({ ...way, cost: way.cost - cost })) }
  }

  const atCost = (cost: number, trail?: Trail<H>): Move<H> => ({ cost, reached: nothing, trail })

  const noInside: readonly Inside[] = []

  const enter = (
    asking: Asking<H>,
    group: TargetGroup,
    node: OutlineNode,
    around: Around,
    baseCost: number,
    beam: Beam | undefined
  ): readonly Inside[] => {
    const { happening } = asking
    const { firsts, place } = around

    const here: readonly Inside[] =
      group.here.length === 0
        ? noInside
        : node.kind === 'first'
          ? [
              {
                move: arriving(node, place, asking, otherEntries(node, happening, new Map())),
                within: {
                  kind: 'beside',
                  sides: new Map(),
                  names: new Map(),
                  settled: true,
                  ...(happening.settles === undefined ? undefined : { won: happening.settles })
                }
              }
            ]
          : [{ move: arriving(node, place, asking), within: undefined }]

    if (group.inner.length === 0) return here

    const goIn =
      (children: TargetList, inside: Around, extraCost = 0, innerBeam: Beam | undefined = beam) =>
      (reached: Reached<H>) =>
        go(asking, children, reached, inside, baseCost + extraCost, innerBeam)

    switch (node.kind) {
      case 'branch': {
        const tried = node.nodes
        const against = tried === undefined ? readSides(node, firsts).against : []
        const out: Inside[] = []

        for (const [side, children] of group.sides) {
          const isAfter = tried !== undefined && side > 0

          const skipped: Route<H> = isAfter
            ? (isHandler(node, side) ? asFailure : past)(ahead(tried, 0, around, passingAt(asking.start)))
            : straight

          const cost = likelier(skipped) + (against[side] === true ? costs.losersSide : 0)

          const inside = isAfter ? { firsts: firstsFurther(firsts), place } : around

          if (
            beam !== undefined &&
            baseCost + cost + (canUseLowerBound(inside) ? minGoCost(children) : 0) > beam.limit() + costSlack
          )
            continue

          for (const move of goIn(children, inside, cost)(nothing))
            out.push({
              move: atCost(
                move.cost + cost,
                joined(askedAgain(skipped.again, asking.start, asking.order - 0.5), move.trail)
              ),
              within: { kind: 'one' as const, side, reached: move.reached }
            })
        }

        return out
      }

      case 'repeat': {
        const out: Inside[] = []

        for (const { value, targets: roundTargets, inner: children } of group.rounds) {
          if (
            beam !== undefined &&
            canUseLowerBound(around) &&
            baseCost + minGoCost(children) > beam.limit() + costSlack
          )
            continue

          const round = {
            round: nextRound(),
            filled: filledBy(noneFilled, roundTargets, node),
            earlier: undefined,
            before: nothingBefore,
            wonBefore: []
          }

          for (const move of goIn(children, aroundRound(node, { ...round, filled: noneFilled }, around))(nothing))
            out.push({
              move: atCost(move.cost, move.trail),
              within: { kind: 'round' as const, ...round, reached: move.reached, value }
            })
        }

        return out
      }

      case 'many': {
        const children = group.sides[0]?.[1] ?? emptyTargetList

        return goOnVisits(
          asking,
          node,
          { kind: 'visits', visits: noVisits, latest: unkeyed, busyUntil: Number.NEGATIVE_INFINITY, sideBySide: false },
          around,
          (id, key) => goIn(children, { firsts, place: inItem(place, node, id, key) }, 0, undefined)
        )
      }

      default:
        return [
          ...here,
          ...group.sides.map(([side, children]) => {
            const { cost, ways } = goAmong(fresh, goIn(children, around, 0, undefined))

            return {
              move: atCost(cost + reachedInOrder(node, new Map(), side, around, asking)),
              within: {
                kind: 'beside' as const,
                sides: new Map([[side, ways]]),
                names: node.kind === 'first' ? new Map([[happening.name, side]]) : new Map<string, number>(),
                settled: false
              }
            }
          })
        ]
    }
  }

  /**
   * Goes on in a list, in the item its name holds the key of. A name that holds none is the item's the Step before it
   * was in, as long as no two items are known to have run at once, and the item's the next Step that holds a key is in.
   */
  const goOnVisits = (
    asking: Asking<H>,
    node: OutlineNode,
    within: Extract<Within<H>, { kind: 'visits' }>,
    around: Around,
    goIn: (id: number, key: string) => (reached: Reached<H>) => readonly Move<H>[]
  ): readonly Inside[] => {
    const { capture, start, ended = Number.POSITIVE_INFINITY } = asking.happening
    const { visits, latest, busyUntil } = within

    const placing = (key: string, from: Visit<H>, others: Visits<H>, cost = 0, dropped?: Trail<H>): Inside => {
      const found = goAmong(from.ways, goIn(from.id, key))

      return {
        move: atCost(found.cost + cost, dropped),
        within: {
          kind: 'visits',
          visits: withVisitIn(others, key, { id: from.id, ways: found.ways }),
          latest: key,
          busyUntil: Math.max(busyUntil, ended),
          sideBySide:
            within.sideBySide ||
            (!isSequential(node) && key !== latest && (busyUntil > start || visitIn(others, key) !== undefined))
        }
      }
    }

    const fresher = (): Visit<H> => ({ id: nextRound(), ways: fresh })
    const likelierOf = (a: Inside, b: Inside) => (a.move.cost <= b.move.cost ? a : b)
    const key = capture ?? unkeyed
    const visit = visitIn(visits, key)
    const before = visitIn(visits, latest)

    // A list whose items run one after another goes on to no other once one failed.
    const pastLatest =
      isSequential(node) &&
      before !== undefined &&
      onWithin(node, { ...within, visits: withVisitIn(noVisits, latest, before) }, around, passingAt(start)).through
        ?.pastFailure === true
        ? costs.pastAFailure
        : 0

    if (asking.happening.unnamed === true && before !== undefined) {
      let best: Inside | undefined

      for (const [at, from] of latestVisits(visits, latest)) {
        const placed = placing(at, from, visits)

        best = best === undefined ? placed : likelierOf(best, placed)

        if (best.move.cost === 0) return [best]
      }

      const started = placing(
        key,
        fresher(),
        visits,
        costs.anotherRound + pastLatest,
        trailOfWays(sequencesOf(node)[0] ?? [], visit?.ways ?? [], true)
      )

      return [best === undefined ? started : likelierOf(best, started)]
    }

    if (visit === undefined) {
      const started = placing(key, fresher(), visits, pastLatest)

      if (before === undefined || within.sideBySide) return [started]

      if (key === unkeyed) return [likelierOf(placing(latest, before, visits), started)]

      return latest === unkeyed
        ? [likelierOf(placing(key, before, withoutVisitIn(visits, unkeyed)), started)]
        : [started]
    }

    // In a list in a list, the key is the outer item's.
    const isKeyed =
      key !== unkeyed && (framesOf.get(node) ?? []).filter(frame => frame.node.kind === 'many').length === 1

    return [
      placing(key, visit, visits),
      placing(
        key,
        fresher(),
        visits,
        pastLatest + (isKeyed ? costs.sideBySideVisit : 0),
        trailOfWays(sequencesOf(node)[0] ?? [], visit.ways, true)
      )
    ]
  }

  const happeningsNamed = new Map(
    grouped(
      happenings.filter(({ settles, unnamed }) => settles === undefined && unnamed !== true),
      ({ name }) => name
    )
  )

  /** What a record of a `first` costs whose entries had taken Steps placed elsewhere, or in another entry. */
  const otherEntries = (node: OutlineNode, happening: H, placed: ReadonlyMap<string, number>) => {
    const { settles } = happening

    if (settles === undefined || node.kind !== 'first') return 0

    const keptBefore = ({ keptAt }: H) => keptAt !== undefined && keptAt < happening.start

    const elsewhere = [...settles.taken.keys()].some(
      name => !placed.has(name) && happeningsNamed.get(name)?.some(other => !keptBefore(other)) === true
    )

    const labels = new Set(node.paths.map(path => path.label))

    const inAnother = [...placed].some(([name, side]) => {
      const entry = settles.taken.get(name) ?? settles.winner

      return labels.has(entry) && node.paths[side]?.label !== entry
    })

    return (elsewhere ? costs.otherEntries : 0) + (inAnother ? costs.otherEntries : 0)
  }

  const asksOnce = (node: OutlineNode, targets: readonly Target[]) =>
    node.kind !== 'runtime' && targets.every(target => target.node !== node || target.again !== true)

  /** What getting to the path at `side` from the latest of `sides` costs where they run one after another. */
  const reachedInOrder = (
    node: OutlineNode,
    sides: ReadonlyMap<number, Alternatives<H>>,
    side: number,
    around: Around,
    asking: Asking<H>
  ) => {
    const latest = Math.max(0, ...sides.keys())

    if (!isSequential(node) || side === latest) return 0

    if (side < latest) return costs.backward

    return sequencesOf(node)
      .slice(latest, side)
      .reduce((sum, sequence, index) => {
        const left = (sides.get(latest + index) ?? fresh).map(
          way => way.cost + leave(sequence, way.reached, sequence.length, around, asking).cost
        )

        return sum + Math.min(...left)
      }, 0)
  }

  const goOn = (
    asking: Asking<H>,
    group: TargetGroup,
    node: OutlineNode,
    within: Within<H> | undefined,
    around: Around,
    baseCost: number,
    beam: Beam | undefined
  ): readonly Inside[] => {
    const { happening } = asking
    const { firsts, place } = around

    const here: readonly Inside[] =
      group.here.length === 0
        ? []
        : within?.kind === 'beside'
          ? [
              {
                move: arriving(
                  node,
                  place,
                  asking,
                  within.settled ? costs.askedTwice : otherEntries(node, happening, within.names)
                ),
                within: {
                  ...within,
                  settled: true,
                  ...(happening.settles === undefined ? undefined : { won: happening.settles })
                }
              }
            ]
          : [{ move: arriving(node, place, asking, asksOnce(node, group.targets) ? costs.askedTwice : 0), within }]

    if (group.inner.length === 0 || within === undefined) return here

    const goIn =
      (children: TargetList, inside = around, extraCost = 0, innerBeam: Beam | undefined = beam) =>
      (reached: Reached<H>) =>
        go(asking, children, reached, inside, baseCost + extraCost, innerBeam)

    switch (within.kind) {
      case 'one': {
        const out: Inside[] = []

        for (const [side, children] of group.sides) {
          if (side === within.side) {
            const inside =
              within.triedWon === undefined ? around : { place, firsts: firstsFurther(firsts, within.triedWon) }

            for (const move of goIn(children, inside)(within.reached))
              out.push({
                move: atCost(move.cost, move.trail),
                within: { ...within, reached: move.reached }
              })
            continue
          }

          if (!isTried(node, within.side)) {
            if (beam !== undefined && baseCost + costs.backward > beam.limit() + costSlack) continue

            for (const target of children.targets) out.push({ move: backward(target, nothing, place, asking), within })
            continue
          }

          const tried = sequencesOf(node)[0] ?? []
          const onward = onFrom(tried, within.reached, around, passingAt(asking.start))
          const failed = straightOf(onward.fails)
          const placed = { later: () => trailWithin(node, within, false) }

          const left = isHandler(node, side)
            ? leftBy(failed ?? { ...straight, detour: costs.handlerEntered, placed }, asking)
            : leftBy(past(onward), asking)

          if (beam !== undefined && baseCost + left.cost > beam.limit() + costSlack) continue
          const triedWon = wonInside(tried, within.reached)

          for (const move of goIn(children, { firsts: firstsFurther(firsts, triedWon), place }, left.cost)(nothing))
            out.push({
              move: atCost(move.cost + left.cost, joined(left.trail, move.trail)),
              within: { kind: 'one', side, reached: move.reached, triedWon: byName(triedWon) }
            })
        }

        return out
      }

      case 'beside':
        return [
          ...here,
          ...group.sides.map(([side, children]) => {
            const { cost, ways } = goAmong(within.sides.get(side) ?? fresh, goIn(children, around, 0, undefined))
            const before = reachedInOrder(node, within.sides, side, around, asking)

            return {
              move: atCost(cost + before + (within.settled ? costs.settledAlready : 0)),
              within: {
                ...within,
                sides: new Map([...within.sides, [side, ways]]),
                names: node.kind === 'first' ? new Map([...within.names, [happening.name, side]]) : within.names
              }
            }
          })
        ]
      case 'visits': {
        const children = group.sides[0]?.[1] ?? emptyTargetList

        return goOnVisits(asking, node, within, around, (id, key) =>
          goIn(children, { firsts, place: inItem(place, node, id, key) }, 0, undefined)
        )
      }

      case 'round': {
        const out: Inside[] = []

        for (const { value, targets: roundTargets, inner: children } of group.rounds)
          out.push(
            ...goOnRounds(asking, node, within, value, around, roundTargets, baseCost, beam, (inside, extraCost) =>
              goIn(children, inside, extraCost)
            )
          )

        return out
      }
    }
  }

  /** Goes on in this round of a repeat, or in another. */
  const goOnRounds = (
    asking: Asking<H>,
    node: OutlineNode,
    within: Extract<Within<H>, { kind: 'round' }>,
    value: string | undefined,
    around: Around,
    targets: readonly Target[],
    baseCost: number,
    beam: Beam | undefined,
    goIn: (around: Around, extraCost: number) => (reached: Reached<H>) => readonly Move<H>[]
  ): readonly Inside[] => {
    const misnamed = value !== undefined && within.value !== undefined && value !== within.value
    const sameCost = misnamed ? costs.otherRoundsName : 0
    const out: Inside[] = []

    if (beam === undefined || baseCost + sameCost <= beam.limit() + costSlack)
      for (const move of goIn(aroundRound(node, within, around), sameCost)(within.reached))
        out.push({
          move: atCost(move.cost + sameCost, move.trail),
          within: {
            ...within,
            reached: move.reached,
            value: within.value ?? value,
            filled: filledBy(within.filled, targets, node)
          }
        })

    const another = roundAfter(node, within)
    const route = past(onWithin(node, within, around, passingAt(asking.start)))
    const left = leftBy(isWritten(node) ? route : { ...route, pastFailure: false, pastRunning: false }, asking)

    const cost =
      costs.anotherRound +
      left.cost +
      (value !== undefined && wasEarlier(another.earlier, value) ? costs.otherRoundsName : 0)

    const nextAround = aroundRound(node, another, around)

    if (beam === undefined || baseCost + cost <= beam.limit() + costSlack)
      for (const move of goIn(nextAround, cost)(nothing))
        out.push({
          move: atCost(move.cost + cost, joined(left.trail, move.trail)),
          within: {
            kind: 'round' as const,
            ...another,
            filled: filledBy(noneFilled, targets, node),
            reached: move.reached,
            value
          }
        })

    return out
  }

  const noneFilled: Filled = new Map()

  const nothingBefore: Before = { filled: noneFilled, varying: new Set() }

  const beforeNext = ({ filled, before }: Pick<Extract<Within<H>, { kind: 'round' }>, 'filled' | 'before'>): Before =>
    filled.size === 0
      ? before
      : {
          filled: new Map([...before.filled, ...filled]),
          varying: new Set([
            ...before.varying,
            ...[...filled].flatMap(([hole, texts]) => {
              const earlier = before.filled.get(hole)

              return earlier === undefined || [...texts].every(text => earlier.has(text)) ? [] : [hole]
            })
          ])
        }

  /** `filled` with what the name of a Step of `repeat`'s own, in no repeat or list inside it, filled in. */
  const filledBy = (filled: Filled, targets: readonly Target[], repeat: OutlineNode): Filled => {
    if (keptFor.size === 0) return filled

    const own = targets
      .filter(
        ({ frames }) => frames.findLast(({ node }) => node.kind === 'repeat' || node.kind === 'many')?.node === repeat
      )
      .flatMap(target => [...target.filled].filter(([hole]) => isName.test(hole)))

    if (own.every(([hole, text]) => filled.get(hole)?.has(text) === true)) return filled
    const sum = new Map(filled)

    for (const [hole, text] of own) sum.set(hole, new Set([...(sum.get(hole) ?? []), text]))

    return sum
  }

  const keys = new Map<Reached<H>, number>()
  const keyIds = new Map<string, number>()
  const plainIndexIds = new Map<number, number>()
  let nextKeyId = 0

  const idOf = (text: string) => {
    const existing = keyIds.get(text)

    if (existing !== undefined) return existing
    const id = nextKeyId

    nextKeyId += 1
    keyIds.set(text, id)

    return id
  }

  const oneIds = new Map<number, number>()
  const oneIndexBase = 1024 * 1024

  /** The same for two ways that can go on alike. */
  const keyOf = (reached: Reached<H>): number => {
    const known = keys.get(reached)

    if (known !== undefined) return known

    const wonEmpty = reached.won === undefined || reached.won.size === 0
    const noScalars = reached.failedAt === undefined && reached.until === undefined && reached.stuck !== true

    if (reached.within === undefined && wonEmpty && noScalars) {
      const existing = plainIndexIds.get(reached.index)

      if (existing !== undefined) {
        keys.set(reached, existing)

        return existing
      }

      const id = nextKeyId

      nextKeyId += 1
      plainIndexIds.set(reached.index, id)
      keys.set(reached, id)

      return id
    }

    if (
      wonEmpty &&
      noScalars &&
      reached.within !== undefined &&
      reached.within.kind === 'one' &&
      reached.within.triedWon === undefined &&
      reached.index >= 0 &&
      reached.index < 1024 &&
      reached.within.side >= 0 &&
      reached.within.side < 1024
    ) {
      const innerKey = keyOf(reached.within.reached)
      const packed = innerKey * oneIndexBase + reached.index * 1024 + reached.within.side

      if (Number.isSafeInteger(packed)) {
        const existing = oneIds.get(packed)

        if (existing !== undefined) {
          keys.set(reached, existing)

          return existing
        }

        const id = nextKeyId

        nextKeyId += 1
        oneIds.set(packed, id)
        keys.set(reached, id)

        return id
      }
    }

    const roundValue =
      wonEmpty &&
      noScalars &&
      reached.within !== undefined &&
      reached.within.kind === 'round' &&
      reached.within.wonBefore.length === 0 &&
      reached.within.filled.size === 0
        ? reached.within
        : undefined

    if (roundValue !== undefined) {
      const innerKey = keyOf(roundValue.reached)
      const label = roundValue.value === undefined ? 'undefined' : JSON.stringify(roundValue.value)
      const id = idOf(`r:${reached.index}:${innerKey}:${label}`)

      keys.set(reached, id)

      return id
    }

    const won = wonEmpty
      ? ''
      : [...(reached.won ?? [])].map(([index, firsts]) => `${index}=${winnersKey(firsts)}`).join(',')

    const within = reached.within === undefined ? '' : withinKey(reached.within)

    const id = idOf(
      `${reached.index}|${reached.failedAt ?? ''}|${reached.until ?? ''}|${reached.stuck === true ? 1 : 0}|${won}|${within}`
    )

    keys.set(reached, id)

    return id
  }

  const winnersKey = (won: Winners) =>
    won.map(({ winner, as, failed }) => `${winner}:${as?.join('/') ?? ''}:${failed === true}`).join()

  const waysKey = (ways: Alternatives<H>) => ways.map(way => `${way.cost.toFixed(2)}:${keyOf(way.reached)}`).join()

  const shardKeys = new Map<ReadonlyMap<string, Visit<H>>, number>()

  const shardKey = (shard: ReadonlyMap<string, Visit<H>>) => {
    const known = shardKeys.get(shard)

    if (known !== undefined) return known
    const id = idOf(`shard ${JSON.stringify([...shard].map(([key, visit]) => [key, waysKey(visit.ways)]))}`)

    shardKeys.set(shard, id)

    return id
  }

  const withinKeys = new Map<Within<H>, string>()

  const withinKey = (within: Within<H>): string => {
    const cached = withinKeys.get(within)

    if (cached !== undefined) return cached
    let result: string

    switch (within.kind) {
      case 'one':
        result = `one ${within.side} ${keyOf(within.reached)} ${within.triedWon === undefined ? '' : winnersKey(within.triedWon)}`
        break
      case 'round':
        result = `round ${keyOf(within.reached)} ${within.value === undefined ? 'undefined' : JSON.stringify(within.value)} ${
          within.filled.size === 0 ? '[]' : JSON.stringify([...within.filled].map(([hole, texts]) => [hole, ...texts]))
        } ${within.wonBefore.length === 0 ? '' : winnersKey(within.wonBefore)}`
        break
      case 'beside':
        result = `beside ${within.settled} ${JSON.stringify([...within.names].toSorted(([a], [b]) => (a < b ? -1 : 1)))} ${[
          ...within.sides
        ]
          .map(([side, ways]) => `${side}=${waysKey(ways)}`)
          .toSorted()
          .join(' ')}`
        break
      case 'visits':
        result = `visits ${within.visits.map(shardKey).join()} ${within.sideBySide} ${JSON.stringify(within.latest)}`
        break
    }

    withinKeys.set(within, result)

    return result
  }

  const moveWays = (
    way: Way<H>,
    happening: H,
    start: number,
    placed: number,
    targetList: TargetList,
    beam: Beam
  ): Way<H>[] => {
    const around = { ...nowhere, place: { ...nowhere.place, item: happening.capture } }
    const last = happening.settles === undefined ? placed : way.last

    return go({ happening, start, order: placed }, targetList, way.reached, around, way.cost, beam, true).map(move => ({
      cost: way.cost + move.cost,
      reached: move.reached,
      trail: joined(way.trail, move.trail),
      last
    }))
  }

  const likeliest = function* (ways: readonly Way<H>[]): Turns<Way<H>[]> {
    const least = ways.reduce((lowest, { cost }) => Math.min(lowest, cost), Number.POSITIVE_INFINITY)

    const sorted = ways.filter(({ cost }) => cost <= least + costs.hopeless).toSorted((a, b) => a.cost - b.cost)

    if (sorted.length <= 1) return sorted
    const kept = new Map<number, Way<H>>()

    for (const [index, way] of sorted.entries()) {
      if (index % keysATurn === 0) yield
      const key = keyOf(way.reached)

      if (!kept.has(key)) kept.set(key, way)

      if (kept.size === beamWidth) break
    }

    return [...kept.values()]
  }

  /** What a Run that goes on has asked for again: the Step it waits for, else what it surely has. */
  const waitsFor = (way: Way<H>, time: number): readonly Asked<H>[] => {
    if (keptFor.size === 0) return []

    const { waits } = onFrom(outline, way.reached, nowhere, {
      time,
      weigh: likelier,
      waits: waiting,
      outside: way.outside
    })

    return waits !== undefined && waits.skipped === 0 && waits.against === 0
      ? waits.again
      : surelyAsked(outline, way.reached, nowhere, time, false)
  }

  /**
   * Where a scope that is over ended: the best end it can go on to that ends as the scope did, with a status it
   * returned. One it goes on to without asking for another Step, and on no side a winner speaks against, comes before any
   * other, as an outline holds no `break` and no return out of a helper; of each, one that writes the status before one
   * that may give it; of those, one that skips the fewest Steps. A failure is gone on from through its handler when that
   * leads to such an end.
   */
  const over = (way: Way<H>, time: number) => {
    const sure = () => surelyAsked(outline, way.reached, nowhere, time, true)

    if (ending === undefined) return { end: undefined, again: sure() }

    const searching = (weigh: Weigh, closest: number, pastFailures: boolean) =>
      onFrom(outline, way.reached, nowhere, {
        time,
        weigh,
        outside: way.outside,
        fits: end => (ending.closeness(end) ?? Number.POSITIVE_INFINITY) <= closest,
        throwsUnasked: ending.state === 'succeeded',
        pastFailures
      })

    /** Whether skipping Steps to `end` tells where the scope ended better than its leaving without one does. */
    const tells = ({ through, fails }: Onward<H>, end: EndRoute<H>) =>
      ending.state === 'failed'
        ? end.handled && (fails === undefined || likelier(end) < likelier(fails))
        : !ending.mayFallOff || through === undefined || likelier(end) < likelier(through)

    for (const pastFailures of ending.state === 'succeeded' ? [false, true] : [false]) {
      const reachedStraight = ending.closenesses.find(
        closest => straightOf(searching(straighter, closest, pastFailures).end) !== undefined
      )

      for (const closest of reachedStraight === undefined ? ending.closenesses : [reachedStraight]) {
        const so = searching(likelier, closest, pastFailures)

        if (so.end !== undefined && (reachedStraight !== undefined || tells(so, so.end)))
          return { end: so.end.end, again: so.end.again }
      }
    }

    const { fails } = searching(straighter, 0, false)

    return { end: undefined, again: ending.state === 'failed' && fails?.skipped === 0 ? fails.again : sure() }
  }

  const lastOrder = (node: OutlineNode): number =>
    sequencesOf(node)
      .flat()
      .reduce((latest, inner) => Math.max(latest, lastOrder(inner)), order.get(node) ?? 0)

  const written = (happening: H) =>
    happening.unnamed === true
      ? Number.POSITIVE_INFINITY
      : Math.min(
          ...happening.options.map(({ node }) =>
            happening.settles === undefined ? (order.get(node) ?? 0) : lastOrder(node) + 0.5
          )
        )

  const happened = happenings
    .map(happening => ({ happening, written: written(happening) }))
    .toSorted((a, b) => a.happening.start - b.happening.start || a.written - b.written)

  /** Every way `way` can go on to take in `happening`, the `placed`th to happen. */
  const onwardWith = (way: Way<H>, happening: H, placed: number, targetList: TargetList, beam: Beam): Way<H>[] => {
    const moved = moveWays(way, happening, happening.start, placed, targetList, beam)

    if (happening.unnamed === true)
      return [
        ...moved.filter(({ cost }) => cost < way.cost + likelier(skipping)),
        {
          ...way,
          cost: way.cost + costs.outside,
          outside: { after: way.last, how: happening.stuck === true ? 'stuck' : 'ended' }
        }
      ]

    return happening.settles === undefined || moved.some(({ cost }) => cost === way.cost)
      ? moved
      : [...moved, { ...way, cost: way.cost + costs.recordUnplaced }]
  }

  let ways: Way<H>[] = [{ cost: 0, reached: nothing, trail: undefined }]

  for (const [index, { happening }] of happened.entries()) {
    const targetList = targetListFor(happening.options)

    fromNothingCache = new Map()
    const beam = newBeam()
    const next: Way<H>[] = []

    for (const way of ways) {
      yield

      if (way.cost > beam.limit() + costSlack) break

      for (const candidate of onwardWith(way, happening, index, targetList, beam)) {
        beam.record(candidate.cost, candidate.reached)
        next.push(candidate)
      }
    }

    ways = yield* likeliest(next)
  }

  const [found] =
    ending?.state === 'succeeded'
      ? ways
          .map(way => ({ ...way, cost: way.cost + skippedIn(outline, way.reached, nowhere) }))
          .toSorted((a, b) => a.cost - b.cost)
      : ways

  if (found === undefined) return { placements: [] }

  const latest = Math.max(
    ...happenings.map(({ start, keptAt = start, ended = start }) => Math.max(start, keptAt, ended))
  )

  const { end, again } = ending === undefined ? { end: undefined, again: waitsFor(found, latest) } : over(found, latest)

  const placements = placementsIn(
    joined(
      found.trail,
      trailOf(outline, found.reached, ending?.state === 'succeeded'),
      askedAgain(again, latest, happenings.length)
    )
  )

  const ended = end && { node: end.node, start: latest, rounds: end.at }
  const inItems = withItems<Omit<Placement<H>, 'happening'>>(ended === undefined ? [] : [ended], placements, framesOf)

  return {
    placements: withKeptEntries(withRounds(withItems(placements, placements, framesOf), framesOf), framesOf, keptAsOf),
    ...(inItems[0] === undefined ? undefined : { end: inItems[0] })
  }
}

/** Gives a Step whose name does not tell which list item it is the item it was placed in. */
const withItems = <Placed extends Omit<Placement<Happening>, 'happening'>>(
  found: readonly Placed[],
  placements: readonly Omit<Placement<Happening>, 'happening'>[],
  framesOf: ReadonlyMap<OutlineNode, readonly Frame[]>
) => {
  const visitsOf = ({ node: placed, rounds }: Omit<Placement<Happening>, 'happening'>) =>
    (framesOf.get(placed) ?? []).flatMap(({ node }) => {
      const visit = node.kind === 'many' ? rounds.get(node) : undefined

      return visit === undefined ? [] : [visit]
    })

  const items = new Map(
    placements.flatMap(placement =>
      placement.capture === undefined ? [] : visitsOf(placement).map(visit => [visit, placement.capture] as const)
    )
  )

  return found.map(placement => {
    const capture =
      placement.capture ??
      visitsOf(placement)
        .map(visit => items.get(visit))
        .find(item => item !== undefined)

    return capture === undefined ? placement : { ...placement, capture }
  })
}

const repeatsAround = (frames: readonly Frame[]) =>
  frames.slice(0, -1).flatMap(({ node }) => (node.kind === 'repeat' ? [node] : []))

/** Gives a Step that came out of order the round of each repeat around it that the Step before it there was in. */
const withRounds = <H extends Happening>(
  placements: readonly Placement<H>[],
  framesOf: ReadonlyMap<OutlineNode, readonly Frame[]>
) =>
  placements.map((placement, index) => {
    const missing = repeatsAround(framesOf.get(placement.node) ?? []).filter(node => !placement.rounds.has(node))

    if (missing.length === 0) return placement

    const roundOf = (node: OutlineNode) =>
      placements
        .slice(0, index)
        .findLast(other => other.rounds.has(node))
        ?.rounds.get(node) ?? 0

    return {
      ...placement,
      rounds: new Map([...placement.rounds, ...missing.map(node => [node, roundOf(node)] as const)])
    }
  })

/** Adds to each `first` the Run reached the Steps its entries lead with that an earlier `first` kept running. */
const withKeptEntries = <H extends Happening>(
  placements: readonly Placement<H>[],
  framesOf: ReadonlyMap<OutlineNode, readonly Frame[]>,
  keptAsOf: (node: OutlineNode, time: number, place: Place) => H | undefined
): readonly Placement<H>[] => {
  type Instance = {
    readonly node: Extract<OutlineNode, { kind: 'first' }>
    readonly start: number
    readonly rounds: Rounds
    readonly capture?: string
    readonly sides: Set<number>
  }

  const instances = new Map<string, Instance>()
  const ids = new Map<OutlineNode, number>()

  for (const placement of placements) {
    const frames = framesOf.get(placement.node) ?? []

    frames.forEach(({ node }, depth) => {
      if (node.kind !== 'first') return
      const around = frames.slice(0, depth + 1)
      const rounds = new Map(repeatsAround(around).map(repeat => [repeat, placement.rounds.get(repeat) ?? 0]))
      const inMany = around.some(frame => frame.node.kind === 'many')
      const capture = inMany ? placement.capture : undefined

      ids.set(node, ids.get(node) ?? ids.size)
      const key = JSON.stringify([ids.get(node), [...rounds.values()], capture])
      const side = frames[depth + 1]?.side

      const instance = instances.get(key) ?? {
        node,
        start: placement.start,
        rounds,
        ...(capture === undefined ? undefined : { capture }),
        sides: new Set<number>()
      }

      if (side !== undefined) instance.sides.add(side)
      instances.set(key, instance)
    })
  }

  const placeOf = (item: string | undefined): Place => ({ at: new Map(), item, rounds: [] })

  const leading = (sequence: readonly OutlineNode[], time: number, item: string | undefined): OutlineNode[] => {
    const asked: OutlineNode[] = []

    for (const node of sequence) {
      if (node.kind === 'branch' && node.nodes !== undefined) {
        const inner = leading(node.nodes, time, item)

        asked.push(...inner)

        if (inner.length < node.nodes.length) break
      } else if (keptAsOf(node, time, placeOf(item)) === undefined) break
      else asked.push(node)
    }

    return asked
  }

  const again = [...instances.values()].flatMap(({ node, start, rounds, capture, sides }) =>
    node.paths.flatMap((path, side) =>
      sides.has(side)
        ? []
        : leading(path.nodes, start, capture).flatMap(asked => {
            const happening = keptAsOf(asked, start, placeOf(capture))

            return happening === undefined
              ? []
              : [
                  {
                    happening,
                    node: asked,
                    start,
                    rounds,
                    ...(capture === undefined ? undefined : { capture })
                  }
                ]
          })
    )
  )

  return [...placements, ...again]
}
