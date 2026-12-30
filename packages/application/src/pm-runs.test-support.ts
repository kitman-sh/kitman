import { journalSuccess } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { readOutlines } from '@kitman-sh/sdk/build'
import type { ActionEntry } from '@kitman-sh/sdk/loop'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { fileURLToPath } from 'node:url'

/** Twice the 158 Activities of the largest PM Run that stopped the API (KIT-1586), as a PM Run keeps growing. */
export const journalSize = 316

/** With this many characters a page, each journal below holds the 8 MB that Run's did. */
const eventPage = journalSuccess({ events: [{ sequence: 1, data: 'x'.repeat(64_000) }], cursor: 1 })

const done = journalSuccess({})

/** What Docker's health check waits for `/v1/health`. */
export const healthLimitMillis = 3_000

const beatMillis = 10

/** A beat this late was held up by work on the main thread, not by a busy machine. */
const stalledMillis = 100

const rounds = Array.from({ length: journalSize }, (_, index) => index + 1)

const eventReads = (round: number) => [`next_events/events:${round}`, `next_events_again/events:${round}`]

/** The Vision's PM: it starts each Mission's Child Run, then takes one more Run its Runner's host stopped each round. */
export const visionPmJournal = [
  'list_missions/missions',
  ...Array.from({ length: 6 }, (_, index) => `mission:${index}`).flatMap(name => [
    `start_child/${name}`,
    `claim_mission_pm/claim:${name}`,
    `action/child_started:${name}`,
    `mission_catch_up/host_catch_up:${name}`
  ]),
  ...rounds.flatMap(round => [
    ...eventReads(round),
    `failure_standing/host_joining:run-${round}:1`,
    `action/host_joined:run-${round}:1`
  ])
].slice(0, journalSize)

/** A Mission's PM: each round it releases what is unblocked, and reads how the Mission stands after a Task moved. */
export const missionPmJournal = [
  'get_mission/mission',
  'mission_catch_up/catch_up',
  'mission_standing/standing:start',
  ...rounds.flatMap(round => [
    `release_backlog/release:${round}`,
    ...eventReads(round),
    `get_mission/mission:${round}`,
    `mission_standing/standing:${round}:task.state_changed`
  ])
].slice(0, journalSize)

/**
 * The journal of the Mission's PM that stopped the API on 2026-12-26 (KIT-1513), as long as it was then. That PM had
 * moved from Kit to Kit since it started, so its journal holds Steps of theirs its Loop's outline places nowhere.
 */
export const movedMissionPmJournal = [
  'get_mission/mission',
  'mission_catch_up/catch_up',
  ...Array.from({ length: 381 }, (_, index) => index + 1).flatMap(round => [
    `action/event:${round}`,
    `action/loop_moved:${round}`,
    `get_mission/mission:${round}`,
    `open_question/ask_partial:run-${round}:1`,
    `action/asked_partial:run-${round}:1`,
    `failure_standing/standing_partial:run-${round}:1`,
    `recover_run/recover:run-${round}:1`
  ])
].slice(0, 381)

export const recordedAt = (index: number) => toDate(Date.parse('2026-12-27T10:00:00Z') + index * 60_000)

/** The journal of a PM Run as Postgres keeps it; each action is about `subject`. */
export const journalRows = (runId: string, journal: readonly string[], subject: ActionEntry['subject']) =>
  journal.map((name, index) => {
    const createdAt = recordedAt(index)

    const exitOf = () => {
      if (name.startsWith('next_events')) return eventPage

      return name.startsWith('action/')
        ? journalSuccess({
            v: 1,
            at: createdAt.toISOString(),
            kind: 'host_joined',
            subject,
            reason: 'Its host stopped'
          })
        : done
    }

    return { runId, name, attempt: 1, exitJson: exitOf(), createdAt }
  })

/** The outlines the PM Loops are built with. */
export const kitOutlines = readOutlines(fileURLToPath(new URL('../../../kits/software-engineering', import.meta.url)))

/** The processor time this process has used, which stands still while it waits for a processor. */
export const processorMillis = () => {
  const { user, system } = process.cpuUsage()

  return (user + system) / 1_000
}

/**
 * Runs `work`, and how long in all it kept the main thread from anything else, such as answering `/v1/health`. Only what
 * it computed counts: on a busy machine a beat is also late as other processes had the processor.
 */
export const blockedMillisDuring = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let blocked = 0
    let last = yield* Clock.currentTimeMillis
    let used = processorMillis()

    const beat = Effect.map(Clock.currentTimeMillis, now => {
      const usedNow = processorMillis()
      const late = Math.min(now - last - beatMillis, usedNow - used)

      if (late > stalledMillis) blocked += late
      last = now
      used = usedNow
    })

    const beating = yield* Effect.forkChild(Effect.forever(Effect.andThen(Effect.sleep(beatMillis), beat)))
    const result = yield* work

    // A stall right before `work` ended has let no beat through yet.
    yield* beat
    yield* Fiber.interrupt(beating)

    return { result, blocked }
  })
