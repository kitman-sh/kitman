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

/** Ties a Verification to the running agent Step that may wait for it: that of the same Run. */
interface OfRun {
  readonly runId: string
}

/** Work that waits to start. A Runner starts `after_merge` and `preparation` without a claim. */
export type RoomQueued =
  | (Sized<QueuedAgentWork | (VerificationToSize & OfRun) | PlainWork<'program' | 'measure' | 'command'>> &
      ClaimOrdered)
  | (Sized<PlainWork<'after_merge'>> & Omit<ClaimOrdered, 'rank'>)
  | (Sized<PlainWork<'preparation'>> & Pick<ClaimOrdered, 'createdAt'>)

/** What is on the Runner: work, or an Environment that counts as none, as an unused spare or a paused one. */
export type RoomOccupant =
  | (Sized<(AgentWork & OfRun) | VerificationToSize | PlainWork> & {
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
  /** The Run of an agent Step that ran before this plan; one it starts cannot wait for a queued Verification yet. */
  readonly awaitsChecksOf?: string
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

/** What `first` would lack, when it has room at last, for `passing` to have started before it. */
const lackAfterPassing = (
  mayUse: RoomPlanInput['mayUse'],
  running: readonly Taking[],
  first: Taking,
  { entry: { work }, taking }: Waiting
) => {
  const awaits = ({ awaitsChecksOf }: Taking) => work.kind === 'verification' && awaitsChecksOf === work.runId
  const lacksOnlyCheckRoom = shortage(mayUse, [...running, first]) === undefined

  if (lacksOnlyCheckRoom && running.some(awaits)) return undefined

  // An agent that waits for this check cannot end before it.
  const withoutPassing = running.map(other => (awaits(other) ? { ...other, remainingMillis: Infinity } : other))
  const { inMillis, left } = roomFor(mayUse, withoutPassing, first)

  return taking.remainingMillis <= inMillis ? undefined : lack(mayUse, [...left, taking], first)
}

/** Why `next` cannot start beside `running` now, behind `first`, the first work that lacks room. */
const reasonToWait = (
  mayUse: RoomPlanInput['mayUse'],
  running: readonly Taking[],
  first: Taking | undefined,
  next: Waiting
) =>
  lack(mayUse, running, next.taking) ??
  (first === undefined ? undefined : lackAfterPassing(mayUse, running, first, next))

/** Whether all of `ahead` but its agent Steps still starts now, in its order, once `passing` has. */
const passesOnlyAgents = (
  mayUse: RoomPlanInput['mayUse'],
  running: readonly Taking[],
  firstLacking: Taking | undefined,
  ahead: readonly Waiting[],
  passing: Waiting
) => {
  const beside = [...running, passing.taking]
  let first = firstLacking

  for (const waiting of ahead) {
    const { entry, taking } = waiting

    if (reasonToWait(mayUse, beside, first, waiting) === undefined) beside.push(taking)
    else if (entry.work.kind !== 'agent') return false
    else if (lack(mayUse, beside, taking) !== undefined) first ??= taking
  }

  return true
}

/** What starts next beside `running`, or why each of `queue` waits. */
const nextStart = (mayUse: RoomPlanInput['mayUse'], queue: readonly Waiting[], running: readonly Taking[]) => {
  const reasons = new Map<string, RoomReason>()
  const fitsAlone = ({ taking }: Waiting) => shortage(mayUse, [taking]) === undefined
  let first: Taking | undefined
  let agent: Waiting | undefined
  /** The agent Step and what could start behind it. */
  const ahead: Waiting[] = []

  for (const waiting of queue) {
    const { entry, taking } = waiting
    const reason = reasonToWait(mayUse, running, first, waiting)

    if (reason !== undefined) {
      if (lack(mayUse, running, taking) !== undefined) first ??= taking

      reasons.set(entry.id, reason)
      continue
    }

    if (entry.work.kind === 'agent') agent ??= waiting
    else if (agent === undefined) return { start: waiting, reasons }
    else if (entry.work.kind === 'verification') {
      const passes = [agent, waiting].every(fitsAlone) && passesOnlyAgents(mayUse, running, first, ahead, waiting)

      return { start: passes ? waiting : agent, reasons }
    }

    ahead.push(waiting)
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

  const running = occupants.flatMap((occupant): Taking[] => {
    if (occupant.state !== 'running') return []
    const { work, runningForMillis } = occupant

    return [
      {
        ...takingOf(occupant, runningForMillis),
        ...(work.kind === 'agent' ? { awaitsChecksOf: work.runId } : undefined)
      }
    ]
  })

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
