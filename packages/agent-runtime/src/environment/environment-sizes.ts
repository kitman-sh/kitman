import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import type * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { type Environment, EnvironmentKind, type EnvironmentUsage, type EnvironmentWork } from './engine'

/** The longest time between two samples that leaves a size whole. */
const maxGapMillis = 10_000

/** A VM that does not answer for less than this may only have been too busy to. */
const lostAfterMillis = 1000

/** An `EnvironmentWork` as it is kept in a file. */
export const Work = Schema.Struct({
  kind: EnvironmentKind,
  runId: Schema.optionalKey(Schema.String),
  workUnitId: Schema.optionalKey(Schema.String),
  repoBindingId: Schema.optionalKey(Schema.String)
})

type Work = typeof Work.Type

const measured = {
  /** Given when it begins, and kept through every restart of the Runner. */
  id: Schema.String,
  environment: Schema.String,
  work: Work,
  /** The setup's or check's name; absent for a whole Environment. */
  name: Schema.optionalKey(Schema.String),
  startedAtMillis: Schema.Finite,
  /** The highest memory in use, in MiB. */
  peakMemoryMib: Schema.Finite,
  /** Processor time used. */
  cpuMillis: Schema.Finite,
  /** From start to end, without the time paused. */
  durationMillis: Schema.Finite,
  /** Some of what it used may be missing: its Environment was lost, or went unsampled for over 10 seconds. */
  partial: Schema.Boolean,
  /** The memory its Environment had, when it ran out of that. */
  outOfMemoryMib: Schema.optionalKey(Schema.Finite)
}

/** What one Work Unit used in one Environment, or one setup or check while it ran. */
export const EnvironmentSize = Schema.Struct({
  ...measured,
  /** Absent from a size an earlier version of the Runner finished. */
  endedAtMillis: Schema.optionalKey(Schema.Finite)
})

export type EnvironmentSize = typeof EnvironmentSize.Type

export class SizeReportFailed extends Data.TaggedError('SizeReportFailed')<{ readonly reason: string }> {
  override get message() {
    return `The size of an Environment was not taken: ${this.reason}`
  }
}

/** Takes each finished size. One may come again after a restart or a failure, with the same id. */
export class SizeReports extends Context.Service<
  SizeReports,
  { readonly report: (size: EnvironmentSize) => Effect.Effect<void, SizeReportFailed> }
>()('SizeReports') {}

const OpenSize = Schema.Struct({
  ...measured,
  /** The command it measures, once that runs. */
  command: Schema.optionalKey(Schema.String),
  sampled: Schema.Boolean
})

type OpenSize = typeof OpenSize.Type

const SeenEnvironment = Schema.Struct({
  id: Schema.String,
  work: Work,
  state: Schema.Literals(['created', 'running', 'paused', 'stopped']),
  seenAtMillis: Schema.Finite,
  /** Since when it has been seen stopped, while it is. */
  stoppedAtMillis: Schema.optionalKey(Schema.Finite),
  sampledAtMillis: Schema.Finite,
  /** The Engine's count up to which processor time is in the sizes. */
  countedCpuMillis: Schema.Finite,
  /** The part of the Engine's count from before the last pause, as last sampled. */
  pausedCpuMillis: Schema.Finite,
  /** In use at the last sample. */
  memoryMib: Schema.Finite,
  /** What its VM is given, once the Engine has said so. */
  givenMemoryMib: Schema.optionalKey(Schema.Finite),
  open: Schema.Array(OpenSize)
})

type SeenEnvironment = typeof SeenEnvironment.Type

/** Everything measured and not yet handed on, as it is kept in a file. */
export const SizeRecord = Schema.Struct({
  environments: Schema.Array(SeenEnvironment),
  finished: Schema.Array(EnvironmentSize)
})

export type SizeRecord = typeof SizeRecord.Type

export type Sighting = {
  readonly environment: Environment
  /** Absent when no sample was taken, or it failed. */
  readonly usage?: EnvironmentUsage
  /** Whether the VM is known to have started anew, other than by a resume, since the last sample. */
  readonly startedAnew: boolean
}

export const workOf = ({ kind, runId, workUnitId, repoBindingId }: EnvironmentWork): Work => ({
  kind,
  ...(runId === undefined ? undefined : { runId }),
  ...(workUnitId === undefined ? undefined : { workUnitId }),
  ...(repoBindingId === undefined ? undefined : { repoBindingId })
})

const sameWork = (a: Work, b: Work) => a.kind === b.kind && a.runId === b.runId && a.workUnitId === b.workUnitId

/** Checks are sized one by one, so their Environment has no size of its own beside theirs. */
const sizedWhole = ({ kind }: Work) => kind !== 'other' && kind !== 'spare' && kind !== 'check'

