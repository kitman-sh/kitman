import * as Schema from 'effect/Schema'
import { WriteBackKind } from './decision'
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
  /** Another Run of the outage already works on its ChangeRequest. */
  'taken-up',
  'task-closed',
  'task-parked',
  'no-pickup-state',
  'no-repository',
  'no-evidence',
  /** This control plane sends no Kitman Feedback. */
  'feedback-off',
  'question-canceled',
  /** A person answered a Question of the PM's with no. */
  'declined',
  /** No live delivery grant covers tagging a release. */
  'no-delivery-grant',
  /** The Mission's delivery grant stops at merge, not tag. */
  'merge-only-grant'
] as const

/** A Runner's host, by what is wrong with it; no Runner when nothing recorded which. */
const host = { hostCause: RunnerHostCause, runnerId: Schema.optionalKey(Schema.String) }

/** Why the PM did something. */
export const PmCause = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(plainCauses) }),
  Schema.Struct({ kind: Schema.Literal('event'), eventType: Schema.String }),
  /** A person's answer to a Question of the PM's. */
  Schema.Struct({ kind: Schema.Literal('answer'), questionId: Schema.String }),
  /** A later Run took the work on. */
  Schema.Struct({
    kind: Schema.Literal('superseded'),
    byRunId: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.String)
  }),
  /** The Child Run that drove its Mission failed; `detail` is why. */
  Schema.Struct({ kind: Schema.Literal('child-failed'), runId: Schema.String, detail: Schema.String }),
  /** The PM's Loop has a version newer than the one its Child Run failed on. */
  Schema.Struct({ kind: Schema.Literal('newer-version'), version: Schema.optionalKey(Schema.String) }),
  /** A Run that was idle goes on. */
  Schema.Struct({ kind: Schema.Literal('run-moving'), runId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('deploy-failed'), deployIds: Schema.Array(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal('host-failed'), ...host }),
  /** A person said the host is fixed. */
  Schema.Struct({ kind: Schema.Literal('host-fixed'), ...host }),
  /** Nobody said the host is fixed. */
  Schema.Struct({ kind: Schema.Literal('host-not-fixed'), ...host }),
  /** Starting it again would not do what it did; `detail` says why. */
  Schema.Struct({ kind: Schema.Literal('not-retryable'), detail: Schema.String }),
  /** A Land that has not settled already delivers the branch; without its id, `detail` names it. */
  Schema.Struct({
    kind: Schema.Literal('already-delivered'),
    byRunId: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.String)
  }),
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

const ofPlanRun = { runId: Schema.String }

const refusalCode = { code: Schema.optionalKey(Schema.String) }

/** Why planning a Mission failed. It names codes, never a summary, which only the Plan's Team may see. */
export const PmPlanFailure = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('not-a-plan'), ...ofPlanRun }),
  Schema.Struct({ kind: Schema.Literal('run-ended'), ...ofPlanRun, status: Schema.String, ...refusalCode }),
  Schema.Struct({ kind: Schema.Literal('run-gone'), ...ofPlanRun }),
  Schema.Struct({ kind: Schema.Literal('no-gate'), ...ofPlanRun }),
  Schema.Struct({ kind: Schema.Literal('no-tasks'), ...ofPlanRun }),
  Schema.Struct({ kind: Schema.Literal('activation-refused'), ...ofPlanRun, ...refusalCode }),
  Schema.Struct({ kind: Schema.Literal('proposal-unread'), ...refusalCode }),
  Schema.Struct({ kind: Schema.Literal('start-refused'), ...refusalCode })
])

export type PmPlanFailure = typeof PmPlanFailure.Type

const taskMoved = {
  taskId: Schema.String,
  fromStateId: Schema.optionalKey(Schema.String),
  toStateId: Schema.optionalKey(Schema.String),
  cause: PmCause
}

const aboutRun = { runId: Schema.String, taskId: Schema.optionalKey(Schema.String) }

