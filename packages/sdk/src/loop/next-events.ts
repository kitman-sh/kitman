import { unsupportedEventType, UnsupportedEventType } from '@kitman/core/event-reads'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { Activity, DurableDeferred } from 'effect/workflow'
import { nextEventsDeferredName, ReadEventsStep, type EventBatch, type RecordedEvent } from './activities'
import { LoopEvent, namedActivity, StepFailed, takeStep, WaitTimedOut } from './steps'

export { UnsupportedEventType }

/** Settled, carrying nothing of it, by the first matching Event its reader may see recorded while a `nextEvents` waits, or failed when its `until` passes. */
export const nextEventsDeferred = (step: string) =>
  DurableDeferred.make(nextEventsDeferredName(step), { success: LoopEvent, error: WaitTimedOut })

export type NextEvents = {
  /** Registered Event types only, such as `task.state_changed`, `run.failed` or `run.question_asked`; any other is refused with `UnsupportedEventType`. */
  readonly types: readonly string[]
  readonly correlate?: {
    readonly missionId?: string
    readonly visionId?: string
    readonly parentRunId?: string
    /** The Runs a Run started with `startRun`, by the starter's id. */
    readonly startedByRunId?: string
    /** One Run, by its id. */
    readonly runId?: string
  }
  /** The cursor the last read returned; 0 reads from the Workspace's first Event. */
  readonly after: number
  /** An ISO time: with nothing to read, the Step waits for the next matching Event until it, then returns none. */
  readonly until?: string
  readonly max?: number
  /** With it, a steer queued for the Run's next agent Step ends the wait too, and the read says `steered`. */
  readonly steered?: true
}

export type EventsRead = {
  readonly events: readonly RecordedEvent[]
  readonly cursor: number
  /** Asked for with `steered`: a steer waits for the Run's next agent Step, which reads it. */
  readonly steered?: true
}

/** What a steer settles a wait with. */
const steeredEvent = 'run.steered'

/**
 * The journal name of a read's `part`, after its wait is woken when `again`. Only the first part of the first read
 * is named `next_events/<step>`; the others' own prefixes keep them apart from every other Step's, whatever its name.
 */
const readJournalName = (step: string, again: boolean, part: number) =>
  part === 0
    ? again
      ? `next_events_again/${step}`
      : ReadEventsStep.journalName(step)
    : `${again ? 'next_events_again_more' : 'next_events_more'}/${step}/${part}`

/**
 * Reads, in order, the Events of `types` matching `correlate` recorded after `after` that the Run's Delivery Owner may
 * see, at most `max`. With none, it waits as a Durable Wait until one is recorded or `until` passes, then returns
 * what it reads, empty when `until` passed. Pass the returned `cursor` to the next read: none recorded in between, while
 * other Steps ran or the Run was paused, is missed. With `steered`, a queued steer returns the read at once.
 */
export const nextEvents = (name: string, read: NextEvents) =>
  takeStep(name, ReadEventsStep.kind, ReadEventsStep.capability, step =>
    Effect.gen(function* () {
      const unsupported = unsupportedEventType(read.types)

      if (unsupported !== undefined) return yield* new UnsupportedEventType({ eventType: unsupported })

      const reader = yield* ReadEventsStep.service

      const request = {
        types: [...read.types],
        after: read.after,
        ...(read.correlate === undefined ? undefined : { correlate: read.correlate }),
        ...(read.until === undefined ? undefined : { until: read.until }),
        ...(read.steered === true ? { steered: true } : undefined)
      }

      const readNamed = (
        journalName: string,
        after: number,
        wait: boolean,
        max: number | undefined,
        through: number | undefined
      ) =>
        namedActivity(
          Activity.make({
            name: journalName,
            success: Schema.toType(ReadEventsStep.result),
            error: StepFailed,
            execute: reader.run(
              {
                ...request,
                after,
                ...(max === undefined ? undefined : { max }),
                ...(through === undefined ? undefined : { through }),
                ...(wait ? { wait } : undefined)
              },
              step
            )
          })
        )

      /** Reads on, each part its own journal entry, while a part stops at its byte budget short of `max`. */
      const readAll = (again: boolean, after: number, wait: boolean) =>
        Effect.gen(function* () {
          const first = yield* readNamed(readJournalName(step, again, 0), after, wait, read.max, undefined)
          const events: RecordedEvent[] = [...first.events]
          let last: EventBatch = first

          for (let part = 1; last.more === true && (read.max === undefined || events.length < read.max); part++) {
            last = yield* readNamed(
              readJournalName(step, again, part),
              last.cursor,
              false,
              read.max === undefined ? undefined : read.max - events.length,
              last.through
            )
            events.push(...last.events)
          }

          return {
            waiting: first.waiting === true,
            read: {
              events,
              cursor: last.cursor,
              ...(first.steered === true ? { steered: true } : undefined)
            } satisfies EventsRead
          }
        })

      const first = yield* readAll(false, read.after, true)

      if (!first.waiting) return first.read

      const woken = yield* DurableDeferred.await(nextEventsDeferred(step)).pipe(
        Effect.asSome,
        Effect.catchTag('WaitTimedOut', () => Effect.succeedNone)
      )

      if (Option.isNone(woken)) return first.read

      const again = (yield* readAll(true, first.read.cursor, false)).read

      return woken.value.type === steeredEvent ? { ...again, steered: true as const } : again
    })
  )
