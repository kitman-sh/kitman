import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from 'effect/workflow'
import { keepingKept, lettingGoLost, scopedClaims } from './claims'
import {
  FirstBranches,
  FirstEntry,
  forgetOne,
  LoopHost,
  LoopRun,
  namedActivity,
  ScriptedToLose,
  StepFailed,
  takeStep,
  TakenClaim,
  type FirstBranch,
  type StoppedLaunch
} from './steps'
import { isUnfinished, journalLoss, ParkSinks, type ParkSink } from './unfinished'

/** The Effects a `first` waits on, by the name its result is tagged with. */
export type FirstEntries = { readonly [entry: string]: Effect.Effect<unknown, unknown, unknown> }

/** The entry of a `first` that settled first, tagged with its name, and its result. */
export type FirstSettled<Entries extends FirstEntries> = {
  readonly [Entry in keyof Entries & string]: {
    readonly _tag: Entry
    readonly value: Effect.Success<Entries[Entry]>
  }
}[keyof Entries & string]

/** What a losing entry had taken, which a replay takes again without running it. */
const Taken = Schema.Struct({
  entry: Schema.String,
  names: Schema.Array(Schema.String),
  visits: Schema.Array(Schema.String),
  launches: Schema.Array(Schema.Struct({ step: Schema.String, deferredName: Schema.String })),
  /** The claims of its Steps that their end would let go, which go once it is stopped. */
  claims: Schema.optional(Schema.Array(TakenClaim))
})

type Taken = typeof Taken.Type

const FirstRecord = Schema.Struct({ winner: Schema.String, stopped: Schema.Array(Taken), kept: Schema.Array(Taken) })

type FirstRecord = typeof FirstRecord.Type

/** The journal entry naming which entry of a `first` won, and what its losers had launched. */
export const firstDeferred = (step: string) =>
  DurableDeferred.make(`first/${step}`, { success: FirstRecord, error: StepFailed })

const claimsOf = (entries: readonly Taken[]) => entries.flatMap(taken => taken.claims ?? [])

const stopLosers = (step: string, record: FirstRecord) => {
  const launches = record.stopped.flatMap(taken => taken.launches)

  return launches.length === 0 ? Effect.void : stopLaunches(step, launches)
}

const stopLaunches = (step: string, launches: readonly StoppedLaunch[]) =>
  namedActivity(
    Activity.make({
      name: `stop/${step}`,
      error: StepFailed,
      execute: Effect.flatMap(LoopHost, host => host.stopLaunches({ step, launches }))
    })
  )

/** Why an entry parked on a durable wait, or was interrupted, which settles nothing. */
const parkedCause = (exit: Exit.Exit<unknown, unknown>, parked: boolean) =>
  Exit.isFailure(exit) && isUnfinished(exit, parked)
    ? Cause.fromReasons<never>(exit.cause.reasons.filter(Cause.isInterruptReason))
    : undefined

/**
 * The engine for a losing entry run after its `first` has a winner: it replays what the journal holds and parks at
 * anything new, so the entry launches, posts and schedules nothing.
 */
const holdingEngine = (
  engine: WorkflowEngine.WorkflowEngine['Service'],
  instance: WorkflowEngine.WorkflowInstance['Service']
): WorkflowEngine.WorkflowEngine['Service'] => ({
  ...engine,
  activityExecute: (activity, attempt) =>
    engine.activityExecute(
      Object.create(activity, {
        executeEncoded: {
          value: Effect.flatMap(Effect.service(WorkflowEngine.WorkflowInstance), Workflow.suspend)
        }
      }),
      attempt
    ),
  deferredDone: () => Workflow.suspend(instance),
  scheduleClock: () => Effect.void
})

/** An entry's name and what it settled with. */
type Settled = { readonly _tag: string; readonly value: unknown }

/**
 * Waits for whichever entry settles first, with its result or its typed failure, and gives it tagged with the entry's
 * name, as `{ _tag: 'approved', value }`. The winner is journaled, so a replay runs only it again. The rest are stopped:
 * a wait or a queued claim is dropped, a Question withdrawn, and a Child Run, an agent Step or a verification canceled.
 * An entry named in `keep` is left running, and the Loop may await it later by asking for the same Step again.
 */
