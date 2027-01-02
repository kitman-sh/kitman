import type { RunsAhead } from './projected-status'
import type { BuildArchitecture } from './build-platform'
import { policyLevelNames, type PolicyLevel } from './policy'
import type { RunSandbox } from './execution-backend'
import type { ProviderSignIn } from './runner-eligibility'
import { toDate, toIso } from './time'
import { projectPlatformNames, type ProjectPlatform } from './project-platform'
import type { ResourcePool } from './resource-class'

/**
 * What a Runner claims first: work of a Run shipping merged work, then work of a Run already in progress, then a Run
 * that finishes a ChangeRequest, then a new Run. Overdue work crosses the last three by `ClaimTurn`.
 */
export const ClaimRanks = ['shipping', 'in_progress', 'finishing', 'new'] as const

export type ClaimRank = (typeof ClaimRanks)[number]

/**
 * The ranks a Work Unit stores, by their index in `claim_rank`. Shipping is read at the claim instead, as a Release, a
 * Conductor holding its branch's merge turn, merged while a `drain` Release waits for it, or in the merge queue, or a
 * Child Run of any.
 */
export const StoredClaimRanks = ['in_progress', 'finishing', 'new'] as const satisfies readonly ClaimRank[]

/** A Work Unit's rank from its stored `claim_rank` and whether its Run ships merged work. */
export const claimRankOf = (stored: number, ships: boolean): ClaimRank =>
  ships ? 'shipping' : (StoredClaimRanks[stored] ?? 'in_progress')

/** What orders a Work Unit waiting for a Runner. */
export interface ClaimOrdered {
  readonly id: string
  readonly rank: ClaimRank
  /** The stored `claim_rank`, which still orders work of one kind within `shipping`, as its claim does. */
  readonly claimRank?: number
  /** The kind of Work Unit: a claim takes each kind's first by `claim_rank`, then the first of those heads. */
  readonly kind?: string
  /** `agedUrgency`: 1 urgent to 5 for no priority. */
  readonly urgency: number
  /** The Run's Task priority, which orders before aged urgency until the work is overdue. */
  readonly priority: number
  /** `overdueAt`, once it has passed: overdue work goes first by `ClaimTurn`, the earliest overdue first. */
  readonly overdueSince?: Date | null | undefined
  /** Its `overdueSince` was recorded, so it goes ahead of work not yet recorded that went past its bound as late. */
  readonly overdueRecorded?: boolean
  readonly rootRunCreatedAt: Date
  readonly createdAt: Date
}

/**
 * What a RunnerReplica's next claim takes first, after shipping work: `overdue` work of any rank, or work
 * `in_progress` once its last claim took an overdue Run ahead of that. So overdue Runs start, and Runs in progress
 * keep every other claim.
 */
export type ClaimTurn = 'overdue' | 'in_progress'

type Ranked = Pick<ClaimOrdered, 'rank' | 'overdueSince'>

const waitsBehindInProgress = (work: Pick<ClaimOrdered, 'rank'>) => work.rank === 'finishing' || work.rank === 'new'

/** Whether the work goes ahead of work in progress that is not overdue, or overdue later. */
const crosses = (work: Ranked) => waitsBehindInProgress(work) && work.overdueSince != null

/** Whose turn the replica's next claim is, once it `claimed` work on `turn`. */
export const nextClaimTurn = (turn: ClaimTurn, claimed: Ranked): ClaimTurn => {
  if (claimed.rank === 'in_progress') return 'overdue'

  return crosses(claimed) ? 'in_progress' : turn
}

/** How many hours a Team's queued work waits before it gains a priority level, unless the Team sets it. */
export const DefaultHoursPerPriorityLevel = 1

/** What a Workspace's queue observed at a claim: the Work Units waiting for a slot, and those settled lately. */
export interface QueueThroughput {
  /**
   * Live Work Units of the Workspace queued for a slot no later than the Work Unit (running, unpaused, and not parked
   * on a Question): work queued after it never pushes its bound back.
   */
  readonly queued: number
  /** Work Units of the Workspace that completed or failed in the `ThroughputWindowHours` before. */
  readonly served: number
  /** The latest time recorded past its bound among the Workspace's queued Work Units: see `passedBoundAt`. */
  readonly latestOverdue?: Date | null | undefined
}

/** The hours of settled work a queue's throughput is read over. */
export const ThroughputWindowHours = 6

/** How many times the queue's drain time work waits before it is overdue. */
export const OverdueDrainMultiple = 2

/** What a Work Unit's urgency ages from. */
export interface AgingPriority {
  /** The Run's Task priority: 1 urgent to 4 low, and 5 for none or no Task. */
  readonly priority: number
  /** The Team's hours of waiting per priority level gained. */
  readonly hoursPerPriorityLevel: number
  /** When the Work Unit was queued. */
  readonly createdAt: Date
  /** Its Workspace's queue, when observed; without it work is overdue only at the ceiling of `overdueAfter`. */
  readonly throughput?: QueueThroughput | undefined
}

