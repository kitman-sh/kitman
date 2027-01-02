import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { BugEvidence, type BugFailure, BugRunId, cataloguedErrorClass, KitmanVersion } from './bug-evidence'
import { credentialLines } from './redaction'
import { KitmanHosting } from './workspace'
import { TaskThreadEntryCreate, type TaskStateCategory } from './task'
import { isWholeNumber, Numeric } from './schema'

export const FeedbackKind = Schema.Literals(['bug', 'idea'])

export type FeedbackKind = typeof FeedbackKind.Type

export const FeedbackText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000))

const FeedbackRunIds = Schema.Array(BugRunId).check(Schema.isMaxLength(20))

export const FeedbackPreviewRequest = Schema.Struct({
  kind: FeedbackKind,
  text: FeedbackText,
  runIds: Schema.optionalKey(FeedbackRunIds),
  /** The agent's idea draft this sends as the person's own; sending links the draft to the Feedback. */
  draftId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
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

/** A stored payload as its sender reads it back: error classes the catalog has since retired read as unknown. */
export const cataloguedPayload = <Payload extends FeedbackPayload>(stored: Payload): Payload =>
  stored.evidence === undefined
    ? stored
    : {
        ...stored,
        evidence: {
          ...stored.evidence,
          failures: stored.evidence.failures.map(failure => ({
            ...failure,
            errorClass: cataloguedErrorClass(failure.errorClass)
          }))
        }
      }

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
  'not_configured',
  'not_triager',
  'not_feedback_task',
  'forwarding_off',
  'agent_draft',
  'person_draft',
  'draft_not_found',
  'person_prepare',
  'bug_draft_not_found',
  'not_preparing_run'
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
      case 'not_triager':
        return "Only a member of Kitman's triage Team publishes a Feedback's resolution"
      case 'not_feedback_task':
        return 'No Kitman Feedback was filed as this Task'
      case 'forwarding_off':
        return 'This control plane does not forward Kitman Feedback (KITMAN_FEEDBACK_INTAKE_URL is none), so nothing was sent'
      case 'agent_draft':
        return 'Agents only draft ideas, with feedback.draftIdea; a person who may read the drafting Run reads and sends them'
      case 'person_draft':
        return 'People send their own ideas with feedback.preview and feedback.send'
      case 'draft_not_found':
        return 'No unsent idea draft you may read has this id'
      case 'person_prepare':
        return 'People send their own bugs with feedback.preview and feedback.send; agents prepare one for a person'
      case 'bug_draft_not_found':
        return 'No unsent bug this agent prepared from a Run it may read has this id'
      case 'not_preparing_run':
        return 'Only an agent executing the Run prepares a bug from it and asks a person to send it'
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

/** The failure that names a fault: the earliest of `failures`. None when its error class is unknown: it is never folded. */
export const foldingFailure = (failures: readonly BugFailure[]) => {
  const earliest = failures[0]

  return earliest === undefined || earliest.errorClass === 'unknown'
    ? undefined
    : { errorClass: earliest.errorClass, stepKind: earliest.stepKind, harnessKind: earliest.harnessKind }
}

export type FoldingFailure = NonNullable<ReturnType<typeof foldingFailure>>

/** The failure a bug folds by, of its evidence. None for an idea or a bug with no Run evidence. */
export const canonicalFailure = (payload: FeedbackPayload) =>
  payload.kind === 'bug' ? foldingFailure(payload.evidence?.failures ?? []) : undefined

export const feedbackTaskTitle = (kind: FeedbackKind) =>
  kind === 'bug' ? 'Bug from Kitman Feedback' : 'Idea from Kitman Feedback'

/** A payload as a person previews it and as its Task's whole body. */
export const feedbackPayloadText = (payload: FeedbackPayload) => JSON.stringify(payload, null, 2)

/**
 * What a sender sees of its Feedback's progress, mapped from the state category of the Task it was filed as; failed only
 * when the public intake rejected a forwarded Feedback.
 */
export const FeedbackStatus = Schema.Literals(['received', 'triaged', 'in_progress', 'resolved', 'declined', 'failed'])

export type FeedbackStatus = typeof FeedbackStatus.Type

/** A completed Task's Feedback stays in progress until a triager publishes its resolution. */
export const feedbackStatus = (category: TaskStateCategory, resolutionPublished: boolean): FeedbackStatus => {
  switch (category) {
    case 'triage':
      return 'received'
    case 'backlog':
    case 'unstarted':
      return 'triaged'
    case 'started':
      return 'in_progress'
    case 'completed':
      return resolutionPublished ? 'resolved' : 'in_progress'
    case 'canceled':
    case 'duplicate':
      return 'declined'
  }
}

export const FeedbackFixReleaseTag = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

export const FeedbackResolve = Schema.Struct({
  resolution: TaskThreadEntryCreate.fields.content,
  fixReleaseTag: Schema.optionalKey(FeedbackFixReleaseTag)
})

export type FeedbackResolve = typeof FeedbackResolve.Type

export const FeedbackResolution = Schema.Struct({
  taskId: Schema.String,
  /** How many Feedback the resolution now applies to. */
  feedback: Schema.Int
})

export type FeedbackResolution = typeof FeedbackResolution.Type

export const FeedbackBlock = Schema.Struct({
  /** The Task that waits on the fix; it must be in a Mission, which it blocks. */
  taskId: Schema.String.check(Schema.isMinLength(1))
})

export type FeedbackBlock = typeof FeedbackBlock.Type

/** A Task blocking its Mission until the Feedback's fix runs on this control plane. */
export const FeedbackBlocker = Schema.Struct({
  id: Schema.String,
  /** The Feedback waited on; none while it is an idea draft not yet sent. */
  feedbackId: Schema.optionalKey(Schema.String),
  draftId: Schema.optionalKey(Schema.String),
  missionId: Schema.String,
  blockerTaskId: Schema.String,
  /** Whether feedback.fixed is recorded for it: the fix runs here and the blocker Task is completed. */
  fixed: Schema.Boolean
})

export type FeedbackBlocker = typeof FeedbackBlocker.Type

/** A Feedback as its sending Workspace sees it: never the Task it was filed as, nor that Task's thread. */
export const SentFeedback = Schema.Struct({
  id: Schema.String,
  kind: FeedbackKind,
  /** Only the reader's own; another sender's is never shown, even within the Workspace. */
  payload: Schema.optionalKey(Schema.Union([PersonFeedbackPayload, AgentBugPayload])),
  status: FeedbackStatus,
  resolution: Schema.optionalKey(Schema.String),
  fixReleaseTag: Schema.optionalKey(Schema.String),
  /** Why the public intake rejected it, when its status is failed. */
  failureReason: Schema.optionalKey(Schema.String),
  createdAt: Schema.String
})

export type SentFeedback = typeof SentFeedback.Type

export const SentFeedbackCursor = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))

