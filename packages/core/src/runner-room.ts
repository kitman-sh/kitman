import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import type { RoomBackend, RoomReason } from './room-plan'
import { RunnerRepository } from './runner-size'

const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** How many days room comparison records are kept. */
export const roomComparisonRetentionDays = 30

/** Default window returned by `runners.room` and `kitman runner room`. */
export const roomDefaultDays = 7

/** Maximum window allowed by `runners.room` and `kitman runner room`. */
export const roomMaxDays = 30

/**
 * How many times over a Runner's cores may be promised in the room comparison.
 * Per `docs/research/environments/cpu-share.md`, the processor may be promised more than once only where VM cgroup
 * weights could be written and read back, and once elsewhere. Until `room-weight` writes and verifies those weights,
 * this stays `1`.
 */
export const RoomProcessorFactor = 1

/** Copy explaining that this shadow comparison does not simulate downstream effects. */
export const runnerRoomNote = 'This comparison does not play on what would have followed from starting earlier.'

export const RoomReasonSchema = Schema.Literals(['memory', 'processor', 'model_usage'])

export const RoomBackendSchema = Schema.Literals(['vm', 'srt', 'docker', 'host'])

export const RunnerRoomItemKind = Schema.Literals([
  'agent',
  'verification',
  'program',
  'measure',
  'command',
  'after_merge',
  'preparation'
])

export type RunnerRoomItemKind = (typeof RunnerRoomItemKind)['Type']

export const RunnerRoomQuery = Schema.Struct({
  days: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: roomMaxDays }))
  )
})

export type RunnerRoomQuery = (typeof RunnerRoomQuery)['Type']

export const RunnerRoomItem = Schema.Struct({
  /** Work Unit id or unclaimed Environment id. */
  id: Id,
  kind: RunnerRoomItemKind,
  workUnitId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id),
  step: Schema.optionalKey(Schema.String),
  repository: Schema.optionalKey(RunnerRepository),
  backend: RoomBackendSchema,
  /** When `auto` would first have started it; absent if it has not been started by `auto` yet. */
  autoStartedAt: Schema.optionalKey(Timestamp),
  /** What it waited for until `auto` would have started it, or while waiting. */
  waitedFor: Schema.optionalKey(RoomReasonSchema),
  /** When the set numbers started it; absent if it has not started yet. */
  startedAt: Schema.optionalKey(Timestamp),
  /** Set when the set numbers started it and `auto` would have held it. */
  heldReason: Schema.optionalKey(RoomReasonSchema),
  /** `autoStartedAt - startedAt` in milliseconds: negative means `auto` would have started it earlier, positive later. */
  differenceMillis: Schema.optionalKey(Schema.Finite)
})

export type RunnerRoomItem = (typeof RunnerRoomItem)['Type']

export const RunnerRoomMemorySum = Schema.Struct({
  memoryMib: Amount,
  /** What the Runner might use at that moment; absent when not recorded. */
  mayUseMemoryMib: Schema.optionalKey(Amount),
  at: Schema.optionalKey(Timestamp)
})

export type RunnerRoomMemorySum = (typeof RunnerRoomMemorySum)['Type']

export const RunnerRoom = Schema.Struct({
  days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: roomMaxDays })),
  since: Timestamp,
  note: Schema.String,
  items: Schema.Array(RunnerRoomItem),
  /** Count of Work Units or unclaimed Environments the reader may not see (counted, not named). */
  hidden: Count,
  /** Median of `autoStartedAt - startedAt` in milliseconds across items with both times. */
  earlierOrLaterMedianMillis: Schema.optionalKey(Schema.Finite),
  /** Sum of `autoStartedAt - startedAt` in milliseconds across items with both times. */
  earlierOrLaterTotalMillis: Schema.optionalKey(Schema.Finite),
  /** Number of items the set numbers started that `auto` would have held. */
  heldCount: Count,
  /** Number of Environments whose real peak memory exceeded what was reserved. */
  usedMoreThanReserved: Count,
  /** Highest concurrent sum of expected memory beside what the Runner might use. */
  highestExpected: RunnerRoomMemorySum,
  /** Highest concurrent sum of real peak memory (excluding other backends) beside what the Runner might use. */
  highestReal: RunnerRoomMemorySum,
  /** Number of Work Units in another backend (not `vm`), counted in expected sum at default size and left out of real sum. */
  otherBackendCount: Count
})

export type RunnerRoom = (typeof RunnerRoom)['Type']

// Compile-time check that schema literals stay aligned with room-plan types.
const _checkReason: (typeof RoomReasonSchema)['Type'] extends RoomReason
  ? RoomReason extends (typeof RoomReasonSchema)['Type']
    ? true
    : never
  : never = true

const _checkBackend: (typeof RoomBackendSchema)['Type'] extends RoomBackend
  ? RoomBackend extends (typeof RoomBackendSchema)['Type']
    ? true
    : never
  : never = true

void _checkReason

void _checkBackend
