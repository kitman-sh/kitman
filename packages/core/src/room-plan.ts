import type { AgentChoice } from './loop-layers'
import { claimSequence, type ClaimOrdered, type ClaimTurn } from './run-queue'
import { defaultSizeOf, type SizedKinds, type VerificationToSize, type WorkSize } from './runner-size'

/** Why work waits for a Runner that starts work by its size. */
export type RoomReason = 'memory' | 'processor' | 'model_usage'

/** Where work runs. Sizes are learned only in `vm`; elsewhere work is expected to need the default of its kind. */
export type RoomBackend = 'vm' | 'srt' | 'docker' | 'host'

type RoomShare = Pick<WorkSize, 'memoryMib' | 'cores'>

interface Sized<Work> {
  readonly id: string
  readonly backend: RoomBackend
  readonly work: Work
  /** Its `expectedSize`, which counts only in `vm`. */
  readonly expected: WorkSize
}

interface AgentWork {
  readonly kind: 'agent'
  /**
   * The `expectedSize` of a Verification of its repository that names no checks, so with its setup and the largest of
   * them; absent where it can wait for none.
   */
  readonly largestVerification?: { readonly backend: RoomBackend; readonly expected: RoomShare }
}

/** One of an agent Step's choices, by the way in the Step would use it. */
export interface RoomChoice extends Pick<AgentChoice, 'harness' | 'model'> {
  /** True too where nobody reports the usage. */
  readonly usageLeft: boolean
}

/** `choices` holds the default Harness where the Step names none. */
type QueuedAgentWork = AgentWork & { readonly choices: readonly RoomChoice[] }

interface PlainWork<Kind = Exclude<(typeof SizedKinds)[number], 'agent' | 'setup'>> {
  readonly kind: Kind
}

type RoomWork = AgentWork | VerificationToSize | PlainWork

/** Work that waits to start. A Runner starts `after_merge` and `preparation` without a claim. */
export type RoomQueued =
  | (Sized<QueuedAgentWork | VerificationToSize | PlainWork<'program' | 'measure' | 'command'>> & ClaimOrdered)
  | (Sized<PlainWork<'after_merge'>> & Omit<ClaimOrdered, 'rank'>)
  | (Sized<PlainWork<'preparation'>> & Pick<ClaimOrdered, 'createdAt'>)

/** What is on the Runner: work, or an Environment that counts as none, as an unused spare or a paused one. */
export type RoomOccupant =
  | (Sized<RoomWork> & {
      readonly state: 'running'
      /** Without the time it was paused. */
      readonly runningForMillis: number
    })
  | { readonly id: string; readonly state: 'paused' | 'spare' }

export interface RoomPlanInput {
  readonly queue: readonly RoomQueued[]
  readonly occupants: readonly RoomOccupant[]
  /** What the Runner may use, and how many times over its cores may be promised. */
  readonly mayUse: RoomShare & { readonly processorFactor: number }
  /** Whose turn the Runner's next claim is, as `claimSequence` takes it. */
  readonly turn?: ClaimTurn
}

export interface RoomStart {
  readonly id: string
  /** The hard limit of its Environment; absent in another backend, which keeps its own budget. */
  readonly memoryLimitMib?: number
}

export interface RoomWait {
  readonly id: string
  readonly reason: RoomReason
}

export interface RoomPlan {
  /** In the order they start. */
  readonly starts: readonly RoomStart[]
  /** In the order of the queue. */
  readonly waits: readonly RoomWait[]
}

/** What work takes of the Runner while it runs. */
interface Taking extends RoomShare {
  readonly remainingMillis: number
  /** The `checkRoom` of an agent Step. */
  readonly keepsFree?: RoomShare
}

const nothing: RoomShare = { memoryMib: 0, cores: 0 }

const largest = (shares: readonly RoomShare[]): RoomShare => ({
  memoryMib: Math.max(0, ...shares.map(share => share.memoryMib)),
  cores: Math.max(0, ...shares.map(share => share.cores))
})

const total = (shares: readonly RoomShare[]): RoomShare => ({
  memoryMib: shares.reduce((sum, share) => sum + share.memoryMib, 0),
  cores: shares.reduce((sum, share) => sum + share.cores, 0)
})

/** Work that has run as long as expected, or longer, is taken to need as long again as it has run. */
const remainingAfter = (runningFor: number, expected: number) =>
  runningFor < expected ? expected - runningFor : runningFor

/** What an agent Step keeps free for the Verification it may wait for. */
const checkRoom = ({ largestVerification }: AgentWork): RoomShare => {
  if (largestVerification === undefined) return nothing

  return largestVerification.backend === 'vm' ? largestVerification.expected : defaultSizeOf({ kind: 'verification' })
}

const takingOf = ({ backend, work, expected }: Sized<RoomWork>, runningForMillis = 0): Taking => {
  const { memoryMib, cores, durationMillis } = backend === 'vm' ? expected : defaultSizeOf(work)

  return {
    memoryMib,
    cores,
    remainingMillis: remainingAfter(runningForMillis, durationMillis),
    ...(work.kind === 'agent' ? { keepsFree: checkRoom(work) } : undefined)
  }
}

/** What the Runner has too little of for `shares` together. */
const shortage = (
  mayUse: RoomPlanInput['mayUse'],
  shares: readonly RoomShare[]
): 'memory' | 'processor' | undefined => {
  const { memoryMib, cores } = total(shares)

  if (memoryMib > mayUse.memoryMib) return 'memory'

  return cores > mayUse.cores * mayUse.processorFactor ? 'processor' : undefined
}

