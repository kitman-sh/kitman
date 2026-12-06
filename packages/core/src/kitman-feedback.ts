import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { BugEvidence, BugRunId, KitmanVersion } from './bug-evidence'
import { credentialLines } from './redaction'
import { KitmanHosting } from './workspace'

export const FeedbackKind = Schema.Literals(['bug', 'idea'])

export type FeedbackKind = typeof FeedbackKind.Type

export const FeedbackText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000))

const FeedbackRunIds = Schema.Array(BugRunId).check(Schema.isMaxLength(20))

export const FeedbackPreviewRequest = Schema.Struct({
  kind: FeedbackKind,
  text: FeedbackText,
  runIds: Schema.optionalKey(FeedbackRunIds)
})

export type FeedbackPreviewRequest = typeof FeedbackPreviewRequest.Type

export const PersonFeedbackPayload = Schema.Struct({
  kind: FeedbackKind,
  text: FeedbackText,
  evidence: Schema.optionalKey(BugEvidence),
  kitmanVersion: KitmanVersion,
  hosting: KitmanHosting
})

export type PersonFeedbackPayload = typeof PersonFeedbackPayload.Type

/** An agent's bug carries structured evidence only; it has no text. */
export const AgentBugPayload = Schema.Struct({
  kind: Schema.Literal('bug'),
  evidence: BugEvidence,
  kitmanVersion: KitmanVersion,
  hosting: KitmanHosting
})

export type AgentBugPayload = typeof AgentBugPayload.Type

export type FeedbackPayload = PersonFeedbackPayload | AgentBugPayload

export const FeedbackPreview = Schema.Struct({
  payload: PersonFeedbackPayload,
  /** Binds this payload and the person; send takes only it. */
  previewToken: Schema.String
})

export type FeedbackPreview = typeof FeedbackPreview.Type

export const FeedbackSend = Schema.Struct({ previewToken: Schema.String.check(Schema.isMinLength(1)) })

export type FeedbackSend = typeof FeedbackSend.Type

export const FeedbackBugSend = Schema.Struct({ runIds: FeedbackRunIds.check(Schema.isMinLength(1)) })

export type FeedbackBugSend = typeof FeedbackBugSend.Type

export const FeedbackReceipt = Schema.Struct({
  id: Schema.String,
  kind: FeedbackKind,
  status: Schema.Literal('received')
})

export type FeedbackReceipt = typeof FeedbackReceipt.Type

export const FeedbackRefusalReasons = [
  'credential',
  'not_previewed',
  'agent_preview',
  'agent_idea',
  'agent_bugs_off',
  'person_bug',
  'not_configured'
] as const

export class FeedbackRefused extends Schema.TaggedError<FeedbackRefused>()('FeedbackRefused', {
  reason: Schema.Literals(FeedbackRefusalReasons),
  lines: Schema.optionalKey(Schema.Array(Schema.Int))
}) {
  override get message() {
    switch (this.reason) {
      case 'credential':
        return credentialMessage(this.lines ?? [])
      case 'not_previewed':
        return 'This Feedback was not previewed, or changed after its preview; preview it again'
      case 'agent_preview':
        return 'Agents send Kitman Feedback bugs as evidence only, with feedback.sendBug'
      case 'agent_idea':
        return 'Agents do not send ideas; draft one for a person'
      case 'agent_bugs_off':
        return 'This Workspace does not let agents send Kitman Feedback'
      case 'person_bug':
        return 'People send Kitman Feedback they have previewed, with feedback.preview and feedback.send'
      case 'not_configured':
        return 'Feedback is not configured on this control plane'
    }
  }
}

const credentialMessage = (lines: readonly number[]) =>
  lines.length === 1
    ? `Line ${lines[0]} holds what looks like a credential; remove it before sending`
    : `Lines ${lines.slice(0, -1).join(', ')} and ${lines.at(-1)} hold what looks like a credential; remove it before sending`

/** Refuses a text holding a credential-shaped string, naming its lines and never the value. */
export const refuseCredentials = (text: string): Effect.Effect<void, FeedbackRefused> => {
  const lines = credentialLines(text)

  return lines.length === 0 ? Effect.void : Effect.fail(new FeedbackRefused({ reason: 'credential', lines }))
}

export const personFeedbackPayload = (input: {
  readonly kind: FeedbackKind
  readonly text: string
  readonly evidence?: BugEvidence | undefined
  readonly kitmanVersion: typeof KitmanVersion.Type
  readonly hosting: KitmanHosting
}): PersonFeedbackPayload => ({
  kind: input.kind,
  text: input.text,
  ...(input.evidence === undefined ? undefined : { evidence: input.evidence }),
  kitmanVersion: input.kitmanVersion,
  hosting: input.hosting
})

export const feedbackTaskTitle = (kind: FeedbackKind) =>
  kind === 'bug' ? 'Bug from Kitman Feedback' : 'Idea from Kitman Feedback'

/** A payload as a person previews it and as its Task's whole body. */
export const feedbackPayloadText = (payload: FeedbackPayload) => JSON.stringify(payload, null, 2)