const levelMillis = (work: AgingPriority) => work.hoursPerPriorityLevel * 3_600_000

/** The priority a queued Work Unit claims at: one level more urgent for each period it has waited, up to urgent. */
export const agedUrgency = (work: AgingPriority, now: Date) =>
  Math.max(1, work.priority - Math.floor(Math.max(0, now.getTime() - work.createdAt.getTime()) / levelMillis(work)))

/** The priority of a Run whose Task has none, or that has no Task. */
export const NoPriority = 5

/**
 * How long a Work Unit waits before it is overdue and goes ahead of more urgent Tasks' work, and of Runs in progress:
 * `OverdueDrainMultiple` times as long as its queue's observed throughput takes to serve what waits now. It is at
 * most as long as work with no priority takes to age to urgent and one period more, which is also the bound while
 * nothing was served. It is the same for every priority, so overdue work goes in the order it was queued.
 */
export const overdueAfterMillis = (work: AgingPriority) => {
  const ceiling = NoPriority * levelMillis(work)
  const observed = work.throughput

  if (observed === undefined || observed.served <= 0) return ceiling

  const drainMillis = (observed.queued * ThroughputWindowHours * 3_600_000) / observed.served

  return Math.min(ceiling, OverdueDrainMultiple * drainMillis)
}

/** When the Work Unit is overdue: `overdueAfterMillis` after it was queued. */
export const overdueAt = (work: AgingPriority) => new Date(work.createdAt.getTime() + overdueAfterMillis(work))

/** `overdueAt` once it has passed by `now`. */
export const overdueSince = (work: AgingPriority, now: Date) => {
  const at = overdueAt(work)

  return at <= now ? at : undefined
}

/**
 * When a Work Unit went past its bound, as its claim orders it: the time recorded once it was seen past it, which
 * never moves however its bound changes after; or, until one is recorded, `overdueSince`, though not before its
 * queue's `latestOverdue`, as it was not seen past its bound before then.
 */
export const passedBoundAt = (work: AgingPriority & { readonly overdueSince?: Date | null | undefined }, now: Date) => {
  if (work.overdueSince != null) return work.overdueSince
  const at = overdueSince(work, now)
  const latest = work.throughput?.latestOverdue

  return at === undefined || latest == null || at >= latest ? at : latest
}

/** How long the queue takes on average to release a slot at its observed throughput, while it served any. */
export const slotReleaseMillis = (throughput: QueueThroughput | undefined) =>
  throughput === undefined || throughput.served <= 0
    ? undefined
    : (ThroughputWindowHours * 3_600_000) / throughput.served

/** When waiting next makes the Work Unit more urgent, if it is not urgent already. */
const nextLevelAt = (work: AgingPriority, now: Date) => {
  const urgency = agedUrgency(work, now)

  return urgency === 1
    ? undefined
    : new Date(work.createdAt.getTime() + (work.priority - urgency + 1) * levelMillis(work))
}

export interface QueuedWork extends Omit<ClaimOrdered, 'urgency' | 'overdueSince'>, AgingPriority {
  readonly runId: string
  /** Its Run's Loop, which names it to what waits behind it. */
  readonly loop?: RunsAhead['loop']
  /** When it was recorded past its bound, which keeps its place among overdue work: see `passedBoundAt`. */
  readonly overdueSince?: Date | null | undefined
}

const overdueOrder = (work: ClaimOrdered) => work.overdueSince?.getTime() ?? Number.POSITIVE_INFINITY

const compareOverdue = (a: ClaimOrdered, b: ClaimOrdered) => {
  const [first, second] = [overdueOrder(a), overdueOrder(b)]

  if (first !== second) return first < second ? -1 : 1

  return first === Number.POSITIVE_INFINITY
    ? 0
    : Number(b.overdueRecorded === true) - Number(a.overdueRecorded === true)
}

const compareHaving = (rank: ClaimRank, a: ClaimOrdered, b: ClaimOrdered) =>
  Number(b.rank === rank) - Number(a.rank === rank)

export const compareClaimOrder = (a: ClaimOrdered, b: ClaimOrdered, turn: ClaimTurn = 'overdue') =>
  compareHaving('shipping', a, b) ||
  (turn === 'in_progress' ? compareHaving('in_progress', a, b) : 0) ||
  compareOverdue(a, b) ||
  ClaimRanks.indexOf(a.rank) - ClaimRanks.indexOf(b.rank) ||
  a.priority - b.priority ||
  a.urgency - b.urgency ||
  a.rootRunCreatedAt.getTime() - b.rootRunCreatedAt.getTime() ||
  a.createdAt.getTime() - b.createdAt.getTime() ||
  a.id.localeCompare(b.id)

