import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'

export const AgentReportDimensions = ['agent', 'harness', 'model', 'effort'] as const

export const AgentReportDimension = Schema.Literals(AgentReportDimensions)

export type AgentReportDimension = (typeof AgentReportDimension)['Type']

export const AgentReportGroupKey = Schema.Struct({
  agent: Schema.optionalKey(Schema.String),
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String)
})

export type AgentReportGroupKey = (typeof AgentReportGroupKey)['Type']

export const AgentReportTokens = Schema.Struct({
  input: Schema.optionalKey(Schema.Finite),
  output: Schema.optionalKey(Schema.Finite),
  cached: Schema.optionalKey(Schema.Finite),
  reported: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unknown: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type AgentReportTokens = (typeof AgentReportTokens)['Type']

export const AgentReportLatency = Schema.Struct({
  medianMs: Schema.optionalKey(Schema.Finite),
  p90Ms: Schema.optionalKey(Schema.Finite),
  reported: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unknown: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type AgentReportLatency = (typeof AgentReportLatency)['Type']

export const AgentReportAttemptGroup = Schema.Struct({
  key: AgentReportGroupKey,
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  served: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  failed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  failedByReason: Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  tokens: AgentReportTokens,
  latency: AgentReportLatency,
  reportedModels: Schema.Array(Schema.String),
  findingFates: Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})

export type AgentReportAttemptGroup = (typeof AgentReportAttemptGroup)['Type']

export const AgentReportAttemptsToServe = Schema.Struct({
  median: Schema.optionalKey(Schema.Finite),
  p90: Schema.optionalKey(Schema.Finite),
  mean: Schema.optionalKey(Schema.Finite),
  reported: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type AgentReportAttemptsToServe = (typeof AgentReportAttemptsToServe)['Type']

export const AgentReportStepGroup = Schema.Struct({
  key: AgentReportGroupKey,
  steps: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  servedSteps: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  fallenBackSteps: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  fallbackUnknownSteps: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  fallbackRate: Schema.optionalKey(Schema.Finite),
  attemptsToServe: AgentReportAttemptsToServe,
  skipsByReason: Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})

export type AgentReportStepGroup = (typeof AgentReportStepGroup)['Type']

export const AgentReport = Schema.Struct({
  since: Timestamp,
  until: Schema.optionalKey(Timestamp),
  agent: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  exact: Schema.optionalKey(Schema.Boolean),
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  teamId: Schema.optionalKey(Id),
  by: Schema.Array(AgentReportDimension),
  groups: Schema.Array(AgentReportAttemptGroup),
  steps: Schema.Array(AgentReportStepGroup)
})

export type AgentReport = (typeof AgentReport)['Type']
