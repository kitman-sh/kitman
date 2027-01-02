import * as Schema from 'effect/Schema'
import { projectedStatusRoles, type RunnerProjectedStatus } from './projected-status'
import {
  DefaultRunnerHeartbeatStaleAfterSeconds,
  isHeartbeatStale,
  LowAvailableMemoryPercent,
  RunnerProblemCodes,
  type RunnerProblem,
  type RunnerProblemReport
} from './runner'

const hostPressureCodes: readonly RunnerProblemReport['code'][] = ['host_overloaded', 'memory_pressure']

/** Host pressure slows a Runner and passes on its own; every other Runner Problem needs a person. */
export const isHostPressureProblem = (problem: Pick<RunnerProblemReport, 'code'>) =>
  hostPressureCodes.includes(problem.code)

/** Whether a Problem in `before` is no longer open in `after`, and whether one a person had to fix is. */
export const resolvedRunnerProblems = (
  before: readonly Pick<RunnerProblem, 'code'>[],
  after: readonly Pick<RunnerProblem, 'code'>[]
) => {
  const open = new Set(after.map(problem => problem.code))
  const resolved = before.filter(problem => !open.has(problem.code))

  return {
    any: resolved.length > 0,
    personFixable: resolved.some(problem => !isHostPressureProblem(problem))
  }
}

export type RunnerStatusInput = {
  readonly problems: readonly RunnerProblem[]
  readonly lastHeartbeatAt?: string | undefined
  /** The heartbeat that last brought it online; absent when Kitman recorded none. */
  readonly onlineSince?: string | undefined
  readonly problemResolvedAt?: string | undefined
  /** When one of its Problems other than host pressure was last resolved. */
  readonly personFixableProblemResolvedAt?: string | undefined
}

type Entered = Pick<RunnerProjectedStatus, 'kind' | 'word' | 'since' | 'reason' | 'action'> & {
  readonly load?: Omit<RunnerProjectedStatus['facts'], 'openProblems'>
}

const minuteMillis = 60_000

