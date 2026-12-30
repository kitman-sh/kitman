import * as Schema from 'effect/Schema'

/** How a Run the PM acts on ended. */
export const PmRunEnding = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('failed'),
    errorClass: Schema.String,
    /** The Step it failed in, when it names one. */
    step: Schema.optionalKey(Schema.String),
    childErrorClass: Schema.optionalKey(Schema.String),
    /** The Child Run that failed it. */
    childRunId: Schema.optionalKey(Schema.String),
    summary: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ kind: Schema.Literal('partial'), summary: Schema.String })
])

export type PmRunEnding = typeof PmRunEnding.Type

const plainCauses = [
  'nothing-blocks',
  'gate-ready',
  /** The Run failed, and its work may pass on another attempt. */
  'failed',
  /** The Run failed on the infrastructure it ran on. */
  'infrastructure',
  /** It ended the same way again after the PM acted on it. */
  'again',
  /** The Conductor the PM started for it failed too. */
  'conductor-failed',
  /** Only a person can resolve how it failed. */
  'person-only',
  /** The PM does not act on its own on this kind of failure or Run. */
  'not-automatic',
  'no-change-request',
  'needs-approval',
  'task-done',
  'task-canceled',
  'before-version',
  'nothing-needed',
  'no-measures',
  'mission-active',
  'mission-joined',
  'mission-resumed',
  'mission-paused',
  'mission-canceled',
  'mission-left',
  'vision-canceled',
  'release-failed'
] as const

/** Why the PM did something. */
export const PmCause = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(plainCauses) }),
  Schema.Struct({ kind: Schema.Literal('event'), eventType: Schema.String }),
  /** A person's answer to a Question of the PM's. */
  Schema.Struct({ kind: Schema.Literal('answer'), questionId: Schema.String }),
  /** A later Run took the work on. */
  Schema.Struct({ kind: Schema.Literal('superseded'), byRunId: Schema.optionalKey(Schema.String) }),
  /** The Child Run that drove its Mission failed; `detail` is why. */
  Schema.Struct({ kind: Schema.Literal('child-failed'), runId: Schema.String, detail: Schema.String }),
  /** The PM's Loop has a version newer than the one its Child Run failed on. */
  Schema.Struct({ kind: Schema.Literal('newer-version'), version: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal('deploy-failed'), deployIds: Schema.Array(Schema.String) }),
  /** Kitman refused what the PM tried; `detail` is its message, and `rule` is the refusal code when it named one. */
  Schema.Struct({
    kind: Schema.Literal('refused'),
    detail: Schema.String,
    rule: Schema.optionalKey(Schema.String)
  }),
  /** The PM could not carry out a person's answer. */
  Schema.Struct({ kind: Schema.Literal('not-carried-out'), detail: Schema.String }),
  /** The PM agent's own Step failed or gave nothing usable. */
  Schema.Struct({ kind: Schema.Literal('step-failed'), detail: Schema.String })
])

export type PmCause = typeof PmCause.Type

const taskMoved = {
  taskId: Schema.String,
  fromStateId: Schema.optionalKey(Schema.String),
  toStateId: Schema.optionalKey(Schema.String),
  cause: PmCause
}

const aboutRun = { runId: Schema.String, taskId: Schema.optionalKey(Schema.String) }

const aboutEndedRun = { ...aboutRun, ended: PmRunEnding }

const aboutMission = { missionId: Schema.String, childRunId: Schema.String, cause: PmCause }

const aboutProposal = { proposalId: Schema.String }

