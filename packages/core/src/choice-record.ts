import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'
import { ClassifierModelMode, ClassifierModelUnknownReason, ClassifierStageKind } from './classifier'
import { Timestamp } from './common'
import { ExperimentArmRole, ExperimentArmUnavailableReason, ExperimentDesign } from './experiment'
import { FactSnapshot } from './facts'
import { SkippedChoice } from './loop'
import { AgentEfforts } from './loop-layers'
import { ModelProfileName, ModelProfileOwner } from './model-profile'
import { RoutingPosture, RoutingRole, StepRoutingSource, WorkDomain } from './model-routing'

/** Which Agent in the extends chain set each launch field of a Kit-declared candidate. */
export const KitAgentChoiceFields = Schema.Struct({
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String)
})

export type KitAgentChoiceFields = (typeof KitAgentChoiceFields)['Type']

export const KitAgentChoiceSource = Schema.Struct({
  kind: Schema.Literal('kit_agent'),
  kit: Schema.String,
  agent: Schema.String,
  fields: KitAgentChoiceFields
})

export type KitAgentChoiceSource = (typeof KitAgentChoiceSource)['Type']

export const KitFallbackChoiceSource = Schema.Struct({
  kind: Schema.Literal('kit_fallback'),
  kit: Schema.String,
  agent: Schema.String,
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type KitFallbackChoiceSource = (typeof KitFallbackChoiceSource)['Type']

/** Provenance for candidates produced by the shipped ADR-0114 dynamic model router or overrides. */
export const ModelRoutingChoiceSource = Schema.Struct({
  kind: Schema.Literal('model_routing'),
  source: StepRoutingSource,
  role: RoutingRole,
  domain: WorkDomain,
  posture: RoutingPosture
})

export type ModelRoutingChoiceSource = (typeof ModelRoutingChoiceSource)['Type']

/** Provenance for a candidate rewritten by `run.triggerJson.metadata.{harness,model}Override`. */
export const RunOverrideChoiceSource = Schema.Struct({
  kind: Schema.Literal('run_override')
})

export type RunOverrideChoiceSource = (typeof RunOverrideChoiceSource)['Type']

/** Provenance for an inline candidate declared by an Agent Rule. */
export const AgentRuleChoiceSource = Schema.Struct({
  kind: Schema.Literal('agent_rule'),
  ruleId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type AgentRuleChoiceSource = (typeof AgentRuleChoiceSource)['Type']

/** Provenance for a candidate expanded from a Model Profile. */
export const ProfileChoiceSource = Schema.Struct({
  kind: Schema.Literal('profile'),
  profileId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type ProfileChoiceSource = (typeof ProfileChoiceSource)['Type']

/** Provenance for an inline candidate declared by an Experiment arm. */
export const ExperimentArmChoiceSource = Schema.Struct({
  kind: Schema.Literal('experiment_arm'),
  experimentId: Schema.String,
  arm: Schema.String
})

export type ExperimentArmChoiceSource = (typeof ExperimentArmChoiceSource)['Type']

/** Forward-compatible placeholder for a Source kind unknown to this decoder version. */
export const UnknownChoiceSource = Schema.Struct({
  kind: Schema.Literal('unknown')
})

export type UnknownChoiceSource = (typeof UnknownChoiceSource)['Type']

const KnownChoiceSourceKinds = new Set([
  'kit_agent',
  'kit_fallback',
  'model_routing',
  'run_override',
  'agent_rule',
  'profile',
  'experiment_arm',
  'unknown'
])

const KnownChoiceSource = Schema.Union([
  KitAgentChoiceSource,
  KitFallbackChoiceSource,
  ModelRoutingChoiceSource,
  RunOverrideChoiceSource,
  AgentRuleChoiceSource,
  ProfileChoiceSource,
  ExperimentArmChoiceSource,
  UnknownChoiceSource
])

const RawUnknownChoiceSource = Schema.Struct({
  kind: Schema.String.check(Schema.makeFilter(kind => !KnownChoiceSourceKinds.has(kind)))
}).pipe(
  Schema.decodeTo(
    UnknownChoiceSource,
    SchemaTransformation.transform<{ readonly kind: 'unknown' }, { readonly kind: string }>({
      decode: () => ({ kind: 'unknown' as const }),
      encode: value => value
    })
  )
)

/**
 * Tagged union describing where a candidate originated. Known kinds validate strictly;
 * unrecognized future `kind` strings decode as `{ kind: 'unknown' }` without failing.
 */
export const ChoiceSource = Schema.Union([KnownChoiceSource, RawUnknownChoiceSource])

export type ChoiceSource = (typeof ChoiceSource)['Type']

export const ChoiceRecordAgent = Schema.Struct({
  id: Schema.String,
  kit: Schema.String,
  kitVersion: Schema.String,
  /** Agent ids running from the resolved Agent to its root Agent in the extends chain. */
  extendsChain: Schema.Array(Schema.String)
})

export type ChoiceRecordAgent = (typeof ChoiceRecordAgent)['Type']

export const ChoiceRecordCandidate = Schema.Struct({
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  source: ChoiceSource
})

export type ChoiceRecordCandidate = (typeof ChoiceRecordCandidate)['Type']

export const ChoiceRecordChosen = Schema.Struct({
  harness: Schema.String,
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  effortIgnored: Schema.optionalKey(Schema.Literal(true)),
  /** Omitted when the launched model id matches `model` (unrewritten). */
  launchedModelId: Schema.optionalKey(Schema.String)
})

export type ChoiceRecordChosen = (typeof ChoiceRecordChosen)['Type']

export const ChoiceRecordClaim = Schema.Struct({
  chosenIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  chosen: ChoiceRecordChosen,
  skipped: Schema.Array(SkippedChoice),
  runnerId: Schema.String,
  claimedAt: Timestamp
})

export type ChoiceRecordClaim = (typeof ChoiceRecordClaim)['Type']

export const ChoiceRecordRuleField = Schema.Literals(['candidates', 'effort', 'skills', 'instructions'])

export type ChoiceRecordRuleField = (typeof ChoiceRecordRuleField)['Type']

/** An Agent Rule revision that matched and applied (or was evaluated conditionally) when building a Step's candidates. */
export const ChoiceRecordRule = Schema.Struct({
  ruleId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  owner: ModelProfileOwner,
  fields: Schema.Array(ChoiceRecordRuleField),
  /** Present on conditional rules considered at Step start: whether the Fact predicate matched. */
  matched: Schema.optionalKey(Schema.Boolean),
  /** True when all candidates declared by this rule were dropped for data-terms consent (ADR-0117). */
  candidatesDropped: Schema.optionalKey(Schema.Literal(true)),
  /** Skills named by this rule that were skipped because no Kit provides them. */
  skippedSkills: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Reason a rule was skipped without evaluating (e.g. `tag_fact_for_classifier` for classification Steps). */
  skippedReason: Schema.optionalKey(Schema.String)
})

export type ChoiceRecordRule = (typeof ChoiceRecordRule)['Type']

/** Provenance reason recorded when a Classifier stage ran for a conditional rule. */
export const ChoiceRecordClassifierReason = Schema.Struct({
  stage: ClassifierStageKind,
  code: Schema.String,
  labels: Schema.optionalKey(Schema.Array(Schema.String)),
  ignoredLabels: Schema.optionalKey(Schema.Array(Schema.String)),
  entryIndex: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  tentativeTags: Schema.optionalKey(Schema.Array(Schema.String)),
  facts: Schema.optionalKey(Schema.Array(Schema.String)),
  repoBinding: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(ClassifierModelMode),
  unknownReason: Schema.optionalKey(ClassifierModelUnknownReason),
  reason: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  by: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.String),
  classifierRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export type ChoiceRecordClassifierReason = (typeof ChoiceRecordClassifierReason)['Type']

export const ClassifierWaitOutcomes = [
  'cached',
  'waited',
  'not_needed',
  'held',
  'no_runner',
  'failed',
  'time_budget'
] as const

export const ClassifierWaitOutcome = Schema.Literals(ClassifierWaitOutcomes)

export type ClassifierWaitOutcome = (typeof ClassifierWaitOutcome)['Type']

/** A Model Profile revision expanded into concrete candidates at Step start. */
export const ChoiceRecordProfile = Schema.Struct({
  name: ModelProfileName,
  profileId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  owner: ModelProfileOwner
})

export type ChoiceRecordProfile = (typeof ChoiceRecordProfile)['Type']

/** Experiment treatment recorded on a StepAttempt's Choice Record and launch record. */
export const ChoiceRecordArm = Schema.Struct({
  experimentId: Schema.String,
  arm: Schema.NullOr(Schema.String),
  design: ExperimentDesign,
  role: ExperimentArmRole,
  pinnedProfiles: Schema.optionalKey(Schema.Array(ChoiceRecordProfile)),
  /** Set to `arm_unavailable` when a matched live attempt fell back to another choice at claim time. */
  unavailableReason: Schema.optionalKey(ExperimentArmUnavailableReason),
  /** True when a guardrail veto moved this unit's Step from challenger to baseline. */
  vetoed: Schema.optionalKey(Schema.Literal(true)),
  /** Assigned arm prior to veto redirection, when different from `arm`. */
  assignedArm: Schema.optionalKey(Schema.String),
  /** Canary step index (0-based) or 0 for split when the unit was assigned. */
  stepIndex: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})

export type ChoiceRecordArm = (typeof ChoiceRecordArm)['Type']

/** Provenance for a Classifier evaluated at Step start because a considered rule referenced its `tag.*` Fact. */
export const ChoiceRecordClassifier = Schema.Struct({
  classifierId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  stage: Schema.optionalKey(ClassifierStageKind),
  tags: Schema.Union([Schema.Literal('unknown'), Schema.Array(Schema.String)]),
  reasons: Schema.Array(ChoiceRecordClassifierReason),
  inputHash: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  tentativeTags: Schema.optionalKey(Schema.Array(Schema.String)),
  headSha: Schema.optionalKey(Schema.String),
  waitOutcome: Schema.optionalKey(ClassifierWaitOutcome),
  /** Ranked neighbour Task ids included as few-shot examples when shaping the model stage input (KIT-890). */
  exampleIds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Experiment arm assigned to the Classifier model stage (e.g. `neighbourExamples` on/off, KIT-891). */
  arm: Schema.optionalKey(ChoiceRecordArm)
})

export type ChoiceRecordClassifier = (typeof ChoiceRecordClassifier)['Type']

/**
 * Immutable receipt stored on an agent StepAttempt recording the resolved Agent,
 * ordered launch candidates, applied/evaluated rules, Profiles, Facts read by rule predicates,
 * Classifier provenance, Experiment arm treatment, and (once claimed) what was chosen and skipped.
 * Reported/ran models stay on the attempt and are never written here.
 */
export const ChoiceRecord = Schema.Struct({
  version: Schema.Literal(1),
  agent: ChoiceRecordAgent,
  candidates: Schema.Array(ChoiceRecordCandidate),
  rules: Schema.optionalKey(Schema.Array(ChoiceRecordRule)),
  profiles: Schema.optionalKey(Schema.Array(ChoiceRecordProfile)),
  facts: Schema.optionalKey(FactSnapshot),
  classifiers: Schema.optionalKey(Schema.Array(ChoiceRecordClassifier)),
  arm: Schema.optionalKey(ChoiceRecordArm),
  claim: Schema.optionalKey(ChoiceRecordClaim)
})

export type ChoiceRecord = (typeof ChoiceRecord)['Type']
