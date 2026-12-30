import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'
import { Timestamp } from './common'
import { SkippedChoice } from './loop'
import { AgentEfforts } from './loop-layers'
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

/** Forward-compatible placeholder for a Source kind unknown to this decoder version. */
export const UnknownChoiceSource = Schema.Struct({
  kind: Schema.Literal('unknown')
})

export type UnknownChoiceSource = (typeof UnknownChoiceSource)['Type']

const KnownChoiceSourceKinds = new Set(['kit_agent', 'kit_fallback', 'model_routing', 'run_override', 'unknown'])

const KnownChoiceSource = Schema.Union([
  KitAgentChoiceSource,
  KitFallbackChoiceSource,
  ModelRoutingChoiceSource,
  RunOverrideChoiceSource,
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

/**
 * Immutable receipt stored on an agent StepAttempt recording the resolved Agent,
 * ordered launch candidates, and (once claimed) what was chosen and skipped.
 * Reported/ran models stay on the attempt and are never written here.
 */
export const ChoiceRecord = Schema.Struct({
  version: Schema.Literal(1),
  agent: ChoiceRecordAgent,
  candidates: Schema.Array(ChoiceRecordCandidate),
  claim: Schema.optionalKey(ChoiceRecordClaim)
})

export type ChoiceRecord = (typeof ChoiceRecord)['Type']
