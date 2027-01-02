import { hasOtherwise, type OutlineBranch } from './loop-outline'

/** The entry that won a `first`, the name of each of its entries, and the names the code gives its result. */
export type FirstSettled = {
  readonly winner: string
  readonly entries: ReadonlySet<string>
  readonly as?: readonly string[] | undefined
  /** It failed, or what tried it did. */
  readonly failed?: boolean
  /** Only a test of its own name is about it. */
  readonly byName?: boolean
}

/**
 * A `first` before a branch; `apart` when a branch lies between it and the `first` after it, and `far` when a Step does
 * or it settled in a part before, so that only a test of its own name is about it.
 */
export type FirstBefore = FirstSettled & { readonly apart: boolean; readonly far: boolean }

/** The `first`s before a branch, the nearest one first, and the names of the results its conditions can test. */
type Deciding = { readonly firsts: readonly FirstBefore[]; readonly branch: OutlineBranch }

const closing: ReadonlyMap<string, string> = new Map([
  ['(', ')'],
  ['[', ']'],
  ['{', '}']
])

/** How many brackets are open after each character of `text`, and more than any number inside quotes. */
const depths = (text: string) => {
  const open: string[] = []
  const found: number[] = []
  let quote: string | undefined
  let escaped = false

  for (const char of text.split('')) {
    const quoted = quote !== undefined
    const closes = closing.get(char)

    if (quoted) {
      if (char === quote && !escaped) quote = undefined
      escaped = char === '\\' && !escaped
    } else if (char === "'" || char === '"' || char === '`') quote = char
    else if (closes !== undefined) open.push(closes)
    else if (char === open.at(-1)) open.pop()

    found.push(quoted || quote !== undefined ? Number.POSITIVE_INFINITY : open.length)
  }

  return found
}

/** `text` split at each `operator` outside quotes and brackets. */
const splitAt = (text: string, operator: string) => {
  const parts: string[] = []
  let from = 0

  depths(text).forEach((depth, index) => {
    if (depth !== 0 || index < from || !text.startsWith(operator, index)) return
    parts.push(text.slice(from, index))
    from = index + operator.length
  })

  return [...parts, text.slice(from)]
}

/** What is inside the brackets around the whole of `text`. */
const unwrapped = (text: string) =>
  text.startsWith('(') && text.endsWith(')') && depths(text).indexOf(0) === text.length - 1
    ? text.slice(1, -1)
    : undefined

const anyHolds = (truths: readonly (boolean | undefined)[]) =>
  truths.includes(true) ? true : truths.every(truth => truth === false) ? false : undefined

const negated = (truth: boolean | undefined) => (truth === undefined ? undefined : !truth)

const tag = (subject: string) => String.raw`(?:(?<${subject}>[\w$.?!]+)\.)?_tag`

const tested = new RegExp(
  String.raw`^(?:${tag('of')}\s*(?<after>[!=]==?|\bis\b)\s*(['"])(?<entry>[^'"]*)\3|(['"])(?<first>[^'"]*)\5\s*(?<before>[!=]==?)\s*${tag('by')})$`,
  'u'
)

/** Whether `entry` won a `first`; not known when the name it gave its result to holds something else as it failed. */
const isWonBy = ({ failed, winner }: FirstSettled, entry: string, holdsElse = false) =>
  failed !== true ? winner === entry : holdsElse ? undefined : false

/** The latest `first` whose result `subject` is; where the outline does not say, the nearest, unless one beside differs. */
const deciding = (entry: string, subject: string, { firsts, branch }: Deciding) => {
  const names = branch.tested?.[subject]

  if (names !== undefined) return firsts.find(({ as = [] }) => as.some(name => names.includes(name)))
  const near = firsts.filter(first => first.entries.has(entry) && !first.far)
  const apart = firsts.findIndex((first, index) => index > 0 && first.apart)
  const beside = apart === -1 ? near : near.filter(first => firsts.indexOf(first) < apart)
  const [nearest] = beside.length === 0 ? near : beside

  return beside.some(first => isWonBy(first, entry) !== (nearest && isWonBy(nearest, entry))) ? undefined : nearest
}