/** `claimOrderBy`: the order one kind's claim reads, its stored rank first within `shipping`. */
const compareWithinKind = (turn: ClaimTurn) => (a: ClaimOrdered, b: ClaimOrdered) =>
  (a.rank === 'shipping' && b.rank === 'shipping' ? (a.claimRank ?? 0) - (b.claimRank ?? 0) : 0) ||
  compareClaimOrder(a, b, turn)

/**
 * The order a Runner whose next claim is `turn` claims `queue` in: each kind in its own claim's order, the first of
 * their heads taken each time, and the turn passed on by what was taken.
 */
export const claimSequence = <Work extends ClaimOrdered>(
  queue: readonly Work[],
  turn: ClaimTurn = 'overdue'
): readonly Work[] => {
  const kinds = new Map<string | undefined, Work[]>()

  for (const work of queue) kinds.set(work.kind, [...(kinds.get(work.kind) ?? []), work])

  const lanes = [...kinds.values()].map(lane => ({
    overdue: lane.toSorted(compareWithinKind('overdue')),
    in_progress: lane.toSorted(compareWithinKind('in_progress'))
  }))

  const taken = new Set<Work>()
  let next = turn

  const headOf = (lane: Work[]) => {
    while (lane[0] !== undefined && taken.has(lane[0])) lane.shift()

    return lane[0] === undefined ? [] : [lane[0]]
  }

  for (;;) {
    const [head] = lanes.flatMap(lane => headOf(lane[next])).toSorted((a, b) => compareClaimOrder(a, b, next))

    if (head === undefined) return [...taken]
    taken.add(head)
    next = nextClaimTurn(next, head)
  }
}

export interface QueuePlace {
  /** 1 plus the other Runs with work ahead of it. */
  readonly position: number
  /** Why it waits, as a clause: the other Runs ahead of it, and when waiting moves it up. */
  readonly reason: string
  readonly ahead?: readonly RunsAhead[]
  /** When waiting first takes it ahead of a Run that is ahead of it now. */
  readonly movesUpAt?: Date
  /**
   * When aging gives it a slot, however much more urgent work arrives before then: once it is overdue, and once the
   * Work Units ahead of it then have had a slot at the queue's release rate.
   */
  readonly slotByAgingAt?: Date
  /** Why no online Runner that reaches it can run it, which its place in the queue would hide. */
  readonly unrunnable?: string
  /** When the quota an agent Step waits on resets, which its place in the queue would hide. */
  readonly quotaUntil?: string
  /** Why every Runner that could run it takes no work while it drains for an update, which its place would hide. */
  readonly updating?: string
  /** Why every Runner that could run it paused claiming because its disk is low, which its place would hide. */
  readonly diskLow?: string
  /** Why every Runner that could run it holds it back under host pressure, which its place would hide. */
  readonly hostPressure?: string
  /** That Runners keep claiming the check and giving it back, which its place would hide. */
  readonly givenBack?: string
}

/** A Run a Runner draining for an update waits for, as its Task key and Loop name it. */
export interface DrainWaitRun {
  readonly runId: string
  readonly loopId: string
  readonly taskKey?: string
}

/** A Runner that takes no work while it drains for an update to `version`; its agent Steps hand over at `until`, its Verifications finish. */
export interface DrainingRunner {
  readonly name: string
  readonly version: string
  readonly until: string
  readonly waitingFor: readonly DrainWaitRun[]
  /** Runs it also waits for that the reader may not see, so stay unnamed. */
  readonly othersWaitingFor?: number
}

export const drainWaitRunLabel = (run: DrainWaitRun) =>
  run.taskKey === undefined ? run.loopId : `${run.taskKey} ${run.loopId}`

export const otherRunsWords = (count: number) => `${count} other Run${count === 1 ? '' : 's'}`

/** What a Runner reports it can do that a Work Unit needs, which a Runner from before it was added lacks. */
export type RunnerCapability =
  | 'compare'
  | 'surfaces'
  | 'deploy'
  | 'deployBesideSlots'
  | 'deployFromRelease'
  | 'deploySecrets'
  | 'measure'
  | 'releaseBuild'
  | 'resolve'
  | 'versions'
  | 'command'
  | 'profile'
  | 'profileChange'
  | 'isolate'
  | 'applyChange'
  | 'finishedWork'

/** What keeps work from ever running in `vm`: its Agent's own sandbox, its login or its project. */
export type BarredFromVm = 'docker_agent' | 'subscription_login' | 'macos_project'

