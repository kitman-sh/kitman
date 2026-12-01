import { toDate, toIso } from './time'

/**
 * What a Runner claims first: work of a Run shipping merged work, then work of a Run already in progress, then a Run
 * that finishes a ChangeRequest, then a new Run.
 */
export const ClaimRanks = ['shipping', 'in_progress', 'finishing', 'new'] as const

export type ClaimRank = (typeof ClaimRanks)[number]

/**
 * The ranks a Work Unit stores, by their index in `claim_rank`. Shipping is read at the claim instead, as a Release, a
 * Shepherd holding its branch's merge turn, or a Child Run of either.
 */
export const StoredClaimRanks = ['in_progress', 'finishing', 'new'] as const satisfies readonly ClaimRank[]

/** A Work Unit's rank from its stored `claim_rank` and whether its Run ships merged work. */
export const claimRankOf = (stored: number, ships: boolean): ClaimRank =>
  ships ? 'shipping' : (StoredClaimRanks[stored] ?? 'in_progress')

/** What orders a Work Unit waiting for a Runner. */
export interface ClaimOrdered {
  readonly id: string
  readonly rank: ClaimRank
  /** `agedUrgency`: 1 urgent to 5 for no priority. */
  readonly urgency: number
  readonly rootRunCreatedAt: Date
  readonly createdAt: Date
}

/** How many hours a Team's queued work waits before it gains a priority level, unless the Team sets it. */
export const DefaultHoursPerPriorityLevel = 1

/** What a Work Unit's urgency ages from. */
export interface AgingPriority {
  /** The Run's Task priority: 1 urgent to 4 low, and 5 for none or no Task. */
  readonly priority: number
  /** The Team's hours of waiting per priority level gained. */
  readonly hoursPerPriorityLevel: number
  /** When the Work Unit was queued. */
  readonly createdAt: Date
}

const levelMillis = (work: AgingPriority) => work.hoursPerPriorityLevel * 3_600_000

/** The priority a queued Work Unit claims at: one level more urgent for each period it has waited, up to urgent. */
export const agedUrgency = (work: AgingPriority, now: Date) =>
  Math.max(1, work.priority - Math.floor(Math.max(0, now.getTime() - work.createdAt.getTime()) / levelMillis(work)))

/** When waiting next makes the Work Unit more urgent, if it is not urgent already. */
const nextLevelAt = (work: AgingPriority, now: Date) => {
  const urgency = agedUrgency(work, now)

  return urgency === 1
    ? undefined
    : new Date(work.createdAt.getTime() + (work.priority - urgency + 1) * levelMillis(work))
}

export interface QueuedWork extends Omit<ClaimOrdered, 'urgency'>, AgingPriority {
  readonly runId: string
}

export const compareClaimOrder = (a: ClaimOrdered, b: ClaimOrdered) =>
  ClaimRanks.indexOf(a.rank) - ClaimRanks.indexOf(b.rank) ||
  a.urgency - b.urgency ||
  a.rootRunCreatedAt.getTime() - b.rootRunCreatedAt.getTime() ||
  a.createdAt.getTime() - b.createdAt.getTime() ||
  a.id.localeCompare(b.id)

export interface QueuePlace {
  /** 1 plus the other Runs with work ahead of it. */
  readonly position: number
  /** Why it waits, as a clause: the other Runs ahead of it, and when waiting moves it up. */
  readonly reason: string
  /** When waiting first takes it ahead of a Run that is ahead of it now. */
  readonly movesUpAt?: Date
  /** Why no online Runner that reaches it can run it, which its place in the queue would hide. */
  readonly unrunnable?: string
  /** When the quota an agent Step waits on resets, which its place in the queue would hide. */
  readonly quotaUntil?: string
}

/** What a Runner reports it can do that a Work Unit needs, which a Runner from before it was added lacks. */
export type RunnerCapability = 'compare' | 'deploy' | 'measure' | 'resolve' | 'versions' | 'command' | 'applyChange'

