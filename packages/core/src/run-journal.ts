import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { QuestionClosedReason } from './loop'
import { StepTime } from './step-time'

/** The largest encoded journal entry Kitman stores; larger content belongs in a Run artifact. */
export const journalEntryMaxBytes = 256 * 1024

/** A journal entry: an Exit whose values are already JSON-encoded by their own schemas. */
const JournalExit = Schema.toCodecJson(Schema.Exit(Schema.Json, Schema.Json, Schema.Defect()))

export const encodeJournalExit = (exit: Exit.Exit<unknown, unknown>) =>
  Schema.encodeUnknownEffect(JournalExit)(Exit.map(exit, value => value ?? null))

export const decodeJournalExit = Schema.decodeUnknownEffect(JournalExit)

/** How a deferred resolved by Kitman (an answer, a fired clock) is written to the journal. */
export const journalSuccess = (value: Schema.Json) => Effect.runSync(encodeJournalExit(Exit.succeed(value)))

/** The SDK's Step failure as the journal holds it, for a Step Kitman fails on a program's behalf. */
export const JournalStepFailed = Schema.TaggedStruct('StepFailed', {
  step: Schema.String,
  reason: Schema.String,
  code: Schema.optionalKey(Schema.String),
  time: Schema.optionalKey(StepTime)
})

/** Kitman's code for a forge ask it could not confirm, which its next ask looks up before making again. */
export const effectUnconfirmed = 'effect_unconfirmed'

/** The SDK's refusal of an agent's Output as the journal holds it. */
export const JournalOutputInvalid = Schema.TaggedStruct('OutputInvalid', {
  step: Schema.String,
  message: Schema.String
})

/** The SDK's Child Run failure as the journal holds it. */
export const JournalChildFailed = Schema.TaggedStruct('ChildFailed', {
  step: Schema.String,
  loop: Schema.String,
  reason: Schema.String,
  /** The Child Run that failed, when one was admitted. */
  runId: Schema.optionalKey(Schema.String)
})

const retriedSuffix = /\/retry:[^/]+$/

/**
 * The Step of the Run a person starts by retrying `runId`, a failed Child Run of `step`: its parent awaits it as
 * `call/<step>/retry:<runId>`, where a retry of a retry keeps the first Child Run's Step.
 */
export const retriedChildStep = (step: string, runId: string) => `${step.replace(retriedSuffix, '')}/retry:${runId}`

/**
 * The Activity a `call` made with `followsRetries` journals before it starts its Child Run of `step`: from then on Kitman
 * admits a retry a person starts of that Child Run, or of a retry of it, as the Run's Child Run.
 */
export const retriesFollowed = (step: string) => `retries/${step.replace(retriedSuffix, '')}`

/** Whether `deferredName` is where a Run awaits a retry with `childRetried`. */
export const awaitsRetry = (deferredName: string) =>
  deferredName.startsWith('call/') && retriedSuffix.test(deferredName)

/** The SDK's `waitFor` timeout as the journal holds it. */
export const JournalWaitTimedOut = Schema.TaggedStruct('WaitTimedOut', { step: Schema.String, event: Schema.String })

/** The SDK's QuestionClosed failure as the journal holds it, when a Question closes before it is answered. */
export const JournalQuestionClosed = Schema.TaggedStruct('QuestionClosed', {
  step: Schema.String,
  closedBecause: QuestionClosedReason
})

/** A deferred Kitman fails, with the deferred's error already encoded as JSON. */
export const journalFailure = (error: Schema.Json) => Effect.runSync(encodeJournalExit(Exit.fail(error)))

export const journalEntryBytes = (entry: Schema.Json) => new TextEncoder().encode(JSON.stringify(entry)).byteLength