const agoWords = (millis: number) => {
  const minutes = Math.max(1, Math.floor(millis / minuteMillis))

  if (minutes < 60) return `${minutes}m ago`

  const hours = Math.floor(minutes / 60)

  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`
}

const oldest = (problems: readonly RunnerProblem[]) =>
  problems.reduce<RunnerProblem | undefined>(
    (first, problem) =>
      first === undefined || Date.parse(problem.startedAt) < Date.parse(first.startedAt) ? problem : first,
    undefined
  )

/** The latest of when it came online and `changes`; null while Kitman cannot tell whether it was offline in between. */
const enteredAt = (onlineSince: string | undefined, ...changes: readonly (string | undefined)[]) =>
  onlineSince === undefined
    ? null
    : new Date(
        Math.max(...[onlineSince, ...changes].flatMap(at => (at === undefined ? [] : [Date.parse(at)])))
      ).toISOString()

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

const runnerIdArgument = new RegExp(` --runner[ =]${uuid}\\b|(?<=\\S)(?<! --[\\w-]+) ${uuid}\\b`, 'giu')

const unreadable = new RegExp(`${uuid}|${RunnerProblemCodes.join('|')}|\\bPSI\\b|\\b(?:some|full|avg\\d+)\\s*=`, 'iu')

/** A fix as a person reads it: a command without the Runner's id, which it finds itself, and no raw reading or code. */
const readableFix = (fix: string) => {
  const words = fix.replace(runnerIdArgument, '').trim()

  return words === '' || unreadable.test(words) ? 'Open the Runner to see how to fix it.' : words
}

/** The load that slows the Runner: what its reason says, and the values it names. */
const loadOf = (pressure: readonly RunnerProblem[]) => {
  const cpu = pressure.find(problem => problem.code === 'host_overloaded')?.measurement?.cpu?.otherProcessesPercent
  const memory = pressure.find(problem => problem.code === 'memory_pressure')?.measurement?.memory?.availablePercent
  // Work can also stall on memory while much of it is free, and then the free share explains nothing.
  const lowMemory = memory !== undefined && memory <= LowAvailableMemoryPercent ? Math.round(memory) : undefined

  const words = [
    ...(cpu === undefined ? [] : [`other processes use ${Math.round(cpu)}% of the CPU`]),
    ...(memory === undefined
      ? []
      : [lowMemory === undefined ? 'the host is short of memory' : `${lowMemory}% of the memory is free`])
  ].join(', and ')

  return {
    reason: words === '' ? 'The host is busy' : `${words.charAt(0).toUpperCase()}${words.slice(1)}`,
    load: {
      ...(cpu === undefined ? undefined : { otherProcessesCpuPercent: Math.round(cpu) }),
      ...(lowMemory === undefined ? undefined : { availableMemoryPercent: lowMemory })
    }
  }
}

const enteredKind = (runner: RunnerStatusInput, now: Date, staleAfterSeconds: number): Entered => {
  const { lastHeartbeatAt, onlineSince, problems } = runner

  if (isHeartbeatStale(lastHeartbeatAt, now, staleAfterSeconds)) {
    const seenAt = lastHeartbeatAt === undefined ? undefined : Date.parse(lastHeartbeatAt)

    return {
      kind: 'offline',
      word: 'Offline',
      reason: seenAt === undefined ? 'Never seen online' : `Last seen ${agoWords(now.getTime() - seenAt)}`,
      since: seenAt === undefined ? null : new Date(seenAt + staleAfterSeconds * 1000).toISOString(),
      action: { kind: 'open-runner' }
    }
  }

  const toFix = oldest(problems.filter(problem => !isHostPressureProblem(problem)))

  if (toFix !== undefined)
    return {
      kind: 'needs-attention',
      word: 'Needs attention',
      reason: readableFix(toFix.fix),
      since: enteredAt(onlineSince, toFix.startedAt),
      action: { kind: 'open-runner' }
    }

  const pressure = oldest(problems)

  if (pressure !== undefined)
    return {
      kind: 'slowed',
      word: 'Slowed',
      ...loadOf(problems),
      since: enteredAt(onlineSince, pressure.startedAt, runner.personFixableProblemResolvedAt),
      action: { kind: 'see-load' }
    }

  return { kind: 'online', word: 'Online', since: enteredAt(onlineSince, runner.problemResolvedAt) }
}

/** A Runner's projected status: offline over needing attention, over slowed by host pressure alone, over online. */
export const projectRunnerStatus = (
  runner: RunnerStatusInput,
  now: Date,
  staleAfterSeconds = DefaultRunnerHeartbeatStaleAfterSeconds
): RunnerProjectedStatus => {
  const { load, ...entered } = enteredKind(runner, now, staleAfterSeconds)

  return {
    entity: 'runner',
    ...entered,
    role: projectedStatusRoles.runner[entered.kind],
    facts: { openProblems: runner.problems.length, ...load }
  }
}

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** How many Runners are in each projected kind, and the one line that says so. */
export const RunnerSummary = Schema.Struct({
  total: Count,
  counts: Schema.Struct({ online: Count, slowed: Count, needsAttention: Count, offline: Count }),
  word: Schema.String.check(Schema.isMinLength(1))
})

export type RunnerSummary = (typeof RunnerSummary)['Type']

const runnersWord = (count: number) => (count === 1 ? '1 Runner' : `${count} Runners`)

/** The line names what most needs a person: a Problem to fix, then a Runner that is gone, then a slowed one. */
const summaryWord = (total: number, { needsAttention, offline, slowed }: RunnerSummary['counts']) => {
  if (total === 0) return 'No Runners'

  if (needsAttention > 0) return `${runnersWord(needsAttention)} ${needsAttention === 1 ? 'needs' : 'need'} attention`

  if (offline > 0) return `${runnersWord(offline)} offline`

  return slowed > 0 ? `${runnersWord(slowed)} slowed` : 'All Runners online'
}

export const summarizeRunners = (statuses: readonly Pick<RunnerProjectedStatus, 'kind'>[]): RunnerSummary => {
  const count = (kind: RunnerProjectedStatus['kind']) => statuses.filter(status => status.kind === kind).length

  const counts = {
    online: count('online'),
    slowed: count('slowed'),
    needsAttention: count('needs-attention'),
    offline: count('offline')
  }

  return { total: statuses.length, counts, word: summaryWord(statuses.length, counts) }
}