/** Why an online Runner that reaches a Work Unit cannot run it. */
export type RunnerLack =
  /** Its kitman is from before the capability. */
  | { readonly kind: 'capability'; readonly capability: RunnerCapability }
  | { readonly kind: 'agent_steps' }
  /** The platform the project needs. */
  | { readonly kind: 'platform'; readonly platform: ProjectPlatform }
  /** It reports no Docker builds on any of the `architectures` that may build the platform a `build` is for. */
  | { readonly kind: 'docker_build'; readonly architectures: readonly BuildArchitecture[] }
  /**
   * None of the choices the Step may launch on, for want of `harnesses`, of the sign-ins `signIns` or of a provider in
   * the name of `models`, or as the Step may not use the only login of `subscriptions`, its Harnesses signed in to with
   * its owner's subscription alone, or for want of a key for `apiKeys` while subscription logins are blocked; with none
   * of them, it launches on the default Harness.
   */
  | {
      readonly kind: 'harness'
      readonly harnesses: readonly string[]
      readonly signIns?: readonly ProviderSignIn[]
      readonly models?: readonly string[]
      readonly subscriptions?: readonly string[]
      /** Harnesses skipped because the Runner lacks tool-less sandboxed mode (empty when the Runner itself lacks it). */
      readonly noToollessMode?: readonly string[]
      readonly apiKeys?: {
        readonly blockedBy: PolicyLevel
        /** `provider` for a key of one provider of a Harness that has others. */
        readonly harnesses: readonly { readonly harness: string; readonly provider?: string }[]
      }
    }
  | { readonly kind: 'sandbox'; readonly sandbox: string }
  /** It does not run `work` where a person had the Run work, or none of `harnesses` there. */
  | {
      readonly kind: 'run_sandbox'
      readonly sandbox: RunSandbox
      readonly work: 'agents' | 'checks'
      readonly harnesses?: readonly string[]
    }
  /** The Run was started in `vm`, where `barredBy` keeps this work from ever running. */
  | { readonly kind: 'never_in_vm'; readonly barredBy: BarredFromVm }
  /** It gives an Environment no more memory than the work ran out of. */
  | { readonly kind: 'memory'; readonly ranOutAtMib: number }
  /** The Loop opens the network, and the Runner runs its programs in `vm`. */
  | { readonly kind: 'open_network_in_vm' }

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
  surfaces: 'Surfaces',
  deploy: 'deploys',
  deployBesideSlots: 'deploys to targets that name their Runners',
  deployFromRelease: 'deploys from a released tag',
  deploySecrets: 'deploys with the Secrets of their target',
  measure: 'measures',
  releaseBuild: 'release build reads',
  resolve: 'revision resolves',
  versions: 'version reads',
  command: 'commands',
  profile: 'work that reads kitman.config.ts',
  profileChange: 'reads of what a change does to kitman.config.ts',
  isolate: 'isolated checks',
  applyChange: 'applyChange Steps',
  finishedWork: 'Steps whose finished work waits to be pushed'
}

const noRunnerWords: Record<NoRunner, string> = {
  requester_runner_offline:
    "only its requester's personal Runner runs its repository's deploy command, and none is online",
  no_requester:
    "only its requester's personal Runner runs its repository's deploy command, and its Run has no requester"
}

/** Why a deploy waits when none of the `runners` its Deploy Target names is online and still `serves` its repository. */
export const namedRunnersOfflineWords = (
  target: string,
  runners: readonly { readonly name: string; readonly serves: boolean }[]
) => {
  const named = runners.map(({ name, serves }) => `"${name}"${serves ? '' : ' (no longer serves the repository)'}`)
  const none = runners.every(runner => runner.serves) ? 'none is online' : 'none that serves its repository is online'

  return `only the Runners Deploy Target "${target}" names deploy to it, and ${none}: ${listed(named)}`
}

const kitmanOf = (runner: Pick<LackingRunner, 'version'>) =>
  runner.version === undefined ? 'kitman of unknown version' : `kitman ${runner.version}`

const listed = (words: readonly string[]) =>
  words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`

/** The sign-ins missing for a choice, each as its provider on its Harness. */
export const signInWords = (signIns: readonly ProviderSignIn[]) =>
  listed(signIns.map(({ harness, provider }) => `${provider} on ${harness}`))

const harnessLackWords = ({
  harnesses,
  signIns = [],
  models = [],
  subscriptions = [],
  noToollessMode,
  apiKeys
}: Extract<RunnerLack, { readonly kind: 'harness' }>) => {
  const words = [
    ...(harnesses.length === 0 ? [] : [`has none of its Harnesses (${listed(harnesses)})`]),
    ...(signIns.length === 0 ? [] : [`is not signed in to ${signInWords(signIns)}`]),
    ...(models.length === 0
      ? []
      : [`cannot launch ${listed(models)}, which ${models.length === 1 ? 'names' : 'name'} no provider`]),
    ...(subscriptions.length === 0
      ? []
      : [
          `signs in to ${listed(subscriptions)} in vm only with a subscription, which serves only Runs its owner requested`
        ]),
    ...(noToollessMode === undefined
      ? []
      : noToollessMode.length === 0
        ? ['does not support tool-less sandboxed mode']
        : [`does not support tool-less sandboxed mode for ${listed(noToollessMode)}`]),
    ...(apiKeys === undefined
      ? []
      : [
          `has no API key for ${listed(apiKeys.harnesses.map(({ harness, provider }) => (provider === undefined ? harness : `${provider} on ${harness}`)))} while ${policyLevelNames[apiKeys.blockedBy]} blocks subscription logins (policy "subscriptions")`
        ])
  ]

  return words.length === 0 ? 'has no default Harness' : listed(words)
}

const barredFromVmWords: Record<BarredFromVm, string> = {
  docker_agent: 'its Agent requires docker',
  subscription_login: 'it signs in with a Claude subscription',
  macos_project: 'its project needs macOS'
}

const runSandboxWords: Record<RunSandbox, string> = { vm: 'in vm', current: 'outside vm' }

const runSandboxLackWords = ({
  sandbox,
  work,
  harnesses = []
}: Extract<RunnerLack, { readonly kind: 'run_sandbox' }>) => {
  const where = `${runSandboxWords[sandbox]}, where the Run was started`

  return harnesses.length === 0
    ? `cannot run one Run's ${work} ${where}`
    : `starts no agent on ${harnesses.join(' or ')} ${where}`
}

