import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as SchemaIssue from 'effect/SchemaIssue'
import { BugHarnessKinds, BugRunId, BugStepKinds, type BugEvidence, KitmanVersion } from './bug-evidence'
import { kitmanErrorClasses } from './kitman-error-classes'
import {
  type AgentBugPayload,
  FeedbackKind,
  FeedbackStatus,
  FeedbackText,
  type PersonFeedbackPayload
} from './kitman-feedback'
import { credentialLines } from './redaction'
import { KitmanHosting } from './workspace'

/** ADR-0111: a self-hosted sender's own ids, reported and never verified. */
export const IntakeIdentifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{16,128}$/))

/** Any class a sender names; one outside the kitman_error_classes catalog is stored as unknown. */
const IntakeErrorClass = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

const IntakeFailure = Schema.Struct({
  runId: BugRunId,
  stepKind: Schema.Literals(BugStepKinds),
  harnessKind: Schema.Literals(BugHarnessKinds),
  errorClass: IntakeErrorClass
})

const IntakeEvidence = Schema.Struct({
  kitmanVersion: KitmanVersion,
  failures: Schema.Array(IntakeFailure).check(Schema.isMinLength(1), Schema.isMaxLength(20))
})

type IntakeEvidence = typeof IntakeEvidence.Type

/** What a forwarding control plane sends for a person's Feedback, exactly as that person previewed it. */
export const PersonFeedbackIntake = Schema.Struct({
  submissionId: IntakeIdentifier,
  senderKey: IntakeIdentifier,
  kind: FeedbackKind,
  text: FeedbackText,
  evidence: Schema.optionalKey(IntakeEvidence),
  kitmanVersion: KitmanVersion,
  hosting: KitmanHosting
})

export type PersonFeedbackIntake = typeof PersonFeedbackIntake.Type

/** What a forwarding control plane sends for an agent's bug: evidence only, never text. */
export const AgentBugIntake = Schema.Struct({
  submissionId: IntakeIdentifier,
  senderKey: IntakeIdentifier,
  evidence: IntakeEvidence,
  kitmanVersion: KitmanVersion,
  hosting: KitmanHosting
})

export type AgentBugIntake = typeof AgentBugIntake.Type

/** What a forwarding control plane sends for a bug a person sent as an agent prepared it: evidence only, as theirs. */
export const PersonBugIntake = Schema.Struct({
  submissionId: IntakeIdentifier,
  senderKey: IntakeIdentifier,
  kind: Schema.Literal('bug'),
  evidence: IntakeEvidence,
  kitmanVersion: KitmanVersion,
  hosting: KitmanHosting
})

export type PersonBugIntake = typeof PersonBugIntake.Type

export type FeedbackIntake = PersonFeedbackIntake | PersonBugIntake | AgentBugIntake

export const FeedbackIntakeReceipt = Schema.Struct({ receiptId: Schema.String, statusToken: Schema.String })

export type FeedbackIntakeReceipt = typeof FeedbackIntakeReceipt.Type

export const FeedbackIntakeStatus = Schema.Struct({
  status: FeedbackStatus,
  resolution: Schema.optionalKey(Schema.String),
  fixReleaseTag: Schema.optionalKey(Schema.String),
  /** Changes whenever what this receipt shows changes. */
  statusVersion: Schema.String
})

export type FeedbackIntakeStatus = typeof FeedbackIntakeStatus.Type

export const FeedbackIntakeStatusQuery = Schema.Struct({ after: Schema.optionalKey(Schema.String) })

export class FeedbackIntakeRefused extends Schema.TaggedError<FeedbackIntakeRefused>()('FeedbackIntakeRefused', {
  reason: Schema.Literals(['not_object', 'unknown_field', 'agent_text', 'invalid', 'credential']),
  field: Schema.String,
  lines: Schema.optionalKey(Schema.Array(Schema.Int))
}) {
  override get message() {
    switch (this.reason) {
      case 'not_object':
        return 'A Kitman Feedback intake is a JSON object'
      case 'unknown_field':
        return `Field ${this.field} is not part of a Kitman Feedback intake`
      case 'agent_text':
        return `Field ${this.field} is not allowed: an agent's bug carries evidence only, never text`
      case 'invalid':
        return `Field ${this.field} is missing or invalid`
      case 'credential':
        return `Field ${this.field} holds what looks like a credential on line ${(this.lines ?? []).join(', ')}; remove it before sending`
    }
  }
}

const hasField = (name: string) => Schema.is(Schema.Struct({ [name]: Schema.Unknown }))

const hasKind = hasField('kind')

const hasText = hasField('text')

const issueFormatter = SchemaIssue.makeFormatterStandardSchemaV1()