/** Why an online Runner that reaches a Work Unit cannot run it. */
export type RunnerLack =
  /** Its kitman is from before the capability. */
  | { readonly kind: 'capability'; readonly capability: RunnerCapability }
  | { readonly kind: 'agent_steps' }
  /** None of the Harnesses the Step may launch on; an empty list is a Step that launches on the default Harness. */
  | { readonly kind: 'harness'; readonly harnesses: readonly string[] }
  | { readonly kind: 'sandbox'; readonly sandbox: string }

/** An online Runner that reaches a Work Unit and cannot run it, with the kitman it last reported. */
export interface LackingRunner {
  readonly name: string
  readonly version?: string
  readonly lack: RunnerLack
}

/** Why no Runner can be offered work at all, whatever is online. */
export type NoRunner = 'requester_runner_offline' | 'no_requester'

const capabilityWords: Record<RunnerCapability, string> = {
  compare: 'revision comparisons',
  deploy: 'deploys',
  measure: 'measures',
  resolve: 'revision resolves',
  versions: 'version reads',
  command: 'commands',
  applyChange: 'applyChange Steps'
}

const noRunnerWords: Record<NoRunner, string> = {
  requester_runner_offline: "only its requester's personal Runner runs its .kitman/deploy, and none is online",
  no_requester: "only its requester's personal Runner runs its .kitman/deploy, and its Run has no requester"
}

const kitmanOf = (runner: Pick<LackingRunner, 'version'>) =>
  runner.version === undefined ? 'kitman of unknown version' : `kitman ${runner.version}`

