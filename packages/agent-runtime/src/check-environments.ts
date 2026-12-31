import { hmacSha256, timingSafeEqualText } from '@kitman/core/crypto'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import type { WorkUnitHold } from '@kitman/core'
import {
  type EnvironmentLoss,
  type ReportedEnvironmentEnd,
  reportedEnvironmentEndsMax
} from '@kitman/core/runner-environment'
import { CheckEnvironmentLost, checkEnvironmentKinds, CheckRanOutOfMemory } from './check-environment'
import { type EngineValue, type Environment, type EnvironmentKind, noNetwork } from './environment/engine'
import { endedBy } from './environment-shell'

/**
 * What the Runner's own Environments are for: checks and commands, agents, and Loop programs with the spare one of them
 * takes.
 */
const ownEnvironmentKinds = [
  ...checkEnvironmentKinds,
  'agent',
  'program',
  'spare'
] as const satisfies readonly EnvironmentKind[]

type OwnEnvironmentKind = (typeof ownEnvironmentKinds)[number]

/** How long an Environment waits for a Runner to claim its Work Unit again. */
export const unclaimedEnvironmentTime = Duration.minutes(30)

/** How long the paused Environment of an agent Step waits for a person, and a Runner that claims the Step again. */
export const parkedEnvironmentTime = Duration.hours(24)

/** How long an idle Run Environment stays running between Steps before it is paused. */
export const runEnvironmentPauseTime = Duration.minutes(2)

export const checkEnvironmentsSweepInterval = '1 minute'

/** Longer than any test VM is used for, by whichever process made it. */
const testVmTime = Duration.minutes(10)

/** How long to ask the Engine why a VM ended, before it is deleted without an answer. */
const lossAnswerTime = '10 seconds'

/** The loss of its Environment that ended an execution, if one did. */
const lossIn = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit)
    ? undefined
    : exit.cause.reasons.flatMap(reason =>
        Cause.isFailReason(reason) && reason.error instanceof CheckEnvironmentLost ? [reason.error] : []
      )[0]

const ranOutOfMemory = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) &&
  (lossIn(exit)?.outOfMemoryMib !== undefined ||
    exit.cause.reasons.some(reason => Cause.isFailReason(reason) && reason.error instanceof CheckRanOutOfMemory))

type Use = {
  /** Left out for an Environment that serves none. */
  readonly workUnitId: string | undefined
  /** Whether an attempt carried on in it after another had left it. */
  readonly carriedOn: boolean
}

type RestartedIdle = {
  readonly runId: string
  readonly idleSince: number
  pausedAt?: number
}

type IdleRun = RestartedIdle & {
  readonly repoBindingId: string | undefined
  readonly hasLogin: boolean
}

/** Whether no Runner will carry on in an Environment of this Runner with such a hold on its Work Unit. */
const isAbandoned = (hold: WorkUnitHold | undefined, waits: Duration.Duration) =>
  hold === undefined ||
  hold.state === 'settled' ||
  hold.state === 'held_elsewhere' ||
  (hold.state === 'unclaimed' && hold.unclaimedMillis >= Duration.toMillis(waits))

export type CheckEnvironments = ReturnType<typeof makeCheckEnvironments>

/** The kinds of Environment a later attempt may carry on in. */
const isCarriedOn = (kind: Environment['work']['kind']) => kind === 'check' || kind === 'agent'

/**
 * The Environments of a Runner's checks, commands, agents and programs. Those of checks, of agents at work and of parked
 * agent Steps outlive the process that made them. One process has one of these.
 */