/** An amount of memory as people read it. */
export const inGib = (memoryMib: number) => `${Number((memoryMib / 1024).toFixed(1))} GiB`

/** What a Transcript says of a command of the agent that its Environment had no memory for. */
export const commandOutOfMemoryLine = ({
  command,
  memoryMib
}: {
  readonly command: string
  readonly memoryMib: number
}) => `The Environment ran out of its ${inGib(memoryMib)} of memory, which ended a command of the agent: ${command}`

const lackWords = (runner: LackingRunner) => {
  switch (runner.lack.kind) {
    case 'capability':
      return `runs ${kitmanOf(runner)}, which does not run ${capabilityWords[runner.lack.capability]}`
    case 'agent_steps':
      return 'takes no agent Steps'
    case 'platform':
      return `runs no ${projectPlatformNames[runner.lack.platform]} projects`
    case 'docker_build':
      return `does not build Docker images on ${runner.lack.architectures.join(' or ')}`
    case 'harness':
      return harnessLackWords(runner.lack)
    case 'sandbox':
      return runner.lack.sandbox === 'host' ? 'does not run Steps on its host' : `has no ${runner.lack.sandbox} sandbox`
    case 'run_sandbox':
      return runSandboxLackWords(runner.lack)
    case 'never_in_vm':
      return `cannot run it in vm, where the Run was started: ${barredFromVmWords[runner.lack.barredBy]}`
    case 'memory':
      return `gives an Environment no more than the ${inGib(runner.lack.ranOutAtMib)} of memory it ran out of`
    case 'open_network_in_vm':
      return 'runs Loop programs in vm, where none opens the network'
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
  overdue: ['Run that waited past its bound', 'Runs that waited past their bound'],
  urgent: ['Run of a more urgent Task', 'Runs of more urgent Tasks'],
  faster: ['Run whose Team ages queued work faster', 'Runs whose Teams age queued work faster'],
  earlier: ['Run queued earlier', 'Runs queued earlier']
} as const

type AheadKind = keyof typeof aheadLabels

const aheadKinds: readonly AheadKind[] = [
  'shipping',
  'in_progress',
  'finishing',
  'overdue',
  'urgent',
  'faster',
  'earlier'
]

type Aged = QueuedWork & ClaimOrdered

const agedAt = (queue: readonly QueuedWork[], now: Date): readonly Aged[] =>
  queue.map(work => ({
    ...work,
    urgency: agedUrgency(work, now),
    overdueSince: passedBoundAt(work, now),
    overdueRecorded: work.overdueSince != null
  }))

/** Whether both ship merged work of which `ahead` has the lower stored rank, which their claim orders by first. */
const shipsAhead = (ahead: Pick<ClaimOrdered, 'rank' | 'claimRank'>, place: Pick<ClaimOrdered, 'rank' | 'claimRank'>) =>
  ahead.rank === 'shipping' && place.rank === 'shipping' && (ahead.claimRank ?? 0) < (place.claimRank ?? 0)

const aheadKind = (ahead: Aged, place: Aged): AheadKind => {
  if (ahead.rank !== place.rank && ahead.rank !== 'new' && !crosses(ahead)) return ahead.rank
  const storedAhead = StoredClaimRanks[ahead.claimRank ?? 0]

  if (shipsAhead(ahead, place) && storedAhead !== undefined && storedAhead !== 'new') return storedAhead

  if (compareOverdue(ahead, place) < 0) return 'overdue'

  if (ahead.priority < place.priority) return 'urgent'

  return ahead.urgency < place.urgency && ahead.createdAt > place.createdAt ? 'faster' : 'earlier'
}

/** The first time a Work Unit gains a level at which `place` goes ahead of all the work of a Run now ahead of it. */
const movesUpAt = (
  queue: readonly QueuedWork[],
  place: QueuedWork,
  runsAhead: ReadonlySet<string>,
  now: Date,
  turn: ClaimTurn
) => {
  if (runsAhead.size === 0) return undefined

  const times = new Set<number>()

  for (const work of queue.filter(other => other.rank === place.rank)) {
    for (let at = nextLevelAt(work, now); at !== undefined; at = nextLevelAt(work, at)) times.add(at.getTime())

    const overdue = overdueAt(work)

    if (work.overdueSince == null && overdue > now) times.add(overdue.getTime())
  }

  return [...times]
    .toSorted((a, b) => a - b)
    .map(time => new Date(time))
    .find(at => {
      const sequence = claimSequence(agedAt(queue, at), turn)
      const mine = sequence.findIndex(work => work.id === place.id)

      return (
        mine >= 0 && [...runsAhead].some(runId => sequence.every((work, index) => work.runId !== runId || index > mine))
      )
    })
}

/**
 * When aging gives `place` a slot, and how many other Runs overdue before it go first: once it is overdue, from when
 * no more urgent work arriving goes ahead of it, and once every Work Unit then ahead of it has had a slot at the
 * queue's release rate. While work in progress waits, a new or finishing Run among them has its slot no sooner than
 * its own bound, and one of a Run in progress follows, even one queued since. On the turn of work in progress, a Run in
 * progress also has the first slot.
 * Undefined while it is overdue already, or while shipping work would still go first.
 */
const slotByAging = (queue: readonly QueuedWork[], place: QueuedWork, now: Date, turn: ClaimTurn) => {
  const overdue = overdueAt(place)

  if (place.overdueSince != null || overdue <= now) return undefined

  const sequence = claimSequence(agedAt(queue, overdue), turn)
  const mine = sequence.findIndex(work => work.id === place.id)
  const ahead = sequence.slice(0, mine)

  if (ahead.some(work => (work.rank === 'shipping' && place.rank !== 'shipping') || shipsAhead(work, place)))
    return undefined

  const release = slotReleaseMillis(place.throughput) ?? 0
  const heldToBound = queue.some(work => work.rank === 'in_progress')

  const aheadServedAt = ahead.reduce((free, work, index) => {
    if (!heldToBound || !crosses(work)) return free + release
    const passesTurnOn = sequence[index + 1]?.rank !== 'in_progress'

    return Math.max(free, work.overdueSince?.getTime() ?? 0) + (passesTurnOn ? 2 : 1) * release
  }, now.getTime())

  const others = ahead.filter(work => work.runId !== place.runId)
  const servedByBound = aheadServedAt <= overdue.getTime() && others.every(work => work.overdueSince == null)

  return {
    at: new Date(Math.max(overdue.getTime(), aheadServedAt)),
    next: others.length === 0 || servedByBound,
    after: new Set(others.flatMap(work => (work.overdueSince == null ? [] : [work.runId]))).size
  }
}

const slotWordsByAging = (now: Date, slot: { readonly at: Date; readonly next: boolean; readonly after: number }) =>
  `aging gives it ${slot.next ? 'the next free slot' : 'a slot'} in ${durationWords(now, slot.at)}${
    slot.after === 0 ? '' : `, after the ${slot.after === 1 ? 'Run' : `${slot.after} Runs`} overdue before it`
  }`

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

/** When the bound of a new or finishing Run takes it ahead of the Runs in progress it waits behind. */
const crossingWords = (now: Date, crossesAt: Date | undefined) =>
  crossesAt === undefined
    ? 'past its bound, it goes ahead of Runs in progress not past theirs at every other claim'
    : `in ${durationWords(now, crossesAt)} its bound takes it ahead of Runs in progress not past theirs`

/** Why work a Runner claims beside its slots still waits: no slot has to come free, so aging gives it none. */
export const reasonBesideSlots = (position: number) => {
  const ahead = position - 1

  return `${ahead === 0 ? 'next in line' : `behind ${ahead} ${ahead === 1 ? 'Run' : 'Runs'}`}, needing no Runner slot`
}

/**
 * Each queued Work Unit's place in the claim order at `now`, which other Runs have work ahead of it, and when waiting
 * takes it ahead of one of them. `turn` is what the next claim of the Runners it waits for takes first.
 */
export const queuePlaces = (
  now: Date,
  queue: readonly QueuedWork[],
  turn: ClaimTurn = 'overdue'
): ReadonlyMap<string, QueuePlace> => {
  const ordered = claimSequence(agedAt(queue, now), turn)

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
      const loops = byLoop(ordered.slice(0, index).filter(work => work.runId !== place.runId))
      const upAt = movesUpAt(queue, place, new Set(runsAhead.keys()), now, turn)
      const slot = runsAhead.size === 0 ? undefined : slotByAging(queue, place, now, turn)
      const slotAt = slot?.at
      const waitsToCross = waitsBehindInProgress(place) && ahead.has('in_progress')
      const crossesAt = waitsToCross && !crosses(place) ? overdueAt(place) : undefined
      const toldAt = Math.min(slotAt?.getTime() ?? Infinity, crossesAt?.getTime() ?? Infinity)

      const reason = [
        upAt === undefined || upAt.getTime() >= toldAt
          ? reasonFor(ahead)
          : `${reasonFor(ahead)}, moving up in ${durationWords(now, upAt)} as it waits`,
        ...(waitsToCross ? [crossingWords(now, crossesAt)] : []),
        ...(slot === undefined ? [] : [slotWordsByAging(now, slot)])
      ].join('; ')

      return [
        place.id,
        {
          position,
          reason,
          ...(loops.length === 0 ? undefined : { ahead: loops }),
          ...(upAt === undefined ? undefined : { movesUpAt: upAt }),
          ...(slotAt === undefined ? undefined : { slotByAgingAt: slotAt })
        }
      ] as const
    })
  )
}

