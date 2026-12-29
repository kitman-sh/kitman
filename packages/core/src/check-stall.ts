import * as Duration from 'effect/Duration'
import * as Schema from 'effect/Schema'
import { Timestamp } from './common'

/** A check a verification's Runner ended as it made no progress. */
export const CheckStall = Schema.Struct({
  check: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  /** How long it went with no output and no CPU time. */
  silentMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The verification's try it stalled on, from 1. */
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  stalledAt: Timestamp
})

export type CheckStall = typeof CheckStall.Type

export const RunCheckStall = Schema.Struct({ step: Schema.String, ...CheckStall.fields })

export type RunCheckStall = typeof RunCheckStall.Type

const silenceWords = (silentMs: number) => Duration.format(Duration.seconds(Math.max(1, Math.round(silentMs / 1000))))

export const checkStallWords = ({ step, check, silentMs, attempt }: Omit<RunCheckStall, 'stalledAt'>) =>
  `${step} ${check}: ended as stalled on try ${attempt}, after ${silenceWords(silentMs)} with no output and no CPU time`
