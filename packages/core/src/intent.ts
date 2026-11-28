import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'

export const RunIntentConstraint = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  kind: Schema.Union([Schema.Literal('rule'), Schema.Literal('semantic')]),
  severity: Schema.Union([Schema.Literal('block'), Schema.Literal('warn')]),
  source: Schema.Union([
    Schema.Literal('launch'),
    Schema.Literal('repository'),
    Schema.Literal('plan'),
    Schema.Literal('parent'),
    Schema.Literal('human')
  ]),
  rule: Schema.optionalKey(
    Schema.Struct({ kind: Schema.Literal('protected_paths'), globs: Schema.Array(Schema.String) })
  )
})

export type RunIntentConstraint = (typeof RunIntentConstraint)['Type']

/** One version of a Run's Intent, with what changed and who changed it. */
export const RunIntentVersion = Schema.Struct({
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  goal: Schema.String,
  doneWhen: Schema.Array(Schema.String),
  constraints: Schema.Array(RunIntentConstraint),
  corrections: Schema.Boolean,
  removedConstraintIds: Schema.Array(Schema.String),
  change: Schema.String,
  author: Schema.Struct({ actorType: Schema.String, actorId: Schema.String }),
  createdAt: Timestamp
})

export type RunIntentVersion = (typeof RunIntentVersion)['Type']

/** What a Run is held to: its current Intent and every version, oldest first. */
export const RunIntent = Schema.Struct({
  runId: Id,
  current: Schema.optionalKey(RunIntentVersion),
  versions: Schema.Array(RunIntentVersion)
})

export type RunIntent = (typeof RunIntent)['Type']

const Goal = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4_000),
  Schema.isPattern(new RegExp('\\S', 'u'))
)

const ConstraintText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1_000),
  Schema.isPattern(new RegExp('\\S', 'u'))
)

/** A constraint's id as an Intent holds it: `cN`, `plan:N`, or `repository:` and a standing constraint's id. */
const ConstraintId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))

export const RunIntentAmend = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('set_goal'), goal: Goal }),
  Schema.Struct({
    kind: Schema.Literal('add_constraint'),
    /** `rule:protected_paths:<glob>[,<glob>…]` spells a rule; any other text is semantic. */
    constraint: ConstraintText
  }),
  Schema.Struct({
    kind: Schema.Literal('remove_constraint'),
    id: ConstraintId
  }),
  /** Rewords a constraint in one version; it takes the old one's place under a fresh id. */
  Schema.Struct({
    kind: Schema.Literal('edit_constraint'),
    id: ConstraintId,
    constraint: ConstraintText
  }),
  Schema.Struct({ kind: Schema.Literal('set_corrections'), on: Schema.Boolean })
])

export type RunIntentAmend = (typeof RunIntentAmend)['Type']

/** A constraint every Run on a repository starts with, as a person spelled it. */
export const StandingConstraint = Schema.Struct({
  id: Id,
  repoBindingId: Id,
  text: Schema.String,
  addedByUserId: Schema.String,
  createdAt: Timestamp
})

export type StandingConstraint = (typeof StandingConstraint)['Type']

export const StandingConstraintList = Schema.Struct({ items: Schema.Array(StandingConstraint) })

export type StandingConstraintList = (typeof StandingConstraintList)['Type']

export const StandingConstraintAdd = Schema.Struct({
  /** `rule:protected_paths:<glob>[,<glob>…]` spells a rule; any other text is semantic. */
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000), Schema.isPattern(new RegExp('\\S', 'u')))
})

export type StandingConstraintAdd = (typeof StandingConstraintAdd)['Type']

const DriftStatus = Schema.Literals(['open', 'correction_sent', 'escalated', 'verified', 'dismissed'])

const DriftActor = Schema.Struct({ actorType: Schema.String, actorId: Schema.String })

export const DriftResolution = Schema.Struct({
  status: DriftStatus,
  intentVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  at: Timestamp,
  reason: Schema.optionalKey(Schema.String),
  actor: Schema.optionalKey(DriftActor)
})

/** What a check found against one of the Run's constraints, and its resolutions, oldest first. */
export const DriftReport = Schema.Struct({
  constraintId: Schema.String,
  constraintText: Schema.String,
  kind: Schema.Union([Schema.Literal('rule'), Schema.Literal('semantic')]),
  severity: Schema.Union([Schema.Literal('block'), Schema.Literal('warn')]),
  intentVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  citedPaths: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
  status: DriftStatus,
  history: Schema.Array(DriftResolution)
})

export type DriftReport = (typeof DriftReport)['Type']

/** An accepted agent Step's boundary: what evidence it had, and why its rules went unchecked if they did. */
export const RunBoundary = Schema.Struct({
  stepAttemptId: Id,
  stepKey: Schema.String,
  intentVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  evidence: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Union([Schema.Literal('change'), Schema.Literal('output')]),
      changedPaths: Schema.optionalKey(Schema.Array(Schema.String)),
      truncated: Schema.Boolean
    })
  ),
  uncheckedReason: Schema.optionalKey(Schema.String),
  createdAt: Timestamp
})

export type RunBoundary = (typeof RunBoundary)['Type']

const JudgementCitation = Schema.Struct({
  path: Schema.String,
  line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

/** A `judge` StepAttempt's verdicts on the Run's semantic constraints, and at the finish its goal and doneWhen. */
export const RunJudgement = Schema.Struct({
  id: Id,
  final: Schema.Boolean,
  status: Schema.Literals(['queued', 'running', 'judged', 'skipped']),
  stepAttemptId: Schema.optionalKey(Id),
  intentVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  constraints: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        constraintId: Schema.String,
        verdict: Schema.Literals(['holds', 'breached', 'unverified']),
        citations: Schema.Array(JudgementCitation)
      })
    )
  ),
  goal: Schema.optionalKey(Schema.Literals(['met', 'not_met', 'unverified'])),
  doneWhen: Schema.optionalKey(Schema.Array(Schema.Literals(['met', 'not_met', 'unverified']))),
  skipReason: Schema.optionalKey(Schema.String),
  createdAt: Timestamp,
  settledAt: Schema.optionalKey(Timestamp)
})

export type RunJudgement = (typeof RunJudgement)['Type']

export const RunDrift = Schema.Struct({
  runId: Id,
  reports: Schema.Array(DriftReport),
  boundaries: Schema.Array(RunBoundary),
  /** Oldest first. */
  judgements: Schema.Array(RunJudgement)
})

export type RunDrift = (typeof RunDrift)['Type']

export const RunDriftDismiss = Schema.Struct({
  reason: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2_000),
    Schema.isPattern(new RegExp('\\S', 'u'))
  )
})

export type RunDriftDismiss = (typeof RunDriftDismiss)['Type']