/** How many Runs of each Loop `work` holds, in the order each Loop is first in it. */
const byLoop = (work: readonly QueuedWork[]): readonly RunsAhead[] => {
  const runsOf = new Map<string, { readonly loop: RunsAhead['loop']; readonly runs: Set<string> }>()

  for (const { runId, loop } of work) {
    if (loop === undefined) continue
    const known = runsOf.get(loop.id)

    if (known === undefined) runsOf.set(loop.id, { loop, runs: new Set([runId]) })
    else known.runs.add(runId)
  }

  return [...runsOf.values()].map(({ loop, runs }) => ({ loop, runs: runs.size }))
}

const utcTime = (timestamp: string) => {
  const iso = toIso(Math.ceil(toDate(timestamp).getTime() / 1000) * 1000)

  return `${iso.slice(0, iso.endsWith(':00.000Z') ? 16 : 19).replace('T', ' ')} UTC`
}

/** Why work waits on Runners that drain for an update: each one's version, the Runs it waits for, and its deadline. */
export const updateDrainWords = (draining: readonly DrainingRunner[]) =>
  draining
    .map(runner => {
      const draining = `Runner "${runner.name}" is draining to update to kitman ${runner.version}: it takes no work until`

      const others = runner.othersWaitingFor ?? 0

      const waits = [...runner.waitingFor.map(drainWaitRunLabel), ...(others === 0 ? [] : [otherRunsWords(others)])]

      return waits.length === 0
        ? `${draining} it switches, by ${utcTime(runner.until)}`
        : `${draining} ${listed(waits)} ${runner.waitingFor.length + others === 1 ? 'finishes' : 'finish'}, or, for agent Steps, until ${utcTime(runner.until)}`
    })
    .join('; ')

