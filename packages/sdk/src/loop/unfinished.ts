import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Exit from 'effect/Exit'

/** The control plane refused a journal write, so this replica no longer owns the Run and must report nothing. */
export class JournalWriteFailed extends Data.TaggedError('JournalWriteFailed')<{ readonly cause: Error }> {
  override get message() {
    return `Journal write failed: ${this.cause.message}`
  }
}

/** The journal write the cause says the control plane refused. */
export const journalLoss = (cause: Cause.Cause<unknown>) =>
  cause.reasons.flatMap(reason =>
    Cause.isDieReason(reason) && reason.defect instanceof JournalWriteFailed ? [reason.defect] : []
  )[0]

/** A visit or `first` entry, told when something it runs parks on a durable wait in this lease. */
export type ParkSink = { parked: boolean }

/** Every visit and `first` entry the current fiber runs in. */
export const ParkSinks = Context.Reference<readonly ParkSink[]>('@kitman-sh/sdk/loop/ParkSinks', {
  defaultValue: () => []
})

/**
 * Whether an exit ends only this lease, so a replay may carry on: a refused write, an interrupt alone, or, when the
 * effect `parked`, a failure beside a parked arm's interrupt, which that arm may still win.
 */
export const isUnfinished = (exit: Exit.Exit<unknown, unknown>, parked = false) =>
  Exit.isFailure(exit) &&
  (journalLoss(exit.cause) !== undefined ||
    Cause.hasInterruptsOnly(exit.cause) ||
    (parked && Cause.hasInterrupts(exit.cause)))