export const makeCheckEnvironments = ({
  engine,
  runnerId,
  noteKey,
  reserve
}: {
  readonly engine: EngineValue
  readonly runnerId: string
  /** Signs what the Runner notes in them. The same for each of its processes, and never in an Environment. */
  readonly noteKey: string
  /** Waits for memory room before resuming a paused Environment. */
  readonly reserve?: (work: {
    readonly kind: 'agent'
    readonly workUnitId: string
    readonly repoBindingId?: string
    readonly memoryMib?: number
    readonly isResume?: boolean
  }) => Effect.Effect<void, never, Scope.Scope>
}) => {
  const inUse = new Map<string, Use>()
  const leaving = new Set<string>()
  /**
   * Those that alone hold the work of an agent Step that waited on a person: `waiting` for an attempt at it, or
   * `resumed` by one whose agent has yet to start.
   */
  const parked = new Map<string, 'waiting' | 'resumed'>()
  /** Those an agent has started in, which works on in them as its Runner stops. */
  const atWork = new Set<string>()
  /** Those kept idle between Steps of a Run (running for 2 minutes, then paused until the Run settles or 24 hours). */
  const runIdle = new Map<string, IdleRun>()
  /** Idle Run Environments discovered after a Runner restart; kept for sweeping without assuming reuse metadata. */
  const restartedIdle = new Map<string, RestartedIdle>()
  /** Maps an Environment designated as its Run's reusable Environment to that Run's id. */
  const runOwners = new Map<string, string>()
  /** The agent Steps whose agent may be at work in one with no attempt that follows it. */
  const leftAtWork = new Set<string>()
  /** Held while a sweep pauses one, and while an attempt looks for its own. */
  const parking = Semaphore.makeUnsafe(1)
  /** How many Environments of each kind are being made for whom: the Engine may list one before `inUse` has it. */
  const making = new Map<string, number>()
  /** When a sweep first found each test VM, by its Environment. */
  const testVms = new Map<string, number>()
  /** How Environments ended, until Kitman has taken it. */
  const ends = new Map<string, ReportedEnvironmentEnd>()
  /** Those the Engine did not delete when it was asked to. */
  const notRemoved = new Set<string>()
  /** When each paused agent Environment was paused. */
  const pausedAt = new Map<string, number>()

  const signatureOf = (environment: string, text: string) => hmacSha256(noteKey, `${environment}:${text}`, 'base64url')

  const servedBy = (work: { readonly kind: EnvironmentKind; readonly workUnitId?: string | undefined }) =>
    `${work.kind} ${work.workUnitId ?? ''}`

  const isUnused = ({ id, work }: Environment) => !inUse.has(id) && !making.has(servedBy(work))

  /** Whether an execution that ends with `exit` leaves its Work Unit's checks running. */
  const isLeft = (workUnitId: string | undefined, exit: Exit.Exit<unknown, unknown>) =>
    (workUnitId !== undefined && leaving.has(workUnitId)) || lossIn(exit)?.engineAway === true

  /** Notes that an Environment in use ended, or was lost to its work. */
  const noteEnd = (environment: string, loss: EnvironmentLoss | undefined) =>
    Effect.sync(() => {
      const { workUnitId, carriedOn = false } = inUse.get(environment) ?? {}

      // As Kitman does, it keeps what was said first, unless an attempt carried on since.
      if (workUnitId === undefined || (!carriedOn && ends.has(environment))) return

      const end = {
        environment,
        workUnitId,
        backend: 'vm' as const,
        ...(carriedOn ? { carriedOn: true as const } : undefined)
      }

      ends.set(environment, loss === undefined ? { ...end, end: 'ended' } : { ...end, end: 'lost', loss })
    })

  /** Why an Environment's VM ended unasked; undefined when it did not, or the Engine does not say. */
  const vmLoss = (environment: string) =>
    engine.lossOf(environment).pipe(
      Effect.timeoutOption(lossAnswerTime),
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined)
    )

  /** Why the work of an Environment lost it, by the failure that said so. */
  const workLoss = (environment: string, { engineAway, engineRefused }: CheckEnvironmentLost) =>
    engineAway === true
      ? Effect.succeed<EnvironmentLoss>('engine')
      : Effect.map(
          vmLoss(environment),
          (loss): EnvironmentLoss => loss ?? (engineRefused === true ? 'engine' : 'unknown')
        )

  const deleted = (environment: string) =>
    Effect.sync(() => {
      parked.delete(environment)
      atWork.delete(environment)
      runIdle.delete(environment)
      restartedIdle.delete(environment)
      runOwners.delete(environment)
      pausedAt.delete(environment)
    }).pipe(
      Effect.andThen(engine.remove(environment)),
      Effect.tap(() => Effect.sync(() => notRemoved.delete(environment))),
      Effect.catch(({ message }) => {
        notRemoved.add(environment)

        return Effect.logWarning('check_environment_not_removed', { environment, reason: message })
      }),
      Effect.ensuring(Effect.sync(() => inUse.delete(environment)))
    )

  /** Deletes one that is in use, which it then no longer is. It is lost only if its VM had ended before. */
  const remove = (environment: string) =>
    Effect.flatMap(vmLoss(environment), loss => Effect.andThen(noteEnd(environment, loss), deleted(environment)))

  const unresumed = (environment: string, reason: string) =>
    Effect.as(
      Effect.andThen(Effect.logWarning('parked_environment_not_resumed', { environment, reason }), remove(environment)),
      undefined
    )

  /** Ends the use of one that is parked by pausing it. When it cannot be paused it runs on, and a sweep tries again. */
  const paused = (environment: string) =>
    engine.pause(environment).pipe(
      Effect.tap(() => Effect.map(Clock.currentTimeMillis, now => void pausedAt.set(environment, now))),
      Effect.as(true),
      Effect.catchTag('EnvironmentLost', () => Effect.as(remove(environment), false)),
      Effect.catch(({ message }) =>
        Effect.as(Effect.logWarning('parked_environment_not_paused', { environment, reason: message }), false)
      ),
      Effect.ensuring(Effect.sync(() => inUse.delete(environment)))
    )

  /** Pauses one idle Run Environment under the parking lock, recording when it paused; returns false if already paused, taken, or failed. */
  const pauseIdleEnvironment = (environment: Environment, idle: { pausedAt?: number }, now: number) =>
    Effect.gen(function* () {
      if (
        !isUnused(environment) ||
        idle.pausedAt !== undefined ||
        (!runIdle.has(environment.id) && !restartedIdle.has(environment.id))
      )
        return false

      inUse.set(environment.id, { workUnitId: environment.work.workUnitId, carriedOn: false })
      const didPause = yield* paused(environment.id)

      if (didPause && (runIdle.has(environment.id) || restartedIdle.has(environment.id)))
        idle.pausedAt = pausedAt.get(environment.id) ?? now

      return didPause
    }).pipe(Effect.uninterruptible, parking.withPermits(1))

  /** Whether an attempt was canceled, rather than stopped with its Runner, before its agent started in a parked one. */
  const isCanceled = (workUnitId: string | undefined, environment: string, exit: Exit.Exit<unknown, unknown>) =>
    parked.get(environment) === 'resumed' && Exit.hasInterrupts(exit) && !isLeft(workUnitId, exit)

  /** Ends the use of one, unless it was removed before. */
  const release = (
    { workUnitId, kind }: { readonly workUnitId: string | undefined; readonly kind: OwnEnvironmentKind },
    environment: string,
    exit: Exit.Exit<unknown, unknown>
  ) =>
    Effect.gen(function* () {
      if (!inUse.has(environment)) return

      // Another attempt needs one with more memory.
      if (ranOutOfMemory(exit)) return yield* remove(environment)

      if (parked.has(environment) && !isCanceled(workUnitId, environment, exit)) return yield* paused(environment)

      const lost = lossIn(exit)

      if (runIdle.has(environment) && lost === undefined && !Exit.hasInterrupts(exit)) {
        inUse.delete(environment)

        return
      }

      const left = (kind === 'check' || atWork.has(environment)) && isLeft(workUnitId, exit)

      if (lost !== undefined) yield* noteEnd(environment, yield* workLoss(environment, lost))
      else if (!left) yield* noteEnd(environment, undefined)

      if (!left) return yield* deleted(environment)

      if (atWork.delete(environment) && workUnitId !== undefined) leftAtWork.add(workUnitId)
      inUse.delete(environment)
    })

  const isIdleRun = (environment: Environment) =>
    runIdle.has(environment.id) || (environment.work.kind === 'agent' && environment.work.idle === true)

  /** Whether an attempt at an agent Step, by whichever process of the Runner, can carry on in one. */
  const isParked = (environment: Environment) =>
    environment.work.kind === 'agent' &&
    !notRemoved.has(environment.id) &&
    !isIdleRun(environment) &&
    (environment.state === 'paused' || parked.has(environment.id))

  /** Whether an agent may work on in one, which its note then says. */
  const mayWork = (environment: Environment) =>
    environment.work.kind === 'agent' &&
    !notRemoved.has(environment.id) &&
    !isIdleRun(environment) &&
    environment.state === 'running' &&
    !parked.has(environment.id)

  const removeUnused = (found: readonly Environment[]) =>
    Effect.forEach(
      found,
      environment =>
        Effect.suspend(() => {
          // A claim may have taken it up since.
          if (!isUnused(environment)) return Effect.void
          // An attempt that begins meanwhile passes it over.
          inUse.set(environment.id, { workUnitId: environment.work.workUnitId, carriedOn: false })

          return remove(environment.id)
        }),
      { concurrency: 'unbounded', discard: true }
    )

  /** Those of `found` that outlived the test of a machine's VMs they were made for: its process ended before it. */
  const leftTestVms = (found: readonly Environment[]) =>
    Effect.map(Clock.currentTimeMillis, now => {
      const present = found.filter(({ work }) => work.kind === 'other')

      for (const id of testVms.keys()) if (!present.some(environment => environment.id === id)) testVms.delete(id)

      for (const { id } of present) if (!testVms.has(id)) testVms.set(id, now)

      return present.filter(({ id }) => now - (testVms.get(id) ?? now) >= Duration.toMillis(testVmTime))
    })

  return {
    /** `text` as a note that `signed` takes for this Runner's own: what runs in an Environment can write notes too. */
    sign: (environment: string, text: string) => `${signatureOf(environment, text)} ${text}`,
    /** The text of a note this Runner signed for `environment`; undefined for any other. */
    signed: (environment: string, note: string) => {
      const end = note.indexOf(' ')
      const text = note.slice(end + 1)

      return end > 0 && timingSafeEqualText(note.slice(0, end), signatureOf(environment, text)) ? text : undefined
    },
    /** Those an earlier attempt at a Work Unit left, as another begins, in use as those of `using` are. */
    leftBy: (workUnitId: string) =>
      Effect.uninterruptibleMask(restore =>
        Effect.gen(function* () {
          leaving.delete(workUnitId)
          const found = (yield* restore(engine.list({ runnerId, kind: 'check', workUnitId }))).filter(isUnused)

          for (const { id } of found) inUse.set(id, { workUnitId, carriedOn: false })
          yield* Effect.addFinalizer(exit =>
            Effect.forEach(found, ({ id }) => release({ workUnitId, kind: 'check' }, id, exit), { discard: true })
          )

          return found
        })
      ),
    /**
     * The Work Units whose checks run on here and that no attempt of this process follows, and the agent Steps with an
     * Environment here: Kitman may have ended the lease of one that is followed.
     */
    left: Effect.map(engine.list({ runnerId }), found => [
      ...new Set(
        found.flatMap(environment => {
          const { state, work } = environment

          if (work.workUnitId !== undefined && mayWork(environment) && isUnused(environment))
            leftAtWork.add(work.workUnitId)

          const goesOn =
            work.kind === 'check'
              ? state === 'running' && isUnused(environment)
              : isParked(environment) || mayWork(environment)

          return goesOn ? (work.workUnitId ?? []) : []
        })
      )
    ]),
    /** Has one in use by an agent Step paused as its use ends, and kept for the attempt that carries on in it. */
    park: (environment: string) => Effect.sync(() => void parked.set(environment, 'waiting')),
    /** Designates `environment` as the Run's reusable Environment if the Run does not already have another active or kept one. */
    tryClaimForRun: (runId: string, environment: string) =>
      Effect.sync(() => {
        for (const [id, owner] of runOwners) {
          if (owner !== runId || id === environment) continue

          if (!inUse.has(id) && !runIdle.has(id) && !parked.has(id)) {
            runOwners.delete(id)
            continue
          }

          return false
        }

        runOwners.set(environment, runId)

        return true
      }),
    /** Keeps `environment` idle between Steps of its Run; a sweep pauses it after 2 minutes and deletes it when settled or after 24 hours paused. */
    idleForRun: (
      environment: string,
      info: { readonly runId: string; readonly repoBindingId: string | undefined; readonly hasLogin: boolean }
    ) =>
      Effect.gen(function* () {
        const workUnitId = inUse.get(environment)?.workUnitId

        if (workUnitId !== undefined)
          yield* engine.assign(environment, {
            kind: 'agent',
            runId: info.runId,
            workUnitId,
            repoBindingId: info.repoBindingId,
            idle: true
          })

        const idleSince = yield* Clock.currentTimeMillis
        parked.delete(environment)
        atWork.delete(environment)
        restartedIdle.delete(environment)
        pausedAt.delete(environment)
        runOwners.set(environment, info.runId)
        runIdle.set(environment, { ...info, idleSince })
      }),
    /**
     * Takes up the Run's idle Environment for the next Step of the Run, resuming it if paused and assigning it to the
     * new Step's Work Unit so each Step has a size of its own. Undefined when no reusable Environment is idle.
     */
    takeForRun: (spec: {
      readonly runId: string
      readonly workUnitId: string
      readonly repoBindingId: string | undefined
      readonly hasLogin: boolean
    }) =>
      Effect.uninterruptibleMask(restore =>
        Effect.gen(function* () {
          const picked = yield* Effect.gen(function* () {
            const candidate = [...runIdle.entries()].find(
              ([id, entry]) =>
                entry.runId === spec.runId &&
                entry.repoBindingId === spec.repoBindingId &&
                entry.hasLogin === spec.hasLogin &&
                !notRemoved.has(id) &&
                !inUse.has(id) &&
                !parked.has(id)
            )

            if (candidate === undefined) return undefined
            const [candidateId] = candidate

            const listed = yield* restore(engine.list({ runnerId, kind: 'agent', runId: spec.runId })).pipe(
              Effect.mapError(endedBy)
            )

            const environment = listed.find(env => env.id === candidateId)

            if (environment === undefined || environment.state === 'stopped') {
              runIdle.delete(candidateId)
              runOwners.delete(candidateId)

              return undefined
            }

            runIdle.delete(candidateId)
            pausedAt.delete(candidateId)
            inUse.set(candidateId, { workUnitId: spec.workUnitId, carriedOn: true })
            runOwners.set(candidateId, spec.runId)

            return {
              id: candidateId,
              wasPaused: environment.state === 'paused',
              memoryMib: environment.memoryMib
            }
          }).pipe(parking.withPermits(1))

          if (picked === undefined) return undefined
          const { id, wasPaused, memoryMib } = picked
          yield* Effect.addFinalizer(exit => release({ workUnitId: spec.workUnitId, kind: 'agent' }, id, exit))

          const assignWork = engine.assign(id, {
            kind: 'agent',
            runId: spec.runId,
            workUnitId: spec.workUnitId,
            repoBindingId: spec.repoBindingId
          })

          const reserveScope = wasPaused && reserve !== undefined ? yield* Scope.make() : undefined

          if (reserveScope !== undefined) yield* Effect.addFinalizer(() => Scope.close(reserveScope, Exit.void))

          if (reserveScope !== undefined && reserve !== undefined)
            yield* restore(
              reserve({
                kind: 'agent',
                workUnitId: spec.workUnitId,
                ...(spec.repoBindingId === undefined ? undefined : { repoBindingId: spec.repoBindingId }),
                ...(memoryMib === undefined ? undefined : { memoryMib }),
                isResume: true
              })
            ).pipe(
              Scope.provide(reserveScope),
              Effect.onExit(exit => (Exit.isFailure(exit) ? Scope.close(reserveScope, exit) : Effect.void))
            )

          const ready = wasPaused
            ? Effect.andThen(engine.setNetwork(id, noNetwork), Effect.andThen(engine.resume(id), assignWork))
            : assignWork

          return yield* restore(ready).pipe(
            Effect.as({ id, wasPaused }),
            Effect.catchTags({
              EngineUnavailable: endedBy,
              EgressUnavailable: endedBy,
              EngineRefused: ({ message }) => unresumed(id, message),
              EnvironmentLost: ({ message }) => unresumed(id, message)
            }),
            Effect.tap(taken =>
              taken === undefined && reserveScope !== undefined ? Scope.close(reserveScope, Exit.void) : Effect.void
            ),
            Effect.onExit(exit =>
              Exit.isFailure(exit) && reserveScope !== undefined ? Scope.close(reserveScope, exit) : Effect.void
            )
          )
        })
      ),
    /**
     * Gives the one an agent Step was left in, for the scope; undefined when there is none, or it cannot be resumed. One
     * whose agent works on runs as it is. One that was parked is resumed, reaches nothing until it is given a network,
     * and stays parked until `carriesOn`: a scope that ends before pauses it again, unless the attempt was canceled.
     */
    resumed: (workUnitId: string) =>
      Effect.uninterruptibleMask(restore =>
        Effect.gen(function* () {
          leaving.delete(workUnitId)

          const found = yield* Effect.map(
            restore(engine.list({ runnerId, kind: 'agent', workUnitId })).pipe(Effect.mapError(endedBy)),
            listed => {
              leftAtWork.delete(workUnitId)
              const unused = listed.filter(isUnused)
              const environment = unused.find(isParked) ?? unused.find(mayWork)

              if (environment === undefined) return undefined
              const { id } = environment
              const isWorking = !isParked(environment)
              inUse.set(id, { workUnitId, carriedOn: true })

              if (isWorking) atWork.add(id)
              else {
                pausedAt.delete(id)
                parked.set(id, 'resumed')
              }

              return {
                id,
                isWorking,
                repoBindingId: environment.work.repoBindingId,
                memoryMib: environment.memoryMib
              }
            }
          ).pipe(parking.withPermits(1))

          if (found === undefined) return undefined
          const { id, isWorking, repoBindingId, memoryMib } = found
          yield* Effect.addFinalizer(exit => release({ workUnitId, kind: 'agent' }, id, exit))

          if (isWorking) return { id, isWorking }

          if (reserve !== undefined)
            yield* restore(
              reserve({
                kind: 'agent',
                workUnitId,
                ...(repoBindingId === undefined ? undefined : { repoBindingId }),
                ...(memoryMib === undefined ? undefined : { memoryMib }),
                isResume: true
              })
            )

          // What an earlier attempt left running in it may not reach what only that attempt was allowed.
          return yield* restore(Effect.andThen(engine.setNetwork(id, noNetwork), engine.resume(id))).pipe(
            Effect.as({ id, isWorking }),
            Effect.catchTags({
              EngineUnavailable: endedBy,
              EgressUnavailable: endedBy,
              EngineRefused: ({ message }) => unresumed(id, message),
              EnvironmentLost: ({ message }) => unresumed(id, message)
            })
          )
        })
      ),
    /** Ends the use of one that `resumed` gave with this scope, if that ends first: it sees how the agent's work ended. */
    takeUp: (workUnitId: string, environment: string) =>
      Effect.addFinalizer(exit => release({ workUnitId, kind: 'agent' }, environment, exit)),
    /** Says that the agent of an attempt started in one, which is then deleted as its use ends, unless it is left. */
    carriesOn: (environment: string) =>
      Effect.sync(() => {
        parked.delete(environment)
        pausedAt.delete(environment)
        atWork.add(environment)
      }),
    /**
     * Pauses the longest-idle unused Run Environment that is not in `tried`, adding each attempted id to `tried`.
     * Returns the id of the Environment that was paused, or undefined when none could be paused.
     */
    pauseNextIdle: (tried: Set<string>) =>
      Effect.gen(function* () {
        const listed = yield* engine.list({ runnerId }).pipe(Effect.orElseSucceed((): readonly Environment[] => []))
        const now = yield* Clock.currentTimeMillis

        const candidates = listed
          .filter(
            environment =>
              isIdleRun(environment) &&
              environment.state === 'running' &&
              isUnused(environment) &&
              !notRemoved.has(environment.id) &&
              !tried.has(environment.id)
          )
          .map(environment => {
            const tracked = runIdle.get(environment.id) ?? restartedIdle.get(environment.id)

            const idle =
              tracked ??
              (environment.work.runId === undefined
                ? undefined
                : (() => {
                    const created: RestartedIdle = {
                      runId: environment.work.runId,
                      idleSince: now
                    }

                    restartedIdle.set(environment.id, created)

                    return created
                  })())

            return { environment, idle, idleSince: idle?.idleSince ?? now }
          })
          .toSorted((a, b) => a.idleSince - b.idleSince || a.environment.id.localeCompare(b.environment.id))

        for (const { environment, idle } of candidates) {
          if (idle === undefined) continue
          tried.add(environment.id)

          if (yield* pauseIdleEnvironment(environment, idle, now)) return environment.id
        }

        return undefined
      }),
    /** When a paused agent Environment was paused; undefined if unknown. */
    pausedAt: (environment: string) =>
      pausedAt.get(environment) ?? runIdle.get(environment)?.pausedAt ?? restartedIdle.get(environment)?.pausedAt,
    /**
     * Deletes a paused, unused agent Environment under the parking lock so a concurrent claim cannot resume it while it
     * is being removed. Returns true when it was deleted.
     */
    removePaused: (environment: string) =>
      Effect.gen(function* () {
        if (inUse.has(environment)) return false
        const listed = yield* engine.list({ runnerId }).pipe(Effect.orElseSucceed((): readonly Environment[] => []))
        const found = listed.find(item => item.id === environment)

        if (found === undefined || found.work.kind !== 'agent' || found.state !== 'paused') return false

        inUse.set(environment, { workUnitId: found.work.workUnitId, carriedOn: false })
        yield* deleted(environment)

        return !notRemoved.has(environment)
      }).pipe(Effect.uninterruptible, parking.withPermits(1)),
    /** Whether the agent of a Step may be at work in one that no attempt follows. */
    isLeftAtWork: (workUnitId: string) => leftAtWork.has(workUnitId),
    /** Whether one is kept as its use ends. */
    isKept: (environment: string) => parked.has(environment),
    remove,
    /** Deletes one that no work ran in, and reports no end of it. */
    discard: deleted,
    isLeft,
    vmLoss,
    /** Whether the Engine did not delete one when it was asked to, so that it may still run. */
    wasNotRemoved: (environment: string) => notRemoved.has(environment),
    /** Says that an attempt carries on in one that `leftBy` gave, so that its loss, if one was noted, was none. */
    carryOn: (environment: string) =>
      Effect.sync(() => {
        const use = inUse.get(environment)

        if (use !== undefined) inUse.set(environment, { ...use, carriedOn: true })
      }),
    /** Says that one in use serves `workUnitId` from now on, so that its end is reported as that Work Unit's. */
    serves: (environment: string, workUnitId: string) =>
      Effect.sync(() => {
        const use = inUse.get(environment)

        if (use !== undefined) inUse.set(environment, { ...use, workUnitId })
      }),
    /** Gives `take` how Environments ended, until it has taken each. */
    report: <E, R>(take: (ends: readonly ReportedEnvironmentEnd[]) => Effect.Effect<void, E, R>) =>
      Effect.suspend(() =>
        Effect.forEach(
          Arr.chunksOf([...ends.values()], reportedEnvironmentEndsMax),
          batch =>
            Effect.andThen(
              take(batch),
              Effect.sync(() => {
                // One noted anew meanwhile is still to be taken.
                for (const end of batch) if (ends.get(end.environment) === end) ends.delete(end.environment)
              })
            ),
          { discard: true }
        )
      ),
    /**
     * Uses the Environment `acquire` gives, for a Work Unit unless it serves none, until the scope ends, which deletes
     * it, unless it is for checks or an agent started in it, and the work is left or the Engine is away.
     */
    using: <E, R>(
      work: { readonly workUnitId: string | undefined; readonly kind: OwnEnvironmentKind },
      acquire: Effect.Effect<string, E, R>
    ) =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          making.set(servedBy(work), (making.get(servedBy(work)) ?? 0) + 1)

          return acquire
        }).pipe(
          Effect.tap(environment =>
            Effect.sync(() => inUse.set(environment, { workUnitId: work.workUnitId, carriedOn: false }))
          ),
          Effect.ensuring(
            Effect.sync(() => {
              const others = (making.get(servedBy(work)) ?? 1) - 1

              if (others === 0) making.delete(servedBy(work))
              else making.set(servedBy(work), others)
            })
          )
        ),
        (environment, exit) => release(work, environment, exit)
      ),
    /** Leaves a Work Unit's Environment running when its execution ends, for whoever claims the Work Unit next. */
    leave: (workUnitId: string) => Effect.sync(() => void leaving.add(workUnitId)),
    /**
     * Deletes the unused ones that no Runner will carry on in, those of checks and of agent Steps by who holds their Work
     * Units, idle Run Environments when their Run settles or after 24 hours paused (pausing them after 2 minutes idle),
     * and the test VMs that were left.
     */
    sweep: <E, R, E2 = never, R2 = never>(
      holdsOf: (workUnitIds: readonly string[]) => Effect.Effect<readonly WorkUnitHold[], E, R>,
      settledRuns?: (runIds: readonly string[]) => Effect.Effect<readonly string[], E2, R2>
    ) =>
      Effect.gen(function* () {
        const listed = yield* engine.list({ runnerId })
        const listedIds = new Set(listed.map(({ id }) => id))

        for (const id of runIdle.keys()) {
          if (!listedIds.has(id)) {
            runIdle.delete(id)
            runOwners.delete(id)
            pausedAt.delete(id)
          }
        }

        for (const id of restartedIdle.keys()) {
          if (!listedIds.has(id)) {
            restartedIdle.delete(id)
            pausedAt.delete(id)
          }
        }

        for (const id of pausedAt.keys()) {
          if (!listedIds.has(id)) pausedAt.delete(id)
        }

        yield* removeUnused(yield* leftTestVms(listed))

        const found = listed.filter(
          environment => ownEnvironmentKinds.some(kind => kind === environment.work.kind) && isUnused(environment)
        )

        const idleRuns = found.filter(isIdleRun)
        const others = found.filter(environment => !isIdleRun(environment))

        const mayCarryOn = (environment: Environment) =>
          isCarriedOn(environment.work.kind) && !notRemoved.has(environment.id)

        yield* removeUnused(others.filter(environment => !mayCarryOn(environment)))
        const carriedOn = others.filter(mayCarryOn)

        if (carriedOn.length > 0) {
          const holds = yield* holdsOf([...new Set(carriedOn.flatMap(({ work }) => work.workUnitId ?? []))])

          const isGivenUp = (environment: Environment) =>
            isAbandoned(
              holds.find(hold => hold.workUnitId === environment.work.workUnitId),
              isParked(environment) ? parkedEnvironmentTime : unclaimedEnvironmentTime
            )

          yield* removeUnused(carriedOn.filter(isGivenUp))

          yield* Effect.forEach(
            carriedOn.filter(environment => environment.state === 'running' && !isGivenUp(environment)),
            environment =>
              Effect.suspend(() => {
                if (!isUnused(environment) || !parked.has(environment.id)) return Effect.void
                inUse.set(environment.id, { workUnitId: environment.work.workUnitId, carriedOn: false })

                return paused(environment.id)
              }).pipe(Effect.uninterruptible, parking.withPermits(1)),
            { discard: true }
          )
        }

        if (idleRuns.length === 0) return

        const runIds = [...new Set(idleRuns.flatMap(({ work }) => work.runId ?? []))]

        const settled = new Set(settledRuns === undefined || runIds.length === 0 ? [] : yield* settledRuns(runIds))

        const now = yield* Clock.currentTimeMillis

        const idleStateOf = (environment: Environment) => {
          const tracked = runIdle.get(environment.id)

          if (tracked !== undefined) return tracked
          const existing = restartedIdle.get(environment.id)

          if (existing !== undefined) return existing
          const runId = environment.work.runId

          if (runId === undefined) return undefined

          const created = {
            runId,
            idleSince: now,
            ...(environment.state === 'paused' ? { pausedAt: now } : undefined)
          }

          restartedIdle.set(environment.id, created)

          return created
        }

        const isExpiredIdle = (environment: Environment) => {
          const idle = idleStateOf(environment)

          if (idle === undefined) return false

          if (environment.state === 'stopped' || settled.has(idle.runId)) return true

          return (
            environment.state === 'paused' &&
            now - (idle.pausedAt ?? idle.idleSince) >= Duration.toMillis(parkedEnvironmentTime)
          )
        }

        yield* removeUnused(idleRuns.filter(isExpiredIdle))

        yield* Effect.forEach(
          idleRuns.filter(environment => {
            const idle = idleStateOf(environment)

            return (
              environment.state === 'running' &&
              idle !== undefined &&
              !settled.has(idle.runId) &&
              now - idle.idleSince >= Duration.toMillis(runEnvironmentPauseTime)
            )
          }),
          environment => {
            const idle = runIdle.get(environment.id) ?? restartedIdle.get(environment.id)

            return idle === undefined ? Effect.void : Effect.asVoid(pauseIdleEnvironment(environment, idle, now))
          },
          { discard: true }
        )
      })
  }
}