export const first = <const Entries extends FirstEntries>(
  name: string,
  entries: Entries,
  options?: { readonly keep?: readonly (keyof Entries & string)[] }
) =>
  Effect.map(
    racing(
      name,
      // SAFETY: each entry fails with and needs no more than the unions `Effect.Error` and `Effect.Services` read from all of them.
      entries as {
        readonly [entry: string]: Effect.Effect<
          unknown,
          Effect.Error<Entries[keyof Entries]>,
          Effect.Services<Entries[keyof Entries]>
        >
      },
      options?.keep ?? []
    ),
    // SAFETY: `racing` tags each value with the name of the entry that settled with it.
    settled => settled as FirstSettled<Entries>
  )

/**
 * Runs each entry in turn until it settles or waits, so each takes the same Step names and visits in every execution,
 * and notes everything it launched or reached to launch. The first to settle wins; a losing entry run after it replays
 * only what the journal holds, unless it is kept.
 */
const racing = <E, R>(
  name: string,
  entries: { readonly [entry: string]: Effect.Effect<unknown, E, R> },
  keep: readonly string[]
) =>
  takeStep(name, 'first', undefined, step =>
    Effect.gen(function* () {
      const run = yield* LoopRun
      const keys = Object.keys(entries)
      const kept = new Set(keep)
      const unknownKept = keep.find(entry => !keys.includes(entry))

      if (keys.length === 0) return yield* new StepFailed({ step, reason: '`first` needs at least one entry' })

      if (unknownKept !== undefined)
        return yield* new StepFailed({ step, reason: `\`keep\` names "${unknownKept}", which is not an entry` })
      const deferred = firstDeferred(step)
      const engine = yield* WorkflowEngine.WorkflowEngine
      const instance = yield* WorkflowEngine.WorkflowInstance
      const recorded = yield* Effect.provideService(engine.deferredResult(deferred), ParkSinks, [])
      const outer = yield* FirstBranches

      const outerEntry = yield* FirstEntry

      const entryNamed = (entry: string) =>
        (entries[entry] ?? Effect.die(`\`first\` has no entry "${entry}"`)).pipe(
          Effect.provideService(FirstEntry, JSON.stringify([outerEntry, step, entry]))
        )

      const settled = (entry: string, exit: Exit.Exit<unknown, E>) =>
        Effect.map(exit, (value): Settled => ({ _tag: entry, value }))

      if (Option.isSome(recorded) && Exit.isFailure(recorded.value)) return yield* recorded.value

      if (Option.isSome(recorded) && Exit.isSuccess(recorded.value)) {
        yield* stopLosers(step, recorded.value.value)

        return yield* replayed(run, outer, recorded.value.value, keys, entry =>
          Effect.flatMap(Effect.exit(entryNamed(entry)), exit => settled(entry, exit))
        )
      }

      const scriptedWinner = run.scriptedFirst?.winner(step)

      if (scriptedWinner !== undefined && !keys.includes(scriptedWinner))
        return yield* new StepFailed({
          step,
          reason: `the script names "${scriptedWinner}" to win, which is not an entry`
        })
      const holding = run.scriptedFirst?.holding

      const branches = keys.map(entry => {
        const taken: FirstBranch = { names: [], claims: [], visits: [], launches: [] }
        const sink: ParkSink = { parked: false }

        return { entry, taken, sink, claims: new Array<TakenClaim>() }
      })

      const sinks = yield* ParkSinks

      let winnerExit: Exit.Exit<unknown, E> | undefined

      const record = yield* DurableDeferred.into(
        Effect.gen(function* () {
          let winner: { readonly entry: string; readonly exit: Exit.Exit<unknown, E> } | undefined
          let parked: Cause.Cause<never> | undefined

          for (const branch of branches) {
            const entry = entryNamed(branch.entry).pipe(
              Effect.provideService(FirstBranches, [...outer, branch.taken]),
              Effect.provideService(ParkSinks, [...sinks, branch.sink])
            )

            const scriptedToLose =
              scriptedWinner !== undefined && scriptedWinner !== branch.entry && holding !== undefined

            const held = scriptedWinner === undefined && winner !== undefined && !kept.has(branch.entry)

            const running = scriptedToLose
              ? entry.pipe(Effect.provideService(LoopHost, holding), Effect.provideService(ScriptedToLose, true))
              : held
                ? entry.pipe(
                    Effect.provideService(WorkflowEngine.WorkflowEngine, holdingEngine(engine, instance)),
                    Effect.provideService(ScriptedToLose, true)
                  )
                : entry

            // Its own fiber, since parking on a durable wait interrupts the fiber that waits.
            const exit = yield* Effect.flatMap(Effect.forkChild(running), Fiber.await)
            const lost = Exit.isFailure(exit) ? journalLoss(exit.cause) : undefined

            if (lost !== undefined) return yield* Effect.die(lost)
            const parks = parkedCause(exit, branch.sink.parked)

            branch.claims.push(...scopedClaims(run, branch.taken.claims))

            if (parks !== undefined) parked ??= parks
            else if (scriptedToLose && Exit.isFailure(exit))
              return yield* Effect.die(
                `the script names "${scriptedWinner}" to win \`first\` "${step}", but "${branch.entry}" fails without a launch, so a live Run gives its failure: ${Cause.pretty(exit.cause)}`
              )
            // An entry a test scripted to lose never settles, as its launches never do.
            else if (!scriptedToLose) winner ??= { entry: branch.entry, exit }
          }

          if (winner === undefined) return yield* Effect.failCause(parked ?? Cause.interrupt())

          const taken = (keeping: boolean) =>
            branches
              .filter(branch => branch.entry !== winner.entry && kept.has(branch.entry) === keeping)
              .map(branch => ({ entry: branch.entry, ...branch.taken, claims: branch.claims }))

          winnerExit = winner.exit

          return { winner: winner.entry, stopped: taken(false), kept: taken(true) }
        }),
        deferred
      )

      // After the winner is journaled: stopping one can settle it, which must not change who won on replay.
      yield* stopLosers(step, record)
      yield* lettingGoLost(claimsOf(record.stopped))

      for (const taken of record.kept) {
        releaseKept(run, outer, taken)
        keepingKept(run, taken.claims ?? [])
      }

      if (scriptedWinner !== undefined)
        yield* run.scriptedFirst?.settleKept(record.kept.flatMap(taken => taken.launches)) ?? Effect.void

      return yield* winnerExit === undefined
        ? Effect.flatMap(Effect.exit(entryNamed(record.winner)), exit => settled(record.winner, exit))
        : settled(record.winner, winnerExit)
    })
  )