const listed = (words: readonly string[]) =>
  words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`

const lackWords = (runner: LackingRunner) => {
  switch (runner.lack.kind) {
    case 'capability':
      return `runs ${kitmanOf(runner)}, which does not run ${capabilityWords[runner.lack.capability]}`
    case 'agent_steps':
      return 'takes no agent Steps'
    case 'harness':
      return runner.lack.harnesses.length === 0
        ? 'has no default Harness'
        : `has none of its Harnesses (${listed(runner.lack.harnesses)})`
    case 'sandbox':
      return `has no ${runner.lack.sandbox} sandbox`
  }
}

/** Why work waits with none of the online Runners that reach it able to run it, `lacking`, or `none` able at all. */
export const unrunnableWords = (lacking: readonly LackingRunner[], none?: NoRunner) => {
  if (none !== undefined) return noRunnerWords[none]

  const capabilities = new Set(
    lacking.map(runner => (runner.lack.kind === 'capability' ? runner.lack.capability : undefined))
  )

  const [shared] = capabilities

  return lacking.length > 1 && capabilities.size === 1 && shared !== undefined
    ? `Runners ${listed(lacking.map(runner => `"${runner.name}" (${kitmanOf(runner)})`))} do not run ${capabilityWords[shared]}`
    : lacking.map(runner => `Runner "${runner.name}" ${lackWords(runner)}`).join('; ')
}

const aheadLabels = {
  shipping: ['Run shipping merged work', 'Runs shipping merged work'],
  in_progress: ['Run already in progress', 'Runs already in progress'],
  finishing: ['Run finishing a ChangeRequest', 'Runs finishing ChangeRequests'],
  urgent: ['Run of a more urgent Task', 'Runs of more urgent Tasks'],
  earlier: ['Run queued earlier', 'Runs queued earlier']
} as const

type AheadKind = keyof typeof aheadLabels

const aheadKinds: readonly AheadKind[] = ['shipping', 'in_progress', 'finishing', 'urgent', 'earlier']

type Aged = QueuedWork & ClaimOrdered

const agedAt = (queue: readonly QueuedWork[], now: Date): readonly Aged[] =>
  queue.map(work => ({ ...work, urgency: agedUrgency(work, now) }))

const aheadKind = (ahead: Aged, place: Aged): AheadKind =>
  ahead.rank !== place.rank && ahead.rank !== 'new' ? ahead.rank : ahead.urgency < place.urgency ? 'urgent' : 'earlier'

/** The first time a Work Unit gains a level at which `place` goes ahead of all the work of a Run now ahead of it. */
const movesUpAt = (queue: readonly QueuedWork[], place: QueuedWork, runsAhead: ReadonlySet<string>, now: Date) => {
  if (runsAhead.size === 0) return undefined

  const times = new Set<number>()

  for (const work of queue.filter(other => other.rank === place.rank)) {
    for (let at = nextLevelAt(work, now); at !== undefined; at = nextLevelAt(work, at)) times.add(at.getTime())
  }

  return [...times]
    .toSorted((a, b) => a - b)
    .map(time => new Date(time))
    .find(at => {
      const aged = agedAt(queue, at)
      const me = aged.find(work => work.id === place.id)

      return (
        me !== undefined &&
        [...runsAhead].some(runId => aged.every(work => work.runId !== runId || compareClaimOrder(work, me) > 0))
      )
    })
}

const durationWords = (from: Date, to: Date) => {
  const minutes = Math.ceil((to.getTime() - from.getTime()) / 60_000)
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60

  return [hours === 0 ? [] : [`${hours} h`], rest === 0 ? [] : [`${rest} min`]].flat().join(' ')
}

const reasonFor = (ahead: ReadonlyMap<AheadKind, number>) => {
  const parts = aheadKinds.flatMap(kind => {
    const count = ahead.get(kind) ?? 0
    const [one, many] = aheadLabels[kind]

    return count === 0 ? [] : [`${count} ${count === 1 ? one : many}`]
  })

  return parts.length === 0 ? 'next in line for a free Runner slot' : `behind ${parts.join(', ')}`
}

/**
 * Each queued Work Unit's place in the claim order at `now`, which other Runs have work ahead of it, and when waiting
 * takes it ahead of one of them.
 */
export const queuePlaces = (now: Date, queue: readonly QueuedWork[]): ReadonlyMap<string, QueuePlace> => {
  const ordered = agedAt(queue, now).toSorted(compareClaimOrder)

  return new Map(
    ordered.map((place, index) => {
      const runsAhead = new Map<string, AheadKind>()

      for (const earlier of ordered.slice(0, index)) {
        if (earlier.runId !== place.runId && !runsAhead.has(earlier.runId)) {
          runsAhead.set(earlier.runId, aheadKind(earlier, place))
        }
      }

      const ahead = new Map<AheadKind, number>()

      for (const kind of runsAhead.values()) ahead.set(kind, (ahead.get(kind) ?? 0) + 1)

      const position = runsAhead.size + 1
      const reason = reasonFor(ahead)
      const upAt = movesUpAt(queue, place, new Set(runsAhead.keys()), now)

      return [
        place.id,
        upAt === undefined
          ? { position, reason }
          : { position, reason: `${reason}, moving up in ${durationWords(now, upAt)} as it waits`, movesUpAt: upAt }
      ] as const
    })
  )
}

const utcTime = (timestamp: string) => {
  const iso = toIso(Math.ceil(toDate(timestamp).getTime() / 1000) * 1000)

  return `${iso.slice(0, iso.endsWith(':00.000Z') ? 16 : 19).replace('T', ' ')} UTC`
}

export const queueWords = (place: Pick<QueuePlace, 'position' | 'reason' | 'unrunnable' | 'quotaUntil'>) => {
  const held = [
    ...(place.quotaUntil === undefined ? [] : [`waiting on quota until ${utcTime(place.quotaUntil)}`]),
    ...(place.unrunnable === undefined ? [] : [`no online Runner can run it: ${place.unrunnable}`])
  ]

  return held.length === 0 ? `#${place.position} in the queue, ${place.reason}` : held.join('; ')
}
