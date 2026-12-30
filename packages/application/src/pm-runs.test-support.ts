import { expect } from '@effect/vitest'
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

const beatMillis = 10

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

/**
 * The processor time this thread has used, which stands still while it waits for a processor. That of the process also
 * counts what collects garbage and compiles beside it.
 */
export const processorMillis = () => {
  const { user, system } = process.threadCpuUsage()

  return (user + system) / 1_000
}

const names = (count: number) =>
  Array.from({ length: 1_200 }, (_, index) => `step_${index % count}/name:${(index * 7) % (5 * count)}:1`)

/** The processor time this machine takes now for a fixed piece of work like the reading's: aligning two lists of names. */
export const referenceMillis = () => {
  const [journal, outline] = [names(37), names(41)]

  const align = () => {
    const start = processorMillis()
    let row = Array.from({ length: outline.length + 1 }, () => 0)

    for (const name of [...journal, ...journal]) {
      const next = [0]

      for (const [at, placed] of outline.entries())
        next.push(name === placed ? (row[at] ?? 0) + 1 : Math.max(row[at + 1] ?? 0, next[at] ?? 0))
      row = next
    }

    expect(row).toHaveLength(outline.length + 1)

    return processorMillis() - start
  }

  // The first ones also compile it, and any may be held up by something else.
  return Math.min(...Array.from({ length: 5 }, align))
}

/**
 * The longest a read of PM Runs may keep the main thread from anything else, in `referenceMillis`: under half a second on
 * a machine that takes 60 ms for that, where Docker's health check waits 3 seconds for `/v1/health`. The reads take up to
 * 2.5, also on crowded processors, and 13 to 230 without the turns of `takingTurns`.
 */
export const heldUpLimit = 7

/**
 * Runs `work`, and the longest that it kept the main thread from anything else in one go, such as answering
 * `/v1/health`, in `referenceMillis`: the same on a slow machine as on a fast one. Only what it computed counts, as on a
 * busy machine a beat is also late when other processes had the processor.
 */
export const heldUpDuring = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const before = referenceMillis()
    let longest = 0
    let last = yield* Clock.currentTimeMillis
    let used = processorMillis()

    const beat = Effect.map(Clock.currentTimeMillis, now => {
      const usedNow = processorMillis()
      longest = Math.max(longest, Math.min(now - last - beatMillis, usedNow - used))
      last = now
      used = usedNow
    })

    const beating = yield* Effect.forkChild(Effect.forever(Effect.andThen(Effect.sleep(beatMillis), beat)))
    const result = yield* work

    // A stall right before `work` ended has let no beat through yet.
    yield* beat
    yield* Fiber.interrupt(beating)

    const heldUp = (2 * longest) / (before + referenceMillis())
    // Vitest hides what a passing test logs, and only this shows in CI how near the limit it is.
    process.stderr.write(`main thread held up: ${heldUp.toFixed(2)} (${Math.round(longest)} ms)\n`)

    return { result, heldUp }
  })
