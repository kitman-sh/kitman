import { defaultSizeOf, type WorkSize, type WorkToExpect } from '@kitman/core/runner-size'
import type { HeldBackWork, RunnerProblemReport, WorkUnitClaimResult } from '@kitman/core'
import type { ResourcePool } from '@kitman/core/resource-class'
import { inGib } from '@kitman/core/run-queue'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { EngineValue, Environment, EnvironmentWork } from './environment/engine'
import type { UnclaimedWork } from './environment-reports'
import type { HostMemoryInfo, HostPressureState } from './host-pressure'
import { programMemory } from './program-environments'
import { memoryKeptFree } from './runner-room'

const mib = 1024 ** 2

/** What the spare may grow to once a program uses it. */
const spareMemoryMib = programMemory * 1024

/** How long until what was held back is asked for again, unless an Environment ends before. */
export const roomRecheck = Duration.seconds(10)

/** A claim held back counts for this long: with no slot free nobody asks again, and it waits for a slot, not for memory. */
const heldBackFor = Duration.times(roomRecheck, 3)

/** An Engine or Kitman that does not answer holds claims up for no longer than this. */
const answerTime = '2 seconds'

/** How long a claim without an answer counts for all the memory: work of one still open after that is not expected. */
const answerExpectedFor = roomRecheck

/** Work whose Environment no claim counted memory for. A `command` has a claim, so its Environment is not reported. */
type ReservedWork = Omit<UnclaimedWork, 'kind' | 'repoBindingId'> & {
  readonly kind: UnclaimedWork['kind'] | 'command' | 'agent'
  readonly repoBindingId?: string | undefined
  /** The memory it is given, when that is more than expected, as after it ran out of memory. */
  readonly memoryMib?: number
  /** True when resuming a paused Environment, whose memory is not held while paused. */
  readonly isResume?: boolean
}

type Served = Pick<EnvironmentWork, 'kind' | 'workUnitId' | 'repoBindingId'>

/** What an Environment is for, the same for each one its work starts. */
const servedKey = ({ kind, workUnitId, repoBindingId }: Served) => workUnitId ?? `${kind} ${repoBindingId ?? ''}`

type Expected = { readonly key: string; readonly memoryMib: number; readonly resuming?: true }

type Asker = {
  readonly pool: ResourcePool | undefined
  /** The same for each request of one claim, which may overlap. */
  readonly idempotencyKey: string
  /** It asks only for work already leased to it, which may start whatever is free. */
  readonly heldOnly: boolean | undefined
}

/** What a claim came to. */
export type AskedClaim = {
  readonly answer: WorkUnitClaimResult
  /** Kitman looked at all the work that needs an Environment: not so when the claim was not sent, or left some out. */
  readonly sought: boolean
}

export type EnvironmentRoom = Effect.Success<ReturnType<typeof makeEnvironmentRoom>>

/**
 * Has one asker at a time decide, so that two never count on the same memory. One that takes longer than `answerTime`
 * loses its turn to the next, so that a claim Kitman never answers stops no other.
 */
const makeTurns = () => {
  let holder: { readonly asker: string } | undefined
  let freed = Deferred.makeUnsafe<void>()

  /** Overlapping calls of one `asker` share its turn, which the first of them to end gives up. */
  return <A, E, R>(asker: string, decide: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      let taken: typeof holder

      const take: Effect.Effect<void> = Effect.suspend(() => {
        const before = holder

        if (before !== undefined && before.asker !== asker)
          return Deferred.await(freed).pipe(
            Effect.timeoutOption(answerTime),
            Effect.andThen(outcome => {
              if (Option.isNone(outcome) && holder === before) holder = undefined

              return take
            })
          )
        holder ??= { asker }
        taken = holder

        return Effect.void
      })

      const giveUp = Effect.suspend(() => {
        if (taken === undefined || holder !== taken) return Effect.void
        holder = undefined
        const waited = freed
        freed = Deferred.makeUnsafe<void>()

        return Effect.asVoid(Deferred.succeed(waited, undefined))
      })

      return Effect.andThen(take, decide).pipe(Effect.ensuring(giveUp))
    })
}

/**
 * Holds what a Runner starts in Environments to the memory it has free. Each claim says what is left for one more, by
 * which Kitman holds work back, and what starts without a claim is compared here.
 */