const aboutEndedRun = { ...aboutRun, ended: PmRunEnding }

/** A Run whose cause may say already how it ended, such as its host's. */
const aboutStoppedRun = { ...aboutRun, ended: Schema.optionalKey(PmRunEnding) }

/** A Run that some reader of the PM's Run may not open, so only its Mission is named. */
const aboutUnnamedRun = { missionId: Schema.String, cause: PmCause }

const outage = {
  runnerId: Schema.String,
  hostCause: RunnerHostCause,
  runIds: Schema.Array(Schema.String),
  /** How many more Runs of each Mission it stopped, which some reader may not open. */
  unnamedRuns: Schema.Array(Schema.Struct({ missionId: Schema.String, count: Schema.Int }))
}

const joinedOutage = { questionId: Schema.String, runnerId: Schema.String, hostCause: RunnerHostCause }

const missionPlan = { missionId: Schema.String, failure: PmPlanFailure }

const missionBranch = { missionId: Schema.String, branch: Schema.String }

/** A Release by its Run, with the tag it published. */
const failedRelease = { runId: Schema.String, tag: Schema.optionalKey(Schema.String) }

const missionDeadline = { missionId: Schema.String, targetDate: Schema.String }

/** The Task a Kitman bug is filed as, which blocks the Tasks the bug stops. */
const kitmanBug = { blockerTaskId: Schema.String }

const lesson = { missionId: Schema.String, about: Schema.Literals(['mission', 'vision']) }