/** Why work waits on Runners that paused claiming because their disk is low. */
export const diskLowWords = (paused: readonly { readonly name: string }[]) =>
  paused.length === 1
    ? `Runner "${paused[0]?.name}" paused claiming work because its disk is low`
    : `Runners ${listed(paused.map(runner => `"${runner.name}"`))} paused claiming work because their disks are low`

/** The host pressure a Runner reports as a Runner Problem. */
export type HostPressure = 'host_overloaded' | 'memory_pressure' | 'memory_short'

/** A host pressure a Runner reports, with what it measured, such as `9% RAM free`. */
export type HostPressureReport = { readonly code: HostPressure; readonly reading?: string | undefined }

const pressureWords: Record<HostPressure, string> = {
  host_overloaded: 'other processes contend for its host CPU',
  memory_pressure: 'its host is under memory pressure',
  memory_short: 'the first in line needs more memory than it has free'
}

/** What a Runner under host pressure holds back: one kind of work while it takes the rest, or all new work. */
export type HeldUnderPressure = 'compute work' | 'work that needs an Environment' | 'new work'

/** Why work waits on Runners that hold it back under host pressure, naming each pressure and its reading. */
export const hostPressureWords = (
  held: readonly {
    readonly name: string
    readonly holds: HeldUnderPressure
    readonly pressure: readonly HostPressureReport[]
  }[]
) =>
  held
    .map(
      runner =>
        `Runner "${runner.name}" is online but holds back ${runner.holds} because ${listed(
          runner.pressure.map(({ code, reading }) =>
            reading === undefined ? pressureWords[code] : `${pressureWords[code]} (${reading})`
          )
        )}`
    )
    .join('; ')

/** How many times in a row Runners give a check back before its Run says so: a restarted Runner gives it back once. */
const givenBackOften = 3

/** Whether a check still queued after `claims` claims, each of which ended without it finishing, keeps being given back. */
export const keepsBeingGivenBack = (claims: number) => claims >= givenBackOften

/** Why a check waits though Runners claim it. */
export const givenBackWords = (claims: number) =>
  `Runners claimed it ${claims} times in a row and gave it back unfinished each time`

/** How many `compute` Work Units a Runner runs at once while other processes contend for its host CPU. */
export const computeSlotsUnderCpuContention = (configured: number) => Math.min(1, configured)

