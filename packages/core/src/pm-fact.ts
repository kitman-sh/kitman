import * as Schema from 'effect/Schema'
import { RunnerHostCause } from './runner-host-cause'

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
  'release-failed',
  /** Its work failed again after the PM retried, recovered or rebuilt it. */
  'not-converged',
  /** Kitman itself failed its Runs. */
  'kitman-fault',
  'task-closed',
  'task-parked',
  /** The Run it was about moves again. */
  'run-moving',
  /** Nobody answered the PM's Question about it. */
  'unanswered',
  /** A person answered that it is not to be done. */
  'declined',
  'host-fixed',
  'host-not-fixed',
  /** Another Run the PM took up works on its ChangeRequest. */
  'change-request-taken',
  /** No Run failed that could show the bug. */
  'no-evidence',
  /** This Kitman sends no Feedback. */
  'feedback-off',
  'no-pickup-state',
  /** Kitman knows no repository its Delivery Owner may see with work left to land. */
  'no-repository'
] as const

/** Why the PM did something. */
export const PmCause = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(plainCauses) }),
  Schema.Struct({ kind: Schema.Literal('event'), eventType: Schema.String }),
  /** A person's answer to a Question of the PM's. */
  Schema.Struct({ kind: Schema.Literal('answer'), questionId: Schema.String }),
  /** A later Run took the work on. */
  Schema.Struct({ kind: Schema.Literal('superseded'), byRunId: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal('deploy-failed'), deployIds: Schema.Array(Schema.String) }),
  /** The host of the Runner it ran on stopped it. */
  Schema.Struct({
    kind: Schema.Literal('host'),
    hostCause: RunnerHostCause,
    runnerId: Schema.optionalKey(Schema.String)
  }),
  /** There is no safe way to retry it. */
  Schema.Struct({ kind: Schema.Literal('not-retriable'), detail: Schema.String }),
  /** What `detail` names delivers it already. */
  Schema.Struct({ kind: Schema.Literal('already-delivering'), detail: Schema.String }),
  /** Kitman refused what the PM tried; `detail` is its message. */
  Schema.Struct({ kind: Schema.Literal('refused'), detail: Schema.String }),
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

/** The Run a Runner's host stopped, or only its Mission when not everyone who reads the PM may read the Run. */
const aboutHostRun = { runId: Schema.optionalKey(Schema.String), missionId: Schema.optionalKey(Schema.String) }

const Health = Schema.Literals(['on_track', 'at_risk', 'off_track'])

const aboutUpdate = {
  missionId: Schema.String,
  health: Health,
  /** The health the PM reported last, when it reported one. */
  lastHealth: Schema.optionalKey(Health),
  /** What it reports besides the health. */
  occasion: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal('milestone-closed'), milestone: Schema.optionalKey(Schema.String) }),
      Schema.Struct({ kind: Schema.Literal('mission-completed') })
    ])
  ),
  /** Why the Mission has that health. */
  detail: Schema.String
}

const aboutTask = { taskId: Schema.String }

const aboutBug = { blockerTaskId: Schema.String }