/** What a PM did, with the ids of what it did it to. Text in it is another program's message, for a reader's Details. */
export const PmFact = Schema.Union([
  /** It read an Event about its Mission; `caughtUp` for one from before it started. */
  Schema.Struct({
    kind: Schema.Literal('read'),
    cause: Schema.Struct({ kind: Schema.Literal('event'), eventType: Schema.String }),
    missionId: Schema.optionalKey(Schema.String),
    taskId: Schema.optionalKey(Schema.String),
    runId: Schema.optionalKey(Schema.String),
    questionId: Schema.optionalKey(Schema.String),
    caughtUp: Schema.optionalKey(Schema.Literal(true))
  }),
  Schema.Struct({ kind: Schema.Literal('released'), ...taskMoved }),
  Schema.Struct({ kind: Schema.Literal('moved'), ...taskMoved }),
  Schema.Struct({ kind: Schema.Literal('not_released'), missionId: Schema.String, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('gate_not_started'), missionId: Schema.String, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('asked'),
    ...aboutEndedRun,
    questionId: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({
    kind: Schema.Literal('not_asked'),
    ...aboutEndedRun,
    cause: PmCause,
    /** Why Kitman refused its Question. */
    detail: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('left_to_parent'), ...aboutEndedRun, parentRunId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('not_needed'), ...aboutEndedRun, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('retried'), ...aboutEndedRun, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('not_retried'), ...aboutEndedRun, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('not_followed'), missionId: Schema.String, cause: PmCause }),
  /** It started a Run of `loop` on what `runId` left. */
  Schema.Struct({
    kind: Schema.Literal('run_started'),
    ...aboutEndedRun,
    startedRunId: Schema.String,
    loop: Schema.String,
    changeRequestId: Schema.optionalKey(Schema.String),
    cause: PmCause
  }),
  /** What it found of a Run whose work a person decided on. */
  Schema.Struct({
    kind: Schema.Literal('finding'),
    ...aboutEndedRun,
    questionId: Schema.String,
    changeRequestId: Schema.optionalKey(Schema.String),
    outcome: Schema.Literals(['parked', 'already-closed', 'not-carried-out']),
    /** Why it was not carried out. */
    detail: Schema.optionalKey(Schema.String),
    /** Why there is nothing to ask again. */
    settled: Schema.optionalKey(PmCause)
  }),
  Schema.Struct({
    kind: Schema.Literal('answered'),
    questionId: Schema.String,
    runId: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    kind: Schema.Literal('handed_on'),
    to: Schema.Literal('person'),
    questionId: Schema.String,
    runId: Schema.optionalKey(Schema.String),
    /** The kind of decision it is, which makes it a person's. */
    decision: Schema.String,
    recommendation: Schema.String,
    /** Why it always is a person's, when the PM agent judged nothing. */
    detail: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    kind: Schema.Literal('handed_on'),
    to: Schema.Literal('diagnosis'),
    ...aboutRun,
    tag: Schema.optionalKey(Schema.String),
    cause: PmCause
  }),
  Schema.Struct({ kind: Schema.Literal('skipped'), questionId: Schema.String, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('passed'), questionId: Schema.String, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('steered'), cause: Schema.optionalKey(PmCause) }),
  Schema.Struct({
    kind: Schema.Literal('release_checked'),
    runId: Schema.String,
    tag: Schema.String,
    deploys: Schema.Int
  }),
  Schema.Struct({ kind: Schema.Literal('child_started'), ...aboutMission }),
  Schema.Struct({ kind: Schema.Literal('child_stopped'), ...aboutMission }),
  Schema.Struct({ kind: Schema.Literal('child_paused'), ...aboutMission }),
  Schema.Struct({ kind: Schema.Literal('child_resumed'), ...aboutMission }),
  Schema.Struct({
    kind: Schema.Literal('loop_moved'),
    runId: Schema.String,
    version: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ kind: Schema.Literal('proposals_skipped'), visionId: Schema.String, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('proposals_failed'), visionId: Schema.String, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('proposed_nothing'), visionId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('proposed'), ...aboutProposal, name: Schema.String, rank: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal('revised'), ...aboutProposal, name: Schema.String, rank: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal('withdrawn'), ...aboutProposal }),
  Schema.Struct({
    kind: Schema.Literal('refused'),
    visionId: Schema.String,
    proposalId: Schema.optionalKey(Schema.String),
    cause: PmCause
  })
])

export type PmFact = typeof PmFact.Type

/** An action from before facts, or of a kind this Kitman does not know: its words are for a reader's Details only. */
export const LegacyPmFact = Schema.Struct({ kind: Schema.Literal('legacy'), text: Schema.String })

export type LegacyPmFact = typeof LegacyPmFact.Type

export const ReadPmFact = Schema.Union([PmFact, LegacyPmFact])

export type ReadPmFact = typeof ReadPmFact.Type