export const makeEnvironmentRoom = (options: {
  readonly engine: Pick<EngineValue, 'list' | 'sample'>
  readonly runnerId: string
  readonly readMemory: () => HostMemoryInfo
  readonly pressure: () => HostPressureState
  /** Kitman's `expectedSize` of work that no claim's answer gave the size of. */
  readonly expectedSize: (input: {
    readonly repoBindingId?: string
    readonly work: WorkToExpect
  }) => Effect.Effect<WorkSize, Error>
  /** Has the Runner's idle slots claim again. */
  readonly claimAgain: Effect.Effect<void>
  /** Deletes the spare Environment, and says whether there was one; without it the Runner keeps none. */
  readonly withdrawSpare?: Effect.Effect<boolean>
  /**
   * Pauses the longest-idle unused Run Environment that is not in `tried`, adding each attempted id to `tried`.
   * Returns the id paused, or undefined when none could be paused.
   */
  readonly pauseIdle?: (tried: Set<string>) => Effect.Effect<string | undefined>
}) =>
  Effect.gen(function* () {
    const { engine, runnerId, withdrawSpare = Effect.succeed(false), pauseIdle = () => Effect.undefined } = options

    const scope = yield* Effect.scope
    const inTurn = makeTurns()
    /** By lease: a late answer may lease again a Work Unit that already runs under a newer one. */
    const claimed = new Map<string, Expected>()
    const unclaimed = new Map<string, Expected>()
    /** When each claim that is not answered was sent, by its key: what one brings is not known yet. */
    const unanswered = new Map<string, number>()
    let reservations = 0
    /** The Work Unit of each that waits for memory, if it has one, by its reservation. */
    const waiting = new Map<string, string | undefined>()
    /** Of Environments that neither gives, as those an earlier process of the Runner left, by their work. */
    const found = new Map<string, number>()

    /** The first in line of each pool; `since` when it was first held back, and `at` when it last was. */
    const heldBack = new Map<
      ResourcePool | undefined,
      { readonly work: HeldBackWork; readonly since: number; readonly at: number }
    >()

    let changed = Deferred.makeUnsafe<void>()
    let recheckDue = false

    const change = Effect.suspend(() => {
      const waited = changed
      changed = Deferred.makeUnsafe<void>()

      return Effect.asVoid(Deferred.succeed(waited, undefined))
    })

    /** The longest held back comes first. */
    const heldNow = Effect.map(Clock.currentTimeMillis, now =>
      [...heldBack]
        .filter(([, { at }]) => now - at < Duration.toMillis(heldBackFor))
        .toSorted(([, a], [, b]) => a.since - b.since)
        .map(([pool, { work, since }]) => ({ pool, work, since }))
    )

    /** Memory something of the Runner's gave back may let what waits start. */
    const roomChanged = Effect.gen(function* () {
      yield* change

      if ((yield* heldNow).length > 0) yield* options.claimAgain
    })

    /** What Kitman expects `work` to need; undefined while it does not say, as one from before sizes never does. */
    const asked = (work: WorkToExpect, repoBindingId: string | undefined) =>
      options.expectedSize({ work, ...(repoBindingId === undefined ? undefined : { repoBindingId }) }).pipe(
        Effect.timeout(answerTime),
        Effect.map(({ memoryMib }): number | undefined => memoryMib),
        Effect.catchCause(cause => Effect.as(Effect.logWarning('expected_size_unread', cause), undefined))
      )

    const expectedOfFound = (key: string, { kind, repoBindingId }: Served) =>
      Effect.gen(function* () {
        const known = found.get(key)

        if (known !== undefined || kind === 'other' || kind === 'spare') return known ?? 0
        const work: WorkToExpect = { kind: kind === 'check' ? 'verification' : kind }
        const memoryMib = yield* asked(work, repoBindingId)

        if (memoryMib === undefined) return defaultSizeOf(work).memoryMib
        found.set(key, memoryMib)

        return memoryMib
      })

    const usedBy = ({ id, state }: Environment) =>
      state !== 'running'
        ? Effect.succeed(0)
        : engine.sample(id).pipe(
            Effect.timeout(answerTime),
            Effect.map(({ memoryMib }) => memoryMib),
            Effect.orElseSucceed(() => 0)
          )

    /** The memory left for one more Environment, and the work that runs or is about to. */
    const measure = (excludingKey?: string) =>
      Effect.gen(function* () {
        const listed = yield* engine.list({ runnerId }).pipe(Effect.timeoutOption(answerTime), Effect.option)

        const present = Option.getOrElse(Option.flatten(listed), (): readonly Environment[] => []).filter(
          ({ state }) => state !== 'stopped'
        )

        // A machine's test VM is no work, and is gone in a moment. The spare is none until a program gets it.
        const environments = present.filter(({ work }) => work.kind !== 'other' && work.kind !== 'spare')

        const byKey = new Map<string, readonly Environment[]>()

        for (const environment of environments) {
          const key = servedKey(environment.work)
          byKey.set(key, [...(byKey.get(key) ?? []), environment])
        }

        const known = new Map<string, number>()

        for (const { key, memoryMib } of claimed.values()) known.set(key, Math.max(memoryMib, known.get(key) ?? 0))

        for (const { key, memoryMib, resuming } of unclaimed.values())
          known.set(
            key,
            resuming === true ? Math.max(memoryMib, known.get(key) ?? 0) : memoryMib + (known.get(key) ?? 0)
          )

        for (const key of found.keys()) if (!byKey.has(key)) found.delete(key)

        const resumingKeys = new Set(
          [...unclaimed.values()].flatMap(({ key, resuming }) => (resuming === true ? [key] : []))
        )

        // A paused Environment holds no memory and takes none, unless it is resuming now.
        // When resuming a Work Unit whose paused Environment is still listed under an earlier Work Unit (before assign),
        // exclude its own claim from `running` so it does not double-count against itself.
        const running = [...new Set([...known.keys(), ...byKey.keys()])].filter(key => {
          if (resumingKeys.has(key)) return true
          const ofKey = byKey.get(key)

          if (ofKey === undefined) return key !== excludingKey

          return !ofKey.every(({ state }) => state === 'paused')
        })

        const stillToTake = yield* Effect.forEach(
          running,
          key =>
            Effect.gen(function* () {
              const ofKey = byKey.get(key) ?? []
              const [first] = ofKey
              const expected = known.get(key) ?? (first === undefined ? 0 : yield* expectedOfFound(key, first.work))
              const used = yield* Effect.forEach(ofKey, usedBy, { concurrency: 'unbounded' })

              return Math.max(
                0,
                used.reduce((left, memoryMib) => left - memoryMib, expected)
              )
            }),
          { concurrency: 'unbounded' }
        )

        const spareToTake = yield* Effect.forEach(
          present.filter(({ work }) => work.kind === 'spare'),
          spare => Effect.map(usedBy(spare), used => Math.max(0, spareMemoryMib - used))
        )

        const { availableBytes, totalBytes } = options.readMemory()

        return {
          /** Undefined when the Engine does not say what runs, as it may run something. */
          running: Option.isSome(Option.flatten(listed)) ? running : undefined,
          freeMemoryMib: Math.max(
            0,
            Math.floor(
              [...stillToTake, ...spareToTake].reduce(
                (left, memoryMib) => left - memoryMib,
                (availableBytes - memoryKeptFree(totalBytes)) / mib
              )
            )
          )
        }
      })

    /** Whether a claim other than `asker`'s that lost its turn unanswered may yet bring work for all the memory it was given. */
    const isTakenByOthers = (asker: string) =>
      Effect.map(Clock.currentTimeMillis, now =>
        [...unanswered].some(([key, sentAt]) => key !== asker && now - sentAt < Duration.toMillis(answerExpectedFor))
      )

    /** Whether all of `running` waits for memory, and so gives none back before one of them starts. */
    const onlyWaits = (running: readonly string[]) => {
      const waits = new Set(waiting.values())
      const starts = new Set([...unclaimed.values()].map(({ key }) => key))

      return running.every(key => waits.has(key) && !starts.has(key))
    }

    /** What one more Environment may be expected to need now; undefined for no limit. */
    const limitFor = (asker: string, mayStartAlone = false, excludingKey?: string) =>
      Effect.gen(function* () {
        if (yield* isTakenByOthers(asker)) return 0
        const { running, freeMemoryMib } = yield* measure(excludingKey)

        const isNext =
          running?.length === 0 || (mayStartAlone && running !== undefined && waiting.has(asker) && onlyWaits(running))

        if (isNext && [...unanswered.keys()].every(key => key === asker)) return undefined

        return options.pressure().memoryThrottled === true ? 0 : freeMemoryMib
      })

    /** Whether work of another pool was held back before any of `pool`: nothing of `pool` goes past it. */
    const isBehind = (pool: ResourcePool | undefined) =>
      Effect.map(heldNow, ([first]) => first !== undefined && first.pool !== pool)

    const askAgainLater = Effect.suspend(() => {
      if (recheckDue) return Effect.void
      recheckDue = true

      return Effect.sleep(roomRecheck).pipe(
        Effect.andThen(Effect.sync(() => (recheckDue = false))),
        Effect.andThen(roomChanged),
        Effect.forkIn(scope),
        Effect.asVoid
      )
    })

    const leased = ({ workUnit, expected }: WorkUnitClaimResult) =>
      Effect.sync(() => {
        if (workUnit !== undefined && expected !== undefined)
          claimed.set(workUnit.lease.leaseId, { key: workUnit.id, memoryMib: expected.memoryMib })
      })

    /** Whether a claim that held nothing back says that `held` waits no more: other work may have come before it. */
    const settles = ({ answer: { workUnit, replicaFull }, sought }: AskedClaim, held: HeldBackWork) =>
      workUnit === undefined
        ? sought && replicaFull !== true
        : // A lost Step is claimed as its next attempt, a Work Unit of its own.
          workUnit.runId === held.runId &&
          (workUnit.kind === 'orchestration' ? undefined : workUnit.stepKey) === held.step

    const holds = (pool: ResourcePool | undefined, asked: AskedClaim) =>
      Effect.gen(function* () {
        const { heldBack: held } = asked.answer
        const before = heldBack.get(pool)

        if (held !== undefined) {
          const at = yield* Clock.currentTimeMillis
          const still = (yield* heldNow).find(entry => entry.pool === pool)
          heldBack.set(pool, { work: held, since: still?.since ?? at, at })
          yield* askAgainLater
        } else if (before !== undefined && settles(asked, before.work)) {
          heldBack.delete(pool)
          yield* roomChanged
        }
      })

    /** Why work without a claim, expected to need `memoryMib`, may not start now; undefined when it may. */
    const waitsFor = (
      asker: string,
      kind: ReservedWork['kind'],
      memoryMib: number,
      mayStartAlone = false,
      excludingKey?: string
    ) =>
      Effect.gen(function* () {
        if (options.pressure().memorySaturated) return 'the host is under memory pressure'

        if (kind === 'preparation' && (yield* heldNow).length > 0) return 'claimed work waits for memory before it'
        const most = yield* limitFor(asker, mayStartAlone, excludingKey)

        return most === undefined || memoryMib <= most
          ? undefined
          : `it is expected to need ${inGib(memoryMib)} of memory, and ${inGib(most)} is free for it`
      })

    /** `waitsFor`, pausing idle Run Environments (longest idle first) and withdrawing the spare before holding work back. */
    const waitsWithoutSpare = (tried: Set<string>, ...work: Parameters<typeof waitsFor>) =>
      Effect.gen(function* () {
        let withdrew = false

        while (true) {
          const reason = yield* waitsFor(...work)

          if (
            reason === undefined ||
            reason === 'claimed work waits for memory before it' ||
            (reason !== 'the host is under memory pressure' && (yield* isTakenByOthers(work[0])))
          )
            return reason

          if ((yield* pauseIdle(tried)) !== undefined) continue

          if (!withdrew && (yield* withdrawSpare)) {
            withdrew = true
            continue
          }

          return reason
        }
      })

    return {
      /** What Kitman expects work without a claim to need; undefined while it does not say. */
      expectedMemoryMib: asked,
      /**
       * Sends a claim with the memory there is for what it may bring, one claim at a time, and keeps what it
       * answers. Work is held back only once the spare is gone too.
       */
      claiming: <E, R>(
        { pool, idempotencyKey, heldOnly }: Asker,
        claim: (limit: { readonly freeMemoryMib?: number }) => Effect.Effect<AskedClaim, E, R>
      ) =>
        (heldOnly === true
          ? Effect.tap(claim({}), ({ answer }) => leased(answer))
          : inTurn(
              idempotencyKey,
              Effect.gen(function* () {
                const ask = Effect.gen(function* () {
                  const freeMemoryMib = (yield* isBehind(pool)) ? 0 : yield* limitFor(idempotencyKey)
                  const now = yield* Clock.currentTimeMillis
                  unanswered.set(idempotencyKey, unanswered.get(idempotencyKey) ?? now)
                  const asked = yield* claim(freeMemoryMib === undefined ? {} : { freeMemoryMib })
                  yield* leased(asked.answer)

                  return asked
                })

                const first = yield* ask
                let asked = first
                let isFreed = false
                let withdrew = false
                const tried = new Set<string>()

                while (asked.answer.heldBack !== undefined && asked.answer.workUnit === undefined) {
                  if ((yield* pauseIdle(tried)) !== undefined) {
                    isFreed = true
                    asked = yield* ask
                    continue
                  }

                  if (!withdrew && (yield* withdrawSpare)) {
                    withdrew = true
                    isFreed = true
                    asked = yield* ask
                    continue
                  }

                  break
                }

                if (asked.answer.heldBack !== undefined && asked.answer.workUnit !== undefined)
                  isFreed = (yield* pauseIdle(tried)) !== undefined || (yield* withdrawSpare)

                yield* holds(pool, asked)

                if (isFreed && asked === first) yield* options.claimAgain

                return asked
              }).pipe(Effect.ensuring(Effect.sync(() => unanswered.delete(idempotencyKey))))
            )
        ).pipe(Effect.map(({ answer }) => answer)),
      /** The work of `workUnitId` runs outside any Environment, as Kitman cannot always tell before it is claimed. */
      startsNone: (workUnitId: string) =>
        Effect.suspend(() => {
          const leases = [...claimed].filter(([, { key }]) => key === workUnitId)

          for (const [leaseId] of leases) claimed.delete(leaseId)

          return leases.length > 0 ? roomChanged : Effect.void
        }),
      /** The work leased under `leaseId` is over, and its Environment with it. */
      finished: (leaseId: string) => Effect.suspend(() => (claimed.delete(leaseId) ? roomChanged : Effect.void)),
      /**
       * Waits until an Environment for `work` fits, and counts what it is expected to need until the scope closes. A
       * preparation also waits while a claim is held back. Work whose claim was given room needs only what it is given
       * beyond that, and starts whatever is free once all other work waits too.
       */
      reserve: ({ kind, memoryMib: given, isResume, ...work }: ReservedWork) =>
        Effect.gen(function* () {
          const { workUnitId } = work

          const ofClaim = [...claimed.values()].flatMap(({ key, memoryMib }) =>
            workUnitId !== undefined && key === workUnitId ? [memoryMib] : []
          )

          const claimedMib = ofClaim.length === 0 ? undefined : Math.max(...ofClaim)

          if (isResume !== true && claimedMib !== undefined && (given === undefined || given <= claimedMib)) return
          reservations += 1
          const reservation = `reservation ${reservations}`

          yield* Effect.addFinalizer(() =>
            Effect.suspend(() => {
              waiting.delete(reservation)

              return unclaimed.delete(reservation) ? roomChanged : Effect.void
            })
          )

          const memoryMib =
            isResume === true && given !== undefined
              ? given
              : isResume !== true && claimedMib !== undefined && given !== undefined
                ? given - claimedMib
                : Math.max(
                    (yield* asked({ kind }, work.repoBindingId)) ?? defaultSizeOf({ kind }).memoryMib,
                    given ?? 0
                  )

          let logged = false

          const reserved = Effect.gen(function* () {
            const hasClaim = isResume !== true && claimedMib !== undefined
            const excludingKey = isResume === true ? workUnitId : undefined
            const tried = new Set<string>()

            if (hasClaim) waiting.set(reservation, workUnitId)
            const reason = yield* waitsWithoutSpare(tried, reservation, kind, memoryMib, hasClaim, excludingKey)

            if (reason !== undefined) {
              if (!hasClaim) waiting.set(reservation, undefined)

              if (!logged) yield* Effect.logInfo('environment_waits_for_memory', { kind, ...work, reason })
              logged = true

              return false
            }

            waiting.delete(reservation)
            unclaimed.set(reservation, {
              key: servedKey({ kind, ...work }),
              memoryMib,
              ...(isResume === true ? { resuming: true as const } : undefined)
            })

            return true
          })

          while (true) {
            const next = changed

            if (yield* inTurn(reservation, reserved)) return
            yield* Effect.timeoutOption(Deferred.await(next), roomRecheck)
          }
        }),
      /** Whether nothing waits for memory and there is enough for a spare beside what is kept free. */
      fitsSpare: inTurn(
        'spare',
        Effect.gen(function* () {
          const { memorySaturated, memoryThrottled } = options.pressure()

          if (memorySaturated || memoryThrottled === true) return false

          if (waiting.size > 0 || (yield* heldNow).length > 0 || (yield* isTakenByOthers('spare'))) return false

          return (yield* measure()).freeMemoryMib >= spareMemoryMib
        })
      ),
      /** What is held back, what it needs and what is free, for the Runner's heartbeat. */
      problems: Effect.map(heldNow, ([first]): readonly RunnerProblemReport[] => {
        if (first === undefined) return []
        const held = first.work
        const what = held.step === undefined ? 'The program' : `Step "${held.step.slice(0, 80)}"`
        const needs = inGib(held.neededMemoryMib)
        const free = inGib(held.freeMemoryMib)

        return [
          {
            code: 'memory_short',
            message: `${what} of Run ${held.runId} is first in line and is expected to need ${needs} of memory, and ${free} is free for it; until it fits, the Runner starts no work that needs an Environment.`,
            fix: 'Wait for running work to finish, or free memory on the host.',
            reading: `${needs} needed, ${free} free`
          }
        ]
      })
    }
  })