/** Whether `condition` holds, when it tests only which entry of a `first` won. */
const holds = (condition: string, firsts: Deciding): boolean | undefined => {
  const text = condition.trim()
  const inner = unwrapped(text)

  if (inner !== undefined) return holds(inner, firsts)
  const either = splitAt(text, '||')

  if (either.length > 1) return anyHolds(either.map(part => holds(part, firsts)))
  const both = splitAt(text, '&&')

  if (both.length > 1) return negated(anyHolds(both.map(part => negated(holds(part, firsts)))))

  if (text.startsWith('!') && unwrapped(text.slice(1).trim()) !== undefined)
    return negated(holds(text.slice(1), firsts))
  const test = tested.exec(text)?.groups
  const entry = test?.entry ?? test?.first

  if (entry === undefined) return undefined
  const subject = (test?.of ?? test?.by ?? '_tag').replaceAll(/[?!]/gu, '')
  const first = deciding(entry, subject, firsts)
  const truth = first === undefined ? undefined : isWonBy(first, entry, firsts.branch.orElse?.includes(subject))

  return (test?.after ?? test?.before)?.startsWith('!') === true ? negated(truth) : truth
}

/** A `switch` side's cases are one label, as `next._tag is 'approved' or default`. */
const sideHolds = (label: string, firsts: Deciding) => anyHolds(label.split(' or ').map(part => holds(part, firsts)))

export type BranchReading = {
  /** The side the Run takes. */
  readonly sure: number | undefined
  /** Whether each side is one the Run does not take. */
  readonly against: readonly boolean[]
  /** Whether the Run does not go past them all. */
  readonly againstNone: boolean
}

const emptyBranchReadings = new WeakMap<OutlineBranch, BranchReading>()

/** What the winners of the `first`s right before a branch say of its sides. */
export const readBranch = (branch: OutlineBranch, firsts: readonly FirstBefore[]): BranchReading => {
  const { paths } = branch

  if (firsts.length === 0) {
    const cached = emptyBranchReadings.get(branch)

    if (cached !== undefined) return cached
    const empty: BranchReading = { sure: undefined, against: paths.map(() => false), againstNone: false }

    emptyBranchReadings.set(branch, empty)

    return empty
  }

  const otherwise = paths.findIndex(path => hasOtherwise([path]))
  const read = paths.map(path => sideHolds(path.label, { firsts, branch }))

  const truths = read.map((truth, side) =>
    side === otherwise && truth === undefined
      ? read.every((other, index) => index === side || other === false)
        ? true
        : read.includes(true)
          ? false
          : undefined
      : truth
  )

  const held = truths.indexOf(true)

  return {
    sure: held !== -1 && truths.slice(0, held).every(truth => truth === false) ? held : undefined,
    against: truths.map((truth, side) => truth === false || (held !== -1 && side > held)),
    againstNone: held !== -1
  }
}

/**
 * The `first`s before a branch at `index` that `wonAt` says settled, then those `outside`; no winner is handed on past a
 * node under the names `assigned` says it gave something else.
 */
export const firstsBefore = <Node extends { readonly kind: string }>(
  sequence: readonly Node[],
  index: number,
  wonAt: (index: number) => readonly FirstSettled[],
  assigned: (node: Node) => readonly string[] | undefined,
  outside: readonly FirstBefore[]
): readonly FirstBefore[] => {
  const firsts: FirstBefore[] = []
  const given = new Set<string>()
  let apart = false
  let far = false

  const reaching = <First extends FirstSettled>(first: First): First[] => {
    const { as = [] } = first
    const left = as.filter(name => !given.has(name))

    if (left.length === as.length) return [first]

    return left.length === 0 ? [] : [{ ...first, as: left }]
  }

  for (let before = index - 1; before >= 0; before -= 1) {
    const node = sequence[before]

    if (node === undefined) break
    const won = wonAt(before)
    const isNear = won.some(first => first.byName !== true)
    const isBranch = node.kind === 'branch'
    const assigns = isNear ? undefined : assigned(node)

    far ||= assigns !== undefined
    firsts.push(
      ...won.flatMap(reaching).map(first => ({ ...first, apart: apart || isBranch, far: far || first.byName === true }))
    )

    for (const name of assigns ?? []) given.add(name)
    apart = isBranch || (apart && !isNear)
    far ||= !isNear && !isBranch
  }

  return [
    ...firsts,
    ...outside.flatMap((first, at) =>
      reaching(first).map(left => ({ ...left, apart: left.apart || at === 0, far: left.far || far }))
    )
  ]
}