/** One Loop's program says nothing of another's, so what it ran out of is not learned from. */
const goesOnWithMore = ({ kind }: Work) =>
  kind !== 'program' && kind !== 'preparation' && kind !== 'spare' && kind !== 'other'

const begun = (environment: SeenEnvironment, at: number, name?: string): OpenSize => ({
  id: SecureRandom.uuidV4Unsafe(),
  environment: environment.id,
  work: environment.work,
  ...(name === undefined ? undefined : { name }),
  startedAtMillis: at,
  peakMemoryMib: 0,
  cpuMillis: 0,
  durationMillis: 0,
  partial: false,
  sampled: false
})

/** The sizes of the Environments seen so far. It is told what was seen, and when, and does no work of its own. */
export const sizesFrom = (from: SizeRecord = { environments: [], finished: [] }) => {
  const environments = new Map(from.environments.map(environment => [environment.id, environment]))
  let finished = from.finished
  let lookedAt: number | undefined

  /** Ends sizes at `at`, with the time since their Environment was last seen. */
  const finish = (environment: SeenEnvironment, ending: readonly OpenSize[], at: number) => {
    const running = environment.state === 'running' ? Math.max(0, at - environment.seenAtMillis) : 0

    finished = [
      ...finished,
      ...ending.map(({ command: _command, sampled, ...size }) => ({
        ...size,
        durationMillis: size.durationMillis + Math.min(running, Math.max(0, at - size.startedAtMillis)),
        endedAtMillis: at,
        partial:
          size.partial || !sampled || at - Math.max(environment.sampledAtMillis, size.startedAtMillis) > maxGapMillis
      }))
    ]
  }

  const unsampledFor = (environment: SeenEnvironment, now: number) => now - environment.sampledAtMillis > maxGapMillis

  /** Ends sizes where their Environment was last seen. */
  const finishAsSeen = (environment: SeenEnvironment, now: number) => {
    const missing = environment.state === 'stopped' || unsampledFor(environment, now)

    finish(
      environment,
      environment.open.map(size => ({ ...size, partial: size.partial || missing })),
      environment.seenAtMillis
    )
  }

  /** Marks what is open as partial, and ends the size of the command that ran: it never outlives its VM. */
  const afterLoss = (environment: SeenEnvironment, now: number): SeenEnvironment => {
    const open = environment.open.map(size => ({ ...size, partial: true }))

    finish(
      environment,
      open.filter(({ name }) => name !== undefined),
      now
    )

    return { ...environment, open: open.filter(({ name }) => name === undefined) }
  }

  const firstSeen = ({ id, work, state }: Environment, now: number): SeenEnvironment => ({
    id,
    work: workOf(work),
    state,
    seenAtMillis: now,
    sampledAtMillis: now,
    countedCpuMillis: 0,
    pausedCpuMillis: 0,
    memoryMib: 0,
    open: []
  })

  /** The Environment under the work it has now; the sizes of any other work end where it was last seen. */
  const underWork = (before: SeenEnvironment, work: Work, now: number): SeenEnvironment => {
    if (sameWork(before.work, work)) return before
    finishAsSeen(before, now)

    return { ...before, work, open: [] }
  }

  const withWhole = (environment: SeenEnvironment, at: number, partial: boolean): SeenEnvironment =>
    !sizedWhole(environment.work) || environment.open.some(({ name }) => name === undefined)
      ? environment
      : { ...environment, open: [{ ...begun(environment, at), partial }, ...environment.open] }

  /** Processor time used since the last sample, and the Engine's count to go on from. */
  const cpuSince = (before: SeenEnvironment, { usage, startedAnew }: Sighting) => {
    const { countedCpuMillis } = before

    if (usage === undefined) return { cpu: 0, counted: countedCpuMillis }
    const { cpuMillis, pausedCpuMillis } = usage

    // A pause can keep a count from just before the last sample, so what was counted since is not used again.
    if (startedAnew || pausedCpuMillis > before.pausedCpuMillis)
      return {
        cpu: Math.max(0, pausedCpuMillis - countedCpuMillis) + Math.max(0, cpuMillis - pausedCpuMillis),
        counted: cpuMillis
      }

    const counted = Math.max(cpuMillis, countedCpuMillis)

    return { cpu: counted - countedCpuMillis, counted }
  }

  return {
    record: (): SizeRecord => ({ environments: [...environments.values()], finished }),
    find: (id: string) => environments.get(id),
    see: (sighting: Sighting, now: number) => {
      const { environment, usage, startedAnew } = sighting
      const { id } = environment
      const known = environments.get(id)
      const neverRan = known === undefined || known.state === 'created'
      // A VM that still boots does not answer either.
      const state = environment.state === 'stopped' && neverRan ? 'created' : environment.state
      const before = underWork(known ?? firstSeen(environment, now), workOf(environment.work), now)
      const watched = lookedAt !== undefined && now - lookedAt <= maxGapMillis
      const startedAt = neverRan ? now : known.seenAtMillis

      const gap = unsampledFor(before, now)

      const { open } =
        state === 'created' ? before : withWhole(before, startedAt, gap || (known === undefined && !watched))

      const stoppedAt = state === 'stopped' ? (before.stoppedAtMillis ?? now) : undefined
      const lost = stoppedAt !== undefined && now - stoppedAt >= lostAfterMillis
      const elapsed = before.state === 'running' ? Math.max(0, now - before.seenAtMillis) : 0
      const { cpu, counted } = cpuSince(before, sighting)

      const grown = open.map(size => ({
        ...size,
        durationMillis: size.durationMillis + Math.min(elapsed, Math.max(0, now - size.startedAtMillis)),
        cpuMillis: size.cpuMillis + cpu,
        peakMemoryMib: Math.max(size.peakMemoryMib, usage?.memoryMib ?? 0),
        partial: size.partial || lost || (gap && now - size.startedAtMillis > maxGapMillis),
        sampled: size.sampled || usage !== undefined
      }))

      const { stoppedAtMillis: _stoppedAt, ...rest } = before

      const after: SeenEnvironment = {
        ...rest,
        state,
        ...(environment.memoryMib === undefined ? undefined : { givenMemoryMib: environment.memoryMib }),
        ...(stoppedAt === undefined ? undefined : { stoppedAtMillis: stoppedAt }),
        seenAtMillis: now,
        sampledAtMillis: usage === undefined && state !== 'created' ? before.sampledAtMillis : now,
        countedCpuMillis: counted,
        pausedCpuMillis: usage?.pausedCpuMillis ?? before.pausedCpuMillis,
        memoryMib: usage?.memoryMib ?? before.memoryMib,
        open: grown
      }

      environments.set(id, startedAnew ? afterLoss(after, now) : after)
    },
    /** Tells that a VM seen stopped was started anew, so that the Engine counts from where it was last paused. */
    restarted: (id: string, now: number) => {
      const environment = environments.get(id)

      if (environment?.state === 'stopped')
        environments.set(id, {
          ...afterLoss(environment, now),
          countedCpuMillis: environment.pausedCpuMillis
        })
    },
    /** Ends what is measured of an Environment that is gone, where it was last seen. */
    gone: (id: string, now: number) => {
      const environment = environments.get(id)

      if (environment === undefined) return
      finishAsSeen(environment, now)
      environments.delete(id)
    },
    looked: (now: number) => {
      lookedAt = now
    },
    /** Begins the size of setup or a check, and ends the one before it: they run one after another. */
    begin: (id: string, name: string, now: number) => {
      const environment = environments.get(id)

      if (environment === undefined || environment.work.kind === 'other') return undefined
      const size = { ...begun(environment, now, name), peakMemoryMib: environment.memoryMib }

      finish(
        environment,
        environment.open.filter(open => open.name !== undefined),
        now
      )
      environments.set(id, {
        ...environment,
        open: [...environment.open.filter(open => open.name === undefined), size]
      })

      return size.id
    },
    /** Names the command that size `size` measures, or drops the size when the command did not start. */
    started: (id: string, size: string, command: string | undefined) => {
      const environment = environments.get(id)

      if (environment === undefined) return

      environments.set(id, {
        ...environment,
        open: environment.open.flatMap(open =>
          open.id !== size ? [open] : command === undefined ? [] : [{ ...open, command }]
        )
      })
    },
    /** Notes that `command`, or all that ran in an Environment, ran out of its memory. */
    ranOutOfMemory: (id: string, command?: string) => {
      const environment = environments.get(id)
      const outOfMemoryMib = environment?.givenMemoryMib

      if (environment === undefined || outOfMemoryMib === undefined || !goesOnWithMore(environment.work)) return

      environments.set(id, {
        ...environment,
        open: environment.open.map(open =>
          open.name === undefined || command === undefined || open.command === command
            ? { ...open, outOfMemoryMib }
            : open
        )
      })
    },
    measures: (id: string, command: string) =>
      environments.get(id)?.open.some(open => open.command === command) === true,
    end: (id: string, command: string, now: number) => {
      const environment = environments.get(id)

      if (environment === undefined) return

      finish(
        environment,
        environment.open.filter(open => open.command === command),
        now
      )
      environments.set(id, { ...environment, open: environment.open.filter(open => open.command !== command) })
    },
    handedOn: (size: string) => {
      finished = finished.filter(({ id }) => id !== size)
    }
  }
}