export const SentFeedbackListQuery = Schema.Struct({
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
  ),
  cursor: Schema.optionalKey(SentFeedbackCursor)
})

export type SentFeedbackListQuery = typeof SentFeedbackListQuery.Type

/** Newest first; nextCursor continues after the last item. */
export const SentFeedbackList = Schema.Struct({
  items: Schema.Array(SentFeedback),
  nextCursor: Schema.optionalKey(SentFeedbackCursor)
})

export type SentFeedbackList = typeof SentFeedbackList.Type

export const FeedbackDraftIdea = Schema.Struct({
  text: FeedbackText,
  /** The Run the agent drafts from; its credential names none of its own. */
  runId: Schema.String.check(Schema.isMinLength(1))
})

export type FeedbackDraftIdea = typeof FeedbackDraftIdea.Type

export const FeedbackBugPrepare = Schema.Struct({
  runIds: FeedbackRunIds.check(Schema.isMinLength(1)),
  /** The Run the agent prepares it from, which asks a person to send it; its credential names none of its own. */
  runId: Schema.String.check(Schema.isMinLength(1))
})

export type FeedbackBugPrepare = typeof FeedbackBugPrepare.Type

/** A bug an agent prepared, local to its Workspace until a person answers Send to its Question. */
export const PreparedBug = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal('bug'),
  /** Exactly what a person's Send files as their Feedback. */
  payload: AgentBugPayload,
  runId: Schema.String,
  createdAt: Schema.String
})

export type PreparedBug = typeof PreparedBug.Type

export const FeedbackConfirmRequest = Schema.Struct({
  /** The one person, who must be able to see the preparing Run, who is asked and may send it. */
  to: Schema.String.check(Schema.isMinLength(1))
})

export type FeedbackConfirmRequest = typeof FeedbackConfirmRequest.Type

export const FeedbackConfirmQuestion = Schema.Struct({ questionId: Schema.String, draftId: Schema.String })

export type FeedbackConfirmQuestion = typeof FeedbackConfirmQuestion.Type

export const FeedbackDraftEdit = Schema.Struct({ text: FeedbackText })

export type FeedbackDraftEdit = typeof FeedbackDraftEdit.Type

/** An agent's idea for Kitman, local to its Workspace until a person sends it as their own Feedback. */
export const FeedbackDraft = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal('idea'),
  text: FeedbackText,
  runId: Schema.String,
  createdAt: Schema.String
})

export type FeedbackDraft = typeof FeedbackDraft.Type

export const FeedbackDraftListQuery = SentFeedbackListQuery

export type FeedbackDraftListQuery = typeof FeedbackDraftListQuery.Type

/** Newest first; nextCursor continues after the last item. */
export const FeedbackDraftList = Schema.Struct({
  items: Schema.Array(FeedbackDraft),
  nextCursor: Schema.optionalKey(SentFeedbackCursor)
})

export type FeedbackDraftList = typeof FeedbackDraftList.Type

export const FeedbackDraftDiscarded = Schema.Struct({ discarded: Schema.Literal(true) })

export type FeedbackDraftDiscarded = typeof FeedbackDraftDiscarded.Type

/** Reference linking a Feedback Task in Kitman's triage Team to its person-text Feedback item. */
export const TaskFeedbackRef = Schema.Struct({
  id: Schema.String,
  kind: FeedbackKind,
  teamId: Schema.String
})

export type TaskFeedbackRef = typeof TaskFeedbackRef.Type