/** Lets a kept entry's Steps be asked for again, so asking awaits the same launch; what it launched stays noted. */
const releaseKept = (run: LoopRun['Service'], outer: readonly FirstBranch[], taken: Taken) => {
  for (const name of taken.names) {
    run.names.delete(name)

    for (const branch of outer) forgetOne(branch.names, name)
  }

  for (const visit of taken.visits) {
    const count = (run.visitCounts.get(visit) ?? 1) - 1

    if (count === 0) run.visitCounts.delete(visit)
    else run.visitCounts.set(visit, count)

    for (const branch of outer) forgetOne(branch.visits, visit)
  }
}

/** Takes what a losing entry had taken, here and in each `first` this one runs inside. */
const retake = (run: LoopRun['Service'], outer: readonly FirstBranch[], taken: Taken) => {
  for (const name of taken.names) run.names.add(name)

  for (const visit of taken.visits) run.visitCounts.set(visit, (run.visitCounts.get(visit) ?? 0) + 1)

  for (const branch of outer) {
    branch.names.push(...taken.names)
    branch.claims.push(...(taken.claims ?? []))
    branch.visits.push(...taken.visits)
    branch.launches.push(...taken.launches)
  }
}

/**
 * Takes what the losing entries had taken, in entry order around the winner, and runs only the winner again. A kept
 * entry's Steps are let go again once the winner has run, as the live Run let them go, and what the stopped ones
 * claimed is let go again.
 */
const replayed = <A, E, R>(
  run: LoopRun['Service'],
  outer: readonly FirstBranch[],
  record: FirstRecord,
  keys: readonly string[],
  winner: (entry: string) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const at = keys.indexOf(record.winner)
    const before = (taken: Taken) => keys.indexOf(taken.entry) < at
    const keptBefore = record.kept.filter(before)

    for (const taken of [...record.stopped, ...keptBefore].filter(before)) retake(run, outer, taken)
    const result = yield* Effect.exit(winner(record.winner))

    for (const taken of keptBefore) releaseKept(run, outer, taken)

    for (const taken of record.stopped.filter(taken => !before(taken))) retake(run, outer, taken)

    for (const taken of record.kept.filter(taken => !before(taken)))
      for (const branch of outer) {
        branch.claims.push(...(taken.claims ?? []))
        branch.launches.push(...taken.launches)
      }

    yield* lettingGoLost(claimsOf(record.stopped))

    return yield* result
  })