const fieldPath = (path: readonly PropertyKey[]) =>
  path.reduce<string>(
    (joined, key) =>
      Predicate.isNumber(key) ? `${joined}[${key}]` : joined === '' ? String(key) : `${joined}.${String(key)}`,
    ''
  )

/** The first field a decode refused, named by its path; an excess property is a field neither shape has. */
const refusalOf = (error: Schema.SchemaError) => {
  const [issue] = issueFormatter(error.issue).issues

  const field = fieldPath(
    (issue?.path ?? []).map(segment => (Predicate.isPropertyKey(segment) ? segment : segment.key))
  )

  if (field === '') return new FeedbackIntakeRefused({ reason: 'not_object', field })

  return new FeedbackIntakeRefused({
    reason: issue?.message === 'Expected no excess property' ? 'unknown_field' : 'invalid',
    field
  })
}

const isCatalogued = Schema.is(Schema.Literals(kitmanErrorClasses))

const catalogued = (evidence: IntakeEvidence): BugEvidence => ({
  kitmanVersion: evidence.kitmanVersion,
  failures: evidence.failures.map(failure => ({
    runId: failure.runId,
    stepKind: failure.stepKind,
    harnessKind: failure.harnessKind,
    errorClass: isCatalogued(failure.errorClass) ? failure.errorClass : 'unknown'
  }))
})

const exactly = { onExcessProperty: 'error' } as const

export type ValidatedIntake = {
  readonly submissionId: string
  readonly senderKey: string
  readonly sender: 'person' | 'agent'
  readonly payload: PersonFeedbackPayload | AgentBugPayload
}

/**
 * ADR-0111: what the intake validates for every request, before any write: one of the two shapes and no other field,
 * error classes against the catalog, and no credential-shaped string in a text field.
 */
export const validateFeedbackIntake = (body: Schema.Json): Result.Result<ValidatedIntake, FeedbackIntakeRefused> => {
  if (!hasKind(body) && hasText(body))
    return Result.fail(new FeedbackIntakeRefused({ reason: 'agent_text', field: 'text' }))

  if (hasKind(body) && !hasText(body) && Schema.is(Schema.Struct({ kind: Schema.Literal('bug') }))(body))
    return Result.match(Schema.decodeResult(PersonBugIntake)(body, exactly), {
      onFailure: error => Result.fail(refusalOf(error)),
      onSuccess: intake =>
        Result.succeed({
          submissionId: intake.submissionId,
          senderKey: intake.senderKey,
          sender: 'person' as const,
          payload: {
            kind: 'bug' as const,
            evidence: catalogued(intake.evidence),
            kitmanVersion: intake.kitmanVersion,
            hosting: intake.hosting
          }
        })
    })

  if (hasKind(body))
    return Result.match(Schema.decodeUnknownResult(PersonFeedbackIntake)(body, exactly), {
      onFailure: error => Result.fail(refusalOf(error)),
      onSuccess: intake => {
        const lines = credentialLines(intake.text)

        if (lines.length > 0)
          return Result.fail(new FeedbackIntakeRefused({ reason: 'credential', field: 'text', lines }))

        return Result.succeed({
          submissionId: intake.submissionId,
          senderKey: intake.senderKey,
          sender: 'person' as const,
          payload: {
            kind: intake.kind,
            text: intake.text,
            ...(intake.evidence === undefined ? undefined : { evidence: catalogued(intake.evidence) }),
            kitmanVersion: intake.kitmanVersion,
            hosting: intake.hosting
          }
        })
      }
    })

  return Result.match(Schema.decodeUnknownResult(AgentBugIntake)(body, exactly), {
    onFailure: error => Result.fail(refusalOf(error)),
    onSuccess: intake =>
      Result.succeed({
        submissionId: intake.submissionId,
        senderKey: intake.senderKey,
        sender: 'agent' as const,
        payload: {
          kind: 'bug' as const,
          evidence: catalogued(intake.evidence),
          kitmanVersion: intake.kitmanVersion,
          hosting: intake.hosting
        }
      })
  })
}

/**
 * The body a forwarding control plane sends for a Feedback it stored: its payload exactly, as the intake's shape, and
 * as its sender's: a person's bug with no text keeps its kind, which marks it as a person's.
 */
export const feedbackIntakeOf = (
  ids: { readonly submissionId: string; readonly senderKey: string },
  payload: PersonFeedbackPayload | AgentBugPayload,
  sender: 'person' | 'agent'
): FeedbackIntake =>
  'text' in payload
    ? { submissionId: ids.submissionId, senderKey: ids.senderKey, ...payload }
    : {
        submissionId: ids.submissionId,
        senderKey: ids.senderKey,
        ...(sender === 'person' ? { kind: payload.kind } : undefined),
        evidence: payload.evidence,
        kitmanVersion: payload.kitmanVersion,
        hosting: payload.hosting
      }