const missionUpdate = {
  missionId: Schema.String,
  health: Schema.Literals(['on_track', 'at_risk', 'off_track']),
  /** Why it was due. */
  detail: Schema.String
}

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
  Schema.Struct({ kind: Schema.Literal('left_to_release'), ...aboutEndedRun }),
  Schema.Struct({ kind: Schema.Literal('not_needed'), ...aboutStoppedRun, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('not_needed'), ...aboutUnnamedRun }),
  Schema.Struct({ kind: Schema.Literal('retried'), ...aboutStoppedRun, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('retried'), ...aboutUnnamedRun }),
  Schema.Struct({ kind: Schema.Literal('not_retried'), ...aboutStoppedRun, cause: PmCause }),
  Schema.Struct({ kind: Schema.Literal('not_retried'), ...aboutUnnamedRun }),
  Schema.Struct({ kind: Schema.Literal('recovered'), ...aboutRun }),
  Schema.Struct({ kind: Schema.Literal('not_recovered'), ...aboutRun, cause: PmCause }),
  /** It asked a person to fix a Runner's host, about every Run the host stopped. */
  Schema.Struct({ kind: Schema.Literal('host_asked'), ...outage, questionId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('host_not_asked'), ...outage, detail: Schema.String }),
  /** It added a Run to its open Question about a host. */
  Schema.Struct({ kind: Schema.Literal('host_joined'), ...joinedOutage, ...aboutRun }),
  Schema.Struct({ kind: Schema.Literal('host_joined'), ...joinedOutage, missionId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('not_followed'), missionId: Schema.String, cause: PmCause }),
  /** It started a Run of `loop` on what `runId` left. */
  Schema.Struct({
    kind: Schema.Literal('run_started'),
    ...aboutStoppedRun,
    startedRunId: Schema.String,
    loop: Schema.String,
    changeRequestId: Schema.optionalKey(Schema.String),
    cause: PmCause
  }),
  Schema.Struct({ kind: Schema.Literal('run_started'), ...aboutUnnamedRun, loop: Schema.String }),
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
  Schema.Struct({
    kind: Schema.Literal('release_asked'),
    ...failedRelease,
    questionId: Schema.String,
    recommendation: Schema.String,
    /** Why it could not judge the failure. */
    detail: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ kind: Schema.Literal('release_not_asked'), ...failedRelease, detail: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('release_left'),
    ...failedRelease,
    questionId: Schema.String,
    cause: PmCause
  }),
  /** It started a Release Run for a failed one; with a `tag`, one that only deploys it. */
  Schema.Struct({
    kind: Schema.Literal('release_retried'),
    ...failedRelease,
    startedRunId: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({ kind: Schema.Literal('plan_failed'), ...missionPlan }),
  Schema.Struct({ kind: Schema.Literal('plan_not_asked'), ...missionPlan, detail: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('planned_again'),
    missionId: Schema.String,
    startedRunId: Schema.String,
    failure: PmPlanFailure,
    goesOn: Schema.optionalKey(Schema.Literal(true))
  }),
  Schema.Struct({ kind: Schema.Literal('mission_activated'), missionId: Schema.String, runId: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('release_started'),
    missionId: Schema.String,
    startedRunId: Schema.String,
    revision: Schema.String,
    detail: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal('release_not_started'),
    missionId: Schema.String,
    revision: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({
    kind: Schema.Literal('not_caught_up'),
    missionId: Schema.String,
    failedRuns: Schema.Int,
    openQuestions: Schema.Int
  }),
  Schema.Struct({
    kind: Schema.Literal('land_started'),
    ...missionBranch,
    repoBindingId: Schema.String,
    startedRunId: Schema.String,
    /** Its release trigger is manual, so the Land starts no Release. */
    withoutRelease: Schema.optionalKey(Schema.Literal(true))
  }),
  Schema.Struct({
    kind: Schema.Literal('land_not_started'),
    ...missionBranch,
    repoBindingId: Schema.optionalKey(Schema.String),
    cause: PmCause
  }),
  Schema.Struct({
    kind: Schema.Literal('deadline_asked'),
    ...missionDeadline,
    questionId: Schema.String,
    recommendation: Schema.String,
    detail: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('deadline_not_asked'), ...missionDeadline, detail: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('deadline_answered'),
    ...missionDeadline,
    questionId: Schema.String,
    answer: Schema.Literals(['cut-scope', 'keep-going'])
  }),
  Schema.Struct({ kind: Schema.Literal('target_date_moved'), ...missionDeadline, questionId: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('target_date_not_moved'),
    missionId: Schema.String,
    questionId: Schema.String,
    cause: PmCause
  }),
  /** It had nothing to do about a Task it would have diagnosed. */
  Schema.Struct({
    kind: Schema.Literal('task_left'),
    taskId: Schema.String,
    cause: PmCause,
    detail: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    kind: Schema.Literal('diagnosis_asked'),
    taskId: Schema.String,
    questionId: Schema.String,
    decision: Schema.String,
    recommendation: Schema.String,
    detail: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('diagnosis_not_asked'), taskId: Schema.String, detail: Schema.String }),
  /** It moved a Task to Backlog; `detail` is the note it left. */
  Schema.Struct({ kind: Schema.Literal('parked'), taskId: Schema.String, detail: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('not_parked'), taskId: Schema.String, cause: PmCause, detail: Schema.String }),
  /** It started a Task's one narrowed rebuild; `detail` is the steer it gave. */
  Schema.Struct({
    kind: Schema.Literal('narrowed'),
    taskId: Schema.String,
    startedRunId: Schema.String,
    /** The new Task that took its other criteria. */
    splitOffTaskId: Schema.optionalKey(Schema.String),
    dropped: Schema.optionalKey(Schema.Array(Schema.String)),
    detail: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ kind: Schema.Literal('waiting'), taskId: Schema.String, detail: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('took_over'),
    taskId: Schema.String,
    startedRunId: Schema.String,
    detail: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('lesson_proposed'), ...lesson, memoryId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('lesson_already_proposed'), ...lesson }),
  Schema.Struct({ kind: Schema.Literal('lesson_not_proposed'), ...lesson, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('blocker_filed'),
    ...kitmanBug,
    taskId: Schema.String,
    errorClass: Schema.String,
    /** False when it blocked the Task with the blocker the Mission already had of the bug. */
    created: Schema.Boolean
  }),
  Schema.Struct({ kind: Schema.Literal('blocker_not_filed'), taskId: Schema.String, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('kitman_bug_asked'),
    ...kitmanBug,
    questionId: Schema.String,
    errorClass: Schema.String,
    recommendation: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('kitman_bug_not_asked'), ...kitmanBug, detail: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('feedback_sent'),
    ...kitmanBug,
    feedbackId: Schema.String,
    cause: Schema.optionalKey(PmCause)
  }),
  Schema.Struct({ kind: Schema.Literal('feedback_not_sent'), ...kitmanBug, cause: PmCause }),
  Schema.Struct({
    kind: Schema.Literal('feedback_not_linked'),
    ...kitmanBug,
    feedbackId: Schema.String,
    cause: PmCause
  }),
  /** It moved a Task back to pickup, as the running Kitman contains the release `tag` that fixes its blocker. */
  Schema.Struct({
    kind: Schema.Literal('unparked'),
    ...kitmanBug,
    taskId: Schema.String,
    toStateId: Schema.String,
    tag: Schema.String
  }),
  /** Without a `taskId`, it could move none of the Tasks the blocker blocks. */
  Schema.Struct({
    kind: Schema.Literal('not_unparked'),
    ...kitmanBug,
    taskId: Schema.optionalKey(Schema.String),
    tag: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({ kind: Schema.Literal('update_drafted'), ...missionUpdate, updateId: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('update_not_drafted'),
    missionId: Schema.String,
    health: Schema.optionalKey(Schema.Literals(['on_track', 'at_risk', 'off_track'])),
    detail: Schema.String,
    cause: PmCause
  }),
  Schema.Struct({ kind: Schema.Literal('child_started'), ...aboutMission }),
  Schema.Struct({ kind: Schema.Literal('child_stopped'), ...aboutMission }),
  Schema.Struct({ kind: Schema.Literal('child_paused'), ...aboutMission }),
  Schema.Struct({ kind: Schema.Literal('child_resumed'), ...aboutMission }),
  Schema.Struct({
    kind: Schema.Literal('child_failed'),
    missionId: Schema.String,
    runId: Schema.String,
    detail: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal('child_given_up'),
    missionId: Schema.String,
    runId: Schema.String,
    detail: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('child_not_asked'), missionId: Schema.String, detail: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('child_not_started'),
    missionId: Schema.String,
    version: Schema.String,
    cause: PmCause
  }),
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
    kind: Schema.Literal('write_back_applied'),
    decisionId: Schema.String,
    writeBackKind: WriteBackKind,
    missionId: Schema.optionalKey(Schema.String),
    visionId: Schema.optionalKey(Schema.String),
    taskId: Schema.optionalKey(Schema.String),
    memoryId: Schema.optionalKey(Schema.String),
    fields: Schema.optionalKey(Schema.Array(Schema.String))
  }),
  Schema.Struct({
    kind: Schema.Literal('write_back_refused'),
    decisionId: Schema.String,
    writeBackKind: WriteBackKind,
    missionId: Schema.optionalKey(Schema.String),
    visionId: Schema.optionalKey(Schema.String),
    taskId: Schema.optionalKey(Schema.String),
    cause: PmCause
  }),
  Schema.Struct({
    kind: Schema.Literal('write_back_skipped'),
    decisionId: Schema.String,
    missionId: Schema.optionalKey(Schema.String),
    visionId: Schema.optionalKey(Schema.String),
    detail: Schema.String
  })
])

export type PmFact = typeof PmFact.Type

/** An action from before facts, or of a kind this Kitman does not know: its words are for a reader's Details only. */
export const LegacyPmFact = Schema.Struct({ kind: Schema.Literal('legacy'), text: Schema.String })

export type LegacyPmFact = typeof LegacyPmFact.Type

export const ReadPmFact = Schema.Union([PmFact, LegacyPmFact])

export type ReadPmFact = typeof ReadPmFact.Type