/** One pool of a replica's slots, and the work that holds them. */
export interface PoolHolding {
  /** Undefined when it sets no limit. */
  readonly slots: number | undefined
  /** The Run of each Work Unit that holds one. */
  readonly runs: readonly string[]
  /** What its next claim takes first. */
  readonly turn?: ClaimTurn
}

/** A replica of a Runner that takes work, and the Runs whose Work Units hold a live lease on it. */
export interface ReplicaHolding {
  readonly pools: Readonly<Record<ResourcePool, PoolHolding>>
  /** It holds `exclusive` work, which keeps its other compute slots empty. */
  readonly exclusive?: true
  /** Its compute slots are lowered because other processes contend for its host CPU. */
  readonly cpuThrottled?: true
}

/** An online Runner able to run queued work, with every slot that work could take held by a live lease. */
export interface FullRunner {
  readonly name: string
  /** The pool whose slots are held. */
  readonly pool: ResourcePool
  readonly slots: number
  /** The Runs whose Work Units hold its slots. */
  readonly runs: number
  /** Those of the `runs` the reader may see, named; the rest stay unnamed. */
  readonly heldBy?: readonly DrainWaitRun[]
}

/** A full Runner's held slots, with the ids of the Runs that hold them. */
export type HeldSlots = Omit<FullRunner, 'name' | 'heldBy'> & {
  readonly runIds: readonly string[]
  /** The compute slots held are lowered under CPU contention. */
  readonly cpuThrottled?: true
}

/**
 * The slots of `pool` on a Runner's accepting `replicas` and how many Runs hold them, while every replica's are full as
 * its claim counts them, or undefined while one has room.
 */
export const slotsHeld = (replicas: readonly ReplicaHolding[], pool: ResourcePool): HeldSlots | undefined => {
  const full = (replica: ReplicaHolding) => {
    const { slots, runs } = replica.pools[pool]

    return (pool === 'compute' && replica.exclusive === true) || (slots !== undefined && runs.length >= slots)
  }

  if (replicas.length === 0 || !replicas.every(full)) return undefined

  const held = replicas.map(replica => replica.pools[pool])
  const runIds = [...new Set(held.flatMap(({ runs }) => runs))]

  return {
    pool,
    slots: held.reduce((sum, { slots }) => sum + (slots ?? 1), 0),
    runs: runIds.length,
    runIds,
    ...(pool === 'compute' && replicas.some(replica => replica.cpuThrottled === true)
      ? { cpuThrottled: true as const }
      : undefined)
  }
}

const runsWords = (count: number) => `${count} Run${count === 1 ? '' : 's'}`

const holdersWords = (runner: FullRunner) => {
  const named = runner.heldBy ?? []

  if (named.length === 0) return runsWords(runner.runs)

  const others = runner.runs - named.length

  return `${runsWords(runner.runs)}: ${listed([...named.map(drainWaitRunLabel), ...(others > 0 ? [otherRunsWords(others)] : [])])}`
}

const slotWords = (runner: FullRunner) => `${runner.slots} ${runner.pool} slot${runner.slots === 1 ? '' : 's'}`

/** The Runs that hold every slot of the Runners queued work waits for. */
export const slotsHeldWords = (full: readonly FullRunner[]) =>
  listed(
    full.map(
      runner =>
        `the ${slotWords(runner)} of Runner "${runner.name}" ${runner.slots === 1 ? 'is' : 'are'} held by ${holdersWords(runner)}`
    )
  )

/** Why a place may not be next: `runners` also claim work the reader cannot see, which stays uncounted. */
export const unseenWorkWords = (runners: readonly string[]) =>
  `${runners.length === 1 ? 'Runner' : 'Runners'} ${listed(runners.map(name => `"${name}"`))} may first claim work you cannot see`

/** A place's reason, with the Runs that hold the slots it waits for when every Runner able to run it is full. */
export const reasonWithSlotsHeld = (reason: string, full: readonly FullRunner[]) =>
  full.length === 0 ? reason : `${reason}; ${slotsHeldWords(full)}`

export const queueWords = (
  place: Pick<
    QueuePlace,
    'position' | 'reason' | 'unrunnable' | 'quotaUntil' | 'updating' | 'diskLow' | 'hostPressure' | 'givenBack'
  >
) => {
  const held = [
    ...(place.quotaUntil === undefined ? [] : [`waiting on quota until ${utcTime(place.quotaUntil)}`]),
    ...(place.unrunnable === undefined ? [] : [`no online Runner can run it: ${place.unrunnable}`]),
    ...(place.updating === undefined ? [] : [place.updating]),
    ...(place.diskLow === undefined ? [] : [place.diskLow]),
    ...(place.hostPressure === undefined ? [] : [place.hostPressure]),
    ...(place.givenBack === undefined ? [] : [place.givenBack])
  ]

  return held.length === 0 ? `#${place.position} in the queue, ${place.reason}` : held.join('; ')
}