const aboutLesson = { missionId: Schema.String, about: Schema.Literals(['mission', 'vision']) }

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
  }),
  Schema.Struct({
    kind: Schema.Literal('deadline_asked'),
    missionId: Schema.String,
    targetDate: Schema.String,
    questionId: Schema.String,
    recommendation: Schema.String,
    detail: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal('deadline_not_asked'),
    missionId: Schema.String,
    targetDate: Schema.String,
    cause: PmCause
  }),
  /** A person's answer about the target date, which leaves the PM nothing to change. */
  Schema.Struct({
    kind: Schema.Literal('deadline_answered'),
    missionId: Schema.String,
    targetDate: Schema.String,
    questionId: Schema.String,
    answer: Schema.Literals(['cut-scope', 'keep-going'])
  }),
  Schema.Struct({
    kind: Schema.Literal('target_date_moved'),
    missionId: Schema.String,
    targetDate: Schema.String,
    questionId: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal('target_date_not_moved'),
    missionId: Schema.String,
    questionId: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({ kind: Schema.Literal('update_drafted'), ...aboutUpdate, updateId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('update_not_drafted'), ...aboutUpdate, cause: PmCause }),
  /** It left a failed Release Run to its `release.finished`, which it asks a person about. */
  Schema.Struct({ kind: Schema.Literal('release_awaited'), runId: Schema.String, ended: PmRunEnding }),
  Schema.Struct({ kind: Schema.Literal('release_not_needed'), runId: Schema.String, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('release_asked'),
    runId: Schema.String,
    questionId: Schema.String,
    recommendation: Schema.String,
    cause: PmCause,
    /** Why it recommends that, when the PM agent judged nothing. */
    detail: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ kind: Schema.Literal('release_not_asked'), runId: Schema.String, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('release_left'),
    runId: Schema.String,
    questionId: Schema.String,
    cause: PmCause,
    /** What the person answered. */
    detail: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    kind: Schema.Literal('release_retried'),
    runId: Schema.String,
    startedRunId: Schema.String,
    questionId: Schema.String,
    /** The published tag it only deploys again. */
    tag: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    kind: Schema.Literal('release_not_retried'),
    runId: Schema.String,
    questionId: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({ kind: Schema.Literal('host_not_needed'), ...aboutHostRun, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('host_not_retried'), ...aboutHostRun, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('host_retried'), ...aboutHostRun, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('host_conductor_started'),
    ...aboutHostRun,
    startedRunId: Schema.optionalKey(Schema.String),
    changeRequestId: Schema.optionalKey(Schema.String),
    cause: PmCause
  }),
  Schema.Struct({
    kind: Schema.Literal('host_asked'),
    questionId: Schema.String,
    /** How many Runs it is about, and those of them every reader of the PM may read. */
    runs: Schema.Int,
    runIds: Schema.Array(Schema.String),
    cause: PmCause
  }),
  Schema.Struct({
    kind: Schema.Literal('host_not_asked'),
    runs: Schema.Int,
    runIds: Schema.Array(Schema.String),
    cause: PmCause
  }),
  /** Its open Question about the host now covers this Run too. */
  Schema.Struct({
    kind: Schema.Literal('host_joined'),
    ...aboutHostRun,
    questionId: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({ kind: Schema.Literal('task_not_needed'), ...aboutTask, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('task_parked'), ...taskMoved, detail: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('task_not_parked'), ...aboutTask, cause: PmCause, detail: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('task_narrowed'),
    ...aboutTask,
    startedRunId: Schema.String,
    /** The new Task that took its other criteria. */
    splitOffTaskId: Schema.optionalKey(Schema.String),
    /** The criteria a person approved dropping. */
    dropped: Schema.optionalKey(Schema.Array(Schema.String)),
    /** What the rebuild does differently. */
    detail: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    kind: Schema.Literal('task_taken_over'),
    ...aboutTask,
    startedRunId: Schema.String,
    cause: PmCause,
    detail: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal('task_asked'),
    ...aboutTask,
    questionId: Schema.String,
    decision: Schema.String,
    recommendation: Schema.String,
    cause: PmCause,
    detail: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('task_not_asked'), ...aboutTask, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('task_unparked'),
    ...aboutTask,
    toStateId: Schema.String,
    blockerTaskId: Schema.String,
    /** The Release that fixes its blocker. */
    tag: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal('task_not_unparked'),
    /** None when Kitman refused every Task the blocker blocks. */
    taskId: Schema.optionalKey(Schema.String),
    blockerTaskId: Schema.String,
    tag: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({ kind: Schema.Literal('lesson_proposed'), ...aboutLesson, memoryId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('lesson_already_proposed'), ...aboutLesson }),
  Schema.Struct({ kind: Schema.Literal('lesson_not_proposed'), ...aboutLesson, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('blocker_filed'),
    ...aboutTask,
    blockerTaskId: Schema.String,
    /** False when an open blocker of the same fault blocks it now. */
    created: Schema.Boolean,
    errorClass: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('blocker_not_filed'), ...aboutTask, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('bug_asked'),
    ...aboutBug,
    questionId: Schema.String,
    runIds: Schema.Array(Schema.String),
    errorClass: Schema.String,
    recommendation: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('bug_not_asked'), ...aboutBug, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('bug_sent'),
    ...aboutBug,
    feedbackId: Schema.String,
    /** The Question a person sent it by; none when the PM sent it itself. */
    questionId: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ kind: Schema.Literal('bug_not_sent'), ...aboutBug, cause: PmCause }),
  /** A person sent it, but its blocker does not wait on its fix. */
  Schema.Struct({ kind: Schema.Literal('bug_not_linked'), ...aboutBug, feedbackId: Schema.String, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('run_recovered'), ...aboutRun }),
  Schema.Struct({ kind: Schema.Literal('run_not_recovered'), ...aboutRun, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('land_started'),
    missionId: Schema.String,
    startedRunId: Schema.String,
    branch: Schema.String,
    /** Whether a Release follows it; none does under a manual release trigger. */
    releases: Schema.Boolean
  }),
  Schema.Struct({
    kind: Schema.Literal('land_not_started'),
    missionId: Schema.String,
    branch: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({
    kind: Schema.Literal('plan_failed'),
    missionId: Schema.String,
    /** The Plan Run that failed; none when none started. */
    runId: Schema.optionalKey(Schema.String),
    detail: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal('plan_not_asked'),
    missionId: Schema.String,
    cause: PmCause,
    detail: Schema.String
  }),
  /** The Plan Run `runId` filed the Mission's Tasks, so it set the Mission active. */
  Schema.Struct({ kind: Schema.Literal('mission_activated'), missionId: Schema.String, runId: Schema.String })
])

export type PmFact = typeof PmFact.Type

/** An action from before facts, or of a kind this Kitman does not know: its words are for a reader's Details only. */
export const LegacyPmFact = Schema.Struct({ kind: Schema.Literal('legacy'), text: Schema.String })

export type LegacyPmFact = typeof LegacyPmFact.Type

export const ReadPmFact = Schema.Union([PmFact, LegacyPmFact])

export type ReadPmFact = typeof ReadPmFact.Type