/** What `next` lacks to start beside `running`; nothing when nothing runs, whatever its size. */
const lack = (mayUse: RoomPlanInput['mayUse'], running: readonly Taking[], next: Taking) => {
  if (running.length === 0) return undefined

  const together = [...running, next]
  const kept = next.keepsFree === undefined ? nothing : largest(together.map(({ keepsFree }) => keepsFree ?? nothing))

  return shortage(mayUse, [...together, kept])
}

/** When `next` is expected to have the room it lacks, and what still runs then. */
const roomFor = (mayUse: RoomPlanInput['mayUse'], running: readonly Taking[], next: Taking) => {
  let inMillis = 0
  let left = running

  while (lack(mayUse, left, next) !== undefined) {
    const nextEnd = Math.min(...left.map(({ remainingMillis }) => remainingMillis))

    inMillis = nextEnd
    left = left.filter(({ remainingMillis }) => remainingMillis > nextEnd)
  }

  return { inMillis, left }
}

/** The one queue: `after_merge` as work of a Run in progress, and preparations behind all else, the oldest first. */
const roomSequence = (queue: readonly RoomQueued[], turn: ClaimTurn | undefined): readonly RoomQueued[] => {
  const claimed: (RoomQueued & ClaimOrdered)[] = []
  const preparations: RoomQueued[] = []

  for (const entry of queue) {
    if ('rank' in entry) claimed.push(entry)
    else if ('urgency' in entry) claimed.push({ ...entry, rank: 'in_progress' })
    else preparations.push(entry)
  }

  return [
    ...claimSequence(claimed, turn),
    ...preparations.toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
  ]
}

const hasUsageLeft = ({ work }: RoomQueued) => work.kind !== 'agent' || work.choices.some(({ usageLeft }) => usageLeft)

interface Waiting {
  readonly entry: RoomQueued
  readonly taking: Taking
}

const isVerification = ({ entry }: Waiting) => entry.work.kind === 'verification'

/** Whether a running agent Step may be waiting for `passing`. */
const mayBeAwaited = (running: readonly Taking[], passing: Waiting) =>
  isVerification(passing) &&
  running.some(
    ({ keepsFree = nothing }) =>
      passing.taking.memoryMib <= keepsFree.memoryMib && passing.taking.cores <= keepsFree.cores
  )

/** What `first` would lack, when it has room at last, for `passing` to have started before it. */
const lackAfterPassing = (
  mayUse: RoomPlanInput['mayUse'],
  running: readonly Taking[],
  first: Taking,
  passing: Waiting
) => {
  const lacksOnlyCheckRoom = shortage(mayUse, [...running, first]) === undefined

  // The agent that waits for this check cannot be expected to end before it.
  if (lacksOnlyCheckRoom && mayBeAwaited(running, passing)) return undefined

  const { inMillis, left } = roomFor(mayUse, running, first)

  return passing.taking.remainingMillis <= inMillis ? undefined : lack(mayUse, [...left, passing.taking], first)
}

/** What starts next beside `running`, or why each of `queue` waits. */
const nextStart = (mayUse: RoomPlanInput['mayUse'], queue: readonly Waiting[], running: readonly Taking[]) => {
  const reasons = new Map<string, RoomReason>()
  let first: Taking | undefined
  let agent: Waiting | undefined

  for (const waiting of queue) {
    const { entry, taking } = waiting
    const lacking = lack(mayUse, running, taking)

    const reason = lacking ?? (first === undefined ? undefined : lackAfterPassing(mayUse, running, first, waiting))

    if (lacking !== undefined) first ??= taking

    if (reason !== undefined) {
      reasons.set(entry.id, reason)
      continue
    }

    if (entry.work.kind === 'agent') {
      agent ??= waiting
      continue
    }

    const passesAgent = isVerification(waiting) && shortage(mayUse, [taking]) === undefined

    if (agent === undefined || passesAgent) return { start: waiting, reasons }
  }

  return { start: agent, reasons }
}

const gibMib = 1024

const leastLimitMib = 4 * gibMib

const programLimitMib = gibMib

const memoryLimitMib = ({ work }: RoomQueued, { memoryMib }: Taking, mayUse: RoomPlanInput['mayUse']) =>
  work.kind === 'program'
    ? programLimitMib
    : Math.min(Math.max(leastLimitMib, Math.ceil((2 * memoryMib) / gibMib) * gibMib), mayUse.memoryMib)

/**
 * What a Runner that starts work by its size starts now, and what all other work waits for.
 *
 * Leave out what takes no room here: a `deploy`, a personal Runner's Loop program, and work that runs nothing of a
 * project, such as `resolveRevisions`.
 */
export const roomPlan = ({ queue, occupants, mayUse, turn }: RoomPlanInput): RoomPlan => {
  const sequence = roomSequence(queue, turn)
  const starts: RoomStart[] = []

  const running = occupants.flatMap(occupant =>
    occupant.state === 'running' ? [takingOf(occupant, occupant.runningForMillis)] : []
  )

  let waiting: readonly Waiting[] = sequence.filter(hasUsageLeft).map(entry => ({ entry, taking: takingOf(entry) }))

  for (;;) {
    const { start, reasons } = nextStart(mayUse, waiting, running)

    if (start === undefined) {
      const started = new Set(starts.map(({ id }) => id))

      return {
        starts,
        waits: sequence.flatMap(({ id }) =>
          started.has(id) ? [] : [{ id, reason: reasons.get(id) ?? ('model_usage' as const) }]
        )
      }
    }

    const { entry, taking } = start

    starts.push({
      id: entry.id,
      ...(entry.backend === 'vm' ? { memoryLimitMib: memoryLimitMib(entry, taking, mayUse) } : undefined)
    })
    running.push(taking)
    waiting = waiting.filter(other => other !== start)
  }
}
