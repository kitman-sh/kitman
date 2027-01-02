import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as SchemaIssue from 'effect/SchemaIssue'
import type { JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import type { FactPredicate } from './facts'
import { ActorType, Id, Timestamp } from './common'
import { AgentEfforts } from './loop-layers'
import { isDate } from './schema'

export const ProposalStatuses = [
  'proposed',
  'in_review',
  'approved',
  'rejected',
  'applied',
  'reverted',
  'superseded',
  'canceled'
] as const

export const KitMarketplaceProposalTargetTypes = [
  'kit_source',
  'kit_version',
  'kit_installation',
  'kit_activation',
  'kit_trust_policy'
] as const

export const ProposalTargetTypes = [
  'memory',
  'kit',
  'agent_environment_policy',
  'agent_rule',
  'model_profile',
  'classifier',
  'decision',
  'task',
  'team_context',
  'context_relevance',
  'mission',
  ...KitMarketplaceProposalTargetTypes
] as const

export const ProposalRiskLevels = ['low', 'medium', 'high'] as const

export const ProposalApprovalPolicyModes = [
  'auto_approve_low_risk',
  'require_other_team_member',
  'require_workspace_owner_or_admin'
] as const

export const ProposalPolicyViolationCodes = [
  'autonomous_self_approval',
  'self_capability_escalation',
  'missing_required_approval',
  'unsafe_payload',
  'target_conflict'
] as const

const ProposalPolicyViolationSeverities = ['warning', 'blocking'] as const

const ProposalCheckKinds = ['schema', 'policy', 'preflight', 'conflict', 'safety'] as const

const ProposalCheckStatuses = ['pending', 'passed', 'failed', 'warning', 'skipped'] as const

const ProposalApplicationActions = ['applied', 'rejected', 'reverted'] as const

const ProposalRenderedDiffFormats = ['summary', 'field_diff', 'markdown'] as const

const ProposalRenderedDiffSectionRisks = ['low', 'medium', 'high'] as const

const ProposalRenderedDiffRefKinds = [
  'memory',
  'kit',
  'loop',
  'agent',
  'agent_environment_policy',
  'agent_rule',
  'model_profile',
  'classifier',
  'experiment',
  'decision',
  'task',
  'team_context',
  'context_relevance',
  'mission',
  'vision',
  ...KitMarketplaceProposalTargetTypes,
  'session',
  'step_attempt',
  'change_request'
] as const

const ForbiddenProposalNormalizedKeys = [
  'raw_code',
  'source_code',
  'raw_source',
  'source_snapshot',
  'source_archive',
  'file_content',
  'raw_diff',
  'diff',
  'patch',
  'raw_patch',
  'raw_log',
  'raw_logs',
  'terminal_log',
  'raw_terminal_log',
  'stdout',
  'stderr',
  'raw_stdout',
  'raw_stderr',
  'transcript',
  'raw_transcript',
  'raw_provider_payload',
  'provider_payload',
  'provider_webhook_payload',
  'raw_webhook',
  'provider_comment_body',
  'comment_body',
  'raw_comment',
  'raw_comments',
  'token',
  'access_token',
  'refresh_token',
  'password',
  'private_key',
  'secret',
  'secret_value',
  'client_secret',
  'api_key',
  'authorization',
  'cookie',
  'durable_asset_url',
  'asset_url',
  'download_url',
  'upload_url',
  'presigned_url',
  'signed_url'
] as const

const ForbiddenProposalNormalizedKeySet = new Set<string>(ForbiddenProposalNormalizedKeys)

const ProposalSafePayloadKeyPattern = `^(?!(?:${proposalForbiddenKeyVariants().map(escapeRegExp).join('|')})$).+$`

const ProposalForbiddenContentPattern =
  'sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|\\bBearer\\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+|[dD][iI][fF][fF]\\s+--git|[rR][aA][wW]\\s+(?:[tT][eE][rR][mM][iI][nN][aA][lL]\\s+)?[lL][oO][gG]s?|[tT][eE][rR][mM][iI][nN][aA][lL]\\s+[oO][uU][tT][pP][uU][tT]|[rR][aA][wW]\\s+[tT][rR][aA][nN][sS][cC][rR][iI][pP][tT]s?|[sS][oO][uU][rR][cC][eE]\\s+[cC][oO][dD][eE]|[fF][iI][lL][eE]\\s+[cC][oO][nN][tT][eE][nN][tT]'

const ProposalSafeStringPattern = `^(?!.*(?:${ProposalForbiddenContentPattern})).*$`

export const ProposalStatus = Schema.Literals(ProposalStatuses)

export const ProposalTargetType = Schema.Literals(ProposalTargetTypes)

export const ProposalRiskLevel = Schema.Literals(ProposalRiskLevels)

const ProposalApprovalPolicyMode = Schema.Literals(ProposalApprovalPolicyModes)

const ProposalPolicyViolationCode = Schema.Literals(ProposalPolicyViolationCodes)

const ProposalPolicyViolationSeverity = Schema.Literals(ProposalPolicyViolationSeverities)

export const ProposalCheckKind = Schema.Literals(ProposalCheckKinds)

export const ProposalCheckStatus = Schema.Literals(ProposalCheckStatuses)

export const ProposalApplicationAction = Schema.Literals(ProposalApplicationActions)

const ProposalRenderedDiffFormat = Schema.Literals(ProposalRenderedDiffFormats)

const ProposalRenderedDiffSectionRisk = Schema.Literals(ProposalRenderedDiffSectionRisks)

const ProposalRenderedDiffRefKind = Schema.Literals(ProposalRenderedDiffRefKinds)

export const ProposalSafeString = Schema.String.check(
  Schema.isMaxLength(4000),
  Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
)

const ProposalSafeMetadataScalar = Schema.Union([ProposalSafeString, Schema.Finite, Schema.Boolean, Schema.Null])

const ProposalSafeMetadataValue = Schema.Union([
  ProposalSafeMetadataScalar,
  Schema.Array(ProposalSafeMetadataScalar).check(Schema.isMaxLength(100))
])

export const ProposalSafeMetadata = Schema.Record(
  Schema.String.check(Schema.isMinLength(1), Schema.isPattern(new RegExp(ProposalSafePayloadKeyPattern, 'u'))),
  ProposalSafeMetadataValue
)

const MissionProposalText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4000),
  Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
)

/** A proposed Mission for a Vision; the accepted revision is the Mission's scope, rationale and Team. */
export const MissionProposalDiff = Schema.Struct({
  name: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
    Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
  ),
  promise: MissionProposalText,
  scope: Schema.Struct({
    in: Schema.Array(MissionProposalText).check(Schema.isMaxLength(100)),
    out: Schema.Array(MissionProposalText).check(Schema.isMaxLength(100))
  }),
  rationale: MissionProposalText,
  /** The Vision's measures it serves, which the rationale names. */
  measureIds: Schema.Array(Id).check(Schema.isMaxLength(100)),
  /** 1 is first. */
  rank: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** The Team whose Plan plans it. */
  teamId: Id,
  targetDate: Schema.optionalKey(Schema.String.check(isDate))
})

// Leaf mirrors of ModelProfile / AgentRule schemas so proposal.ts stays acyclic
// (loop.ts imports ProposalApprovalPolicy from proposal.ts, while runner.ts imports loop.ts).
const ProposalModelChoiceOwner = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id)
})

const ProposalModelProfileName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
)

const ProposalModelProfileHarness = Schema.Literals(['claude', 'codex', 'pi', 'opencode', 'antigravity'])

const ProposalAgentRuleIdentifier = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))

const ProposalAgentRuleAgentMatch = Schema.Union([
  ProposalAgentRuleIdentifier,
  Schema.Array(ProposalAgentRuleIdentifier).check(Schema.isMinLength(1))
])

const ProposalAgentRuleFactPredicate: Schema.Codec<FactPredicate> = Schema.declareConstructor<FactPredicate>()(
  [],
  () => (value, _self, options) =>
    isRecord(value)
      ? // SAFETY: full closed-operator validation runs via AgentRuleFactPredicate / validateAgentRuleMatchIn.
        Effect.succeed(value as FactPredicate)
      : Effect.fail(new SchemaIssue.InvalidValue({ message: 'FactPredicate must be an object' }, value, options)),
  {
    expected: 'AgentRuleFactPredicate',
    toJsonSchema: () => ({
      type: 'object',
      description: 'Closed typed FactPredicate over platform, work.*, and tag.* Facts.'
    })
  }
)

const ProposalAgentRuleMatch = Schema.Struct({
  agent: Schema.optionalKey(ProposalAgentRuleAgentMatch),
  role: Schema.optionalKey(ProposalAgentRuleIdentifier),
  loop: Schema.optionalKey(ProposalAgentRuleIdentifier),
  facts: Schema.optionalKey(ProposalAgentRuleFactPredicate)
})

const ProposalAgentRuleInlineChoice = Schema.Struct({
  harness: ProposalModelProfileHarness,
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts))
})

const ProposalAgentRuleCandidate = Schema.Union([ProposalModelProfileName, ProposalAgentRuleInlineChoice])

const ProposalAgentRuleSkillsPatch = Schema.Struct({
  add: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)))),
  remove: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))))
})

const ProposalAgentRuleInstructionPatch = Schema.Struct({
  section: Schema.String.check(Schema.isPattern(/^## \S[^\r\n]*$/u), Schema.isMaxLength(200)),
  mode: Schema.Literals(['append', 'replace']),
  text: Schema.String.check(Schema.isMaxLength(20_000))
})

const ProposalAgentRuleSet = Schema.Struct({
  candidates: Schema.optionalKey(Schema.Array(ProposalAgentRuleCandidate).check(Schema.isMinLength(1))),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  skills: Schema.optionalKey(ProposalAgentRuleSkillsPatch),
  instructions: Schema.optionalKey(Schema.Array(ProposalAgentRuleInstructionPatch).check(Schema.isMinLength(1)))
})

/** Proposed fields for revising an existing Model Profile; omitted fields remain unchanged, `null` clears optional fields. */
export const ModelProfileProposalFields = Schema.Struct({
  harness: Schema.optionalKey(ProposalModelProfileHarness),
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  effort: Schema.optionalKey(Schema.NullOr(Schema.Literals(AgentEfforts))),
  contextWindow: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))))
})

/** A proposed Model Profile revision pinned to `baseRevision` (ADR-0145). */
export const ModelProfileProposalDiff = Schema.Struct({
  owner: ProposalModelChoiceOwner,
  profileId: Id,
  name: ProposalModelProfileName,
  baseRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  fields: ModelProfileProposalFields,
  /** Optional Experiment provenance that produced this Proposal. */
  experimentId: Schema.optionalKey(Id),
  arm: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  qualifies: Schema.optionalKey(Schema.Boolean),
  source: Schema.optionalKey(Schema.Literals(['auto', 'manual']))
})

/** A proposed Agent Rule revision (or new rule when `ruleId` is omitted and `baseRevision` is 0) (ADR-0145). */
export const AgentRuleProposalDiff = Schema.Struct({
  owner: ProposalModelChoiceOwner,
  ruleId: Schema.optionalKey(Id),
  match: ProposalAgentRuleMatch,
  baseRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  set: ProposalAgentRuleSet,
  /** Optional Experiment provenance that produced this Proposal. */
  experimentId: Schema.optionalKey(Id),
  arm: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  qualifies: Schema.optionalKey(Schema.Boolean),
  source: Schema.optionalKey(Schema.Literals(['auto', 'manual']))
}).check(
  Schema.makeFilter(
    diff => diff.ruleId !== undefined || diff.baseRevision === 0 || 'baseRevision must be 0 when ruleId is omitted',
    { expected: 'baseRevision to be 0 when ruleId is omitted' }
  )
)

/** A proposed Classifier revision setting the model stage to `live`, pinned to `baseRevision` (ADR-0145). */
export const ClassifierProposalDiff = Schema.Struct({
  owner: ProposalModelChoiceOwner,
  classifierId: Id,
  name: ProposalModelProfileName,
  baseRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  mode: Schema.Literal('live'),
  /** Optional Experiment provenance that produced this Proposal. */
  experimentId: Schema.optionalKey(Id),
  arm: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  qualifies: Schema.optionalKey(Schema.Boolean),
  source: Schema.optionalKey(Schema.Literals(['auto', 'manual']))
})

export const ProposalPayload = Schema.Struct({
  memory: Schema.optionalKey(ProposalSafeMetadata),
  kit: Schema.optionalKey(ProposalSafeMetadata),
  kit_source: Schema.optionalKey(ProposalSafeMetadata),
  kit_version: Schema.optionalKey(ProposalSafeMetadata),
  kit_installation: Schema.optionalKey(ProposalSafeMetadata),
  kit_activation: Schema.optionalKey(ProposalSafeMetadata),
  kit_trust_policy: Schema.optionalKey(ProposalSafeMetadata),
  agent_environment_policy: Schema.optionalKey(ProposalSafeMetadata),
  agent_rule: Schema.optionalKey(AgentRuleProposalDiff),
  model_profile: Schema.optionalKey(ModelProfileProposalDiff),
  classifier: Schema.optionalKey(ClassifierProposalDiff),
  decision: Schema.optionalKey(ProposalSafeMetadata),
  task: Schema.optionalKey(ProposalSafeMetadata),
  team_context: Schema.optionalKey(ProposalSafeMetadata),
  context_relevance: Schema.optionalKey(ProposalSafeMetadata),
  mission: Schema.optionalKey(MissionProposalDiff)
})

export const ProposalTargetRef = Schema.Struct({
  type: ProposalTargetType,
  id: Schema.optionalKey(Id),
  scopeType: Schema.optionalKey(
    Schema.Union([Schema.Literal('workspace'), Schema.Literal('team'), Schema.Literal('task'), Schema.Literal('kit')])
  ),
  scopeId: Schema.optionalKey(Id)
})

export const ProposalApprovalPolicy = Schema.Struct({
  mode: ProposalApprovalPolicyMode,
  requireDifferentApprover: Schema.optionalKey(Schema.Boolean),
  autonomousAgentApprovalAllowed: Schema.Literal(false),
  deniedViolationCodes: Schema.Array(ProposalPolicyViolationCode)
})

export const ProposalPolicyViolation = Schema.Struct({
  code: ProposalPolicyViolationCode,
  severity: ProposalPolicyViolationSeverity,
  message: ProposalSafeString,
  actorId: Schema.optionalKey(Id),
  target: Schema.optionalKey(ProposalTargetRef),
  metadata: Schema.optionalKey(ProposalSafeMetadata)
})

const ProposalRenderedDiffRef = Schema.Struct({
  kind: ProposalRenderedDiffRefKind,
  id: Schema.optionalKey(Id),
  externalId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  url: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  title: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)))
})

const ProposalRenderedDiffSection = Schema.Struct({
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
  ),
  beforeSummary: Schema.optionalKey(ProposalSafeString),
  afterSummary: Schema.optionalKey(ProposalSafeString),
  risk: ProposalRenderedDiffSectionRisk
})

export const ProposalRenderedDiff = Schema.Struct({
  format: ProposalRenderedDiffFormat,
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
  ),
  summary: ProposalSafeString,
  sections: Schema.Array(ProposalRenderedDiffSection),
  refs: Schema.Array(ProposalRenderedDiffRef)
})

export const ProposalRiskSummary = Schema.Struct({
  level: ProposalRiskLevel,
  summary: ProposalSafeString,
  reasons: Schema.Array(ProposalSafeString)
})

export const Proposal = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Schema.optionalKey(Id),
  target: ProposalTargetRef,
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
  ),
  summary: ProposalSafeString,
  status: ProposalStatus,
  riskLevel: ProposalRiskLevel,
  approvalPolicy: ProposalApprovalPolicy,
  proposedByActorType: ActorType,
  proposedByActorId: Id,
  delegatedByUserId: Schema.optionalKey(Id),
  /** The Mission an applied mission Proposal created. */
  missionId: Schema.optionalKey(Id),
  /** A Vision's PM filed it, whichever of its PM Runs `proposedByActorId` names. */
  author: Schema.optionalKey(Schema.Struct({ kind: Schema.Literal('pm'), visionId: Id })),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const ProposalRevision = Schema.Struct({
  id: Id,
  proposalId: Id,
  revisionNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  payload: ProposalPayload,
  renderedDiff: ProposalRenderedDiff,
  riskSummary: ProposalRiskSummary,
  createdByActorType: ActorType,
  createdByActorId: Id,
  createdAt: Timestamp
})

export const ProposalCommentAnchor = Schema.Struct({
  path: Schema.Array(
    Schema.String.check(Schema.isMinLength(1), Schema.isPattern(new RegExp(ProposalSafePayloadKeyPattern, 'u')))
  ),
  label: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
    )
  )
})

export const ProposalComment = Schema.Struct({
  id: Id,
  proposalId: Id,
  revisionId: Schema.optionalKey(Id),
  body: ProposalSafeString,
  anchor: Schema.optionalKey(ProposalCommentAnchor),
  actorType: ActorType,
  actorId: Id,
  delegatedByUserId: Schema.optionalKey(Id),
  createdAt: Timestamp
})

export const ProposalCheck = Schema.Struct({
  id: Id,
  proposalId: Id,
  revisionId: Schema.optionalKey(Id),
  kind: ProposalCheckKind,
  status: ProposalCheckStatus,
  summary: ProposalSafeString,
  details: Schema.optionalKey(ProposalSafeMetadata),
  createdAt: Timestamp
})

export const ProposalApplication = Schema.Struct({
  id: Id,
  proposalId: Id,
  revisionId: Id,
  action: ProposalApplicationAction,
  target: ProposalTargetRef,
  appliedByActorType: ActorType,
  appliedByActorId: Id,
  targetVersionBefore: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(240),
      Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
    )
  ),
  targetVersionAfter: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(240),
      Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
    )
  ),
  rollbackRef: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(240),
      Schema.isPattern(new RegExp(ProposalSafeStringPattern, 'u'))
    )
  ),
  appliedAt: Timestamp
})

export function findForbiddenProposalPayloadPath<ValueType>(
  value: ValueType,
  path: readonly string[] = []
): readonly string[] | undefined {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const childPath = findForbiddenProposalPayloadPath(value[index], [...path, String(index)])

      if (childPath !== undefined) return childPath
    }

    return undefined
  }

  if (!isRecord(value)) return undefined

  for (const [key, child] of Object.entries(value)) {
    if (ForbiddenProposalNormalizedKeySet.has(normalizeProposalPayloadKey(key))) return [...path, key]
    const childPath = findForbiddenProposalPayloadPath(child, [...path, key])

    if (childPath !== undefined) return childPath
  }

  return undefined
}

export function isKitMarketplaceProposalTargetType(
  value: ProposalTargetType
): value is (typeof KitMarketplaceProposalTargetTypes)[number] {
  return RuntimeType.isOneOf(KitMarketplaceProposalTargetTypes, value)
}

type ProposalInputObject = { readonly [key: string]: JsonValue }

function isRecord<ValueType>(value: ValueType): value is ValueType & ProposalInputObject {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

function normalizeProposalPayloadKey(key: string) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

function proposalForbiddenKeyVariants() {
  return ForbiddenProposalNormalizedKeys.flatMap(key => {
    const camel = key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())
    const kebab = key.replaceAll('_', '-')

    return [key, camel, kebab]
  })
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export type ProposalStatus = (typeof ProposalStatus)['Type']

export type ProposalTargetType = (typeof ProposalTargetType)['Type']

export type ProposalRiskLevel = (typeof ProposalRiskLevel)['Type']

type ProposalApprovalPolicyMode = (typeof ProposalApprovalPolicyMode)['Type']

type ProposalPolicyViolationCode = (typeof ProposalPolicyViolationCode)['Type']

type ProposalPolicyViolationSeverity = (typeof ProposalPolicyViolationSeverity)['Type']

export type ProposalCheckKind = (typeof ProposalCheckKind)['Type']

export type ProposalCheckStatus = (typeof ProposalCheckStatus)['Type']

export type ProposalApplicationAction = (typeof ProposalApplicationAction)['Type']

type ProposalRenderedDiffFormat = (typeof ProposalRenderedDiffFormat)['Type']

type ProposalRenderedDiffSectionRisk = (typeof ProposalRenderedDiffSectionRisk)['Type']

type ProposalRenderedDiffRefKind = (typeof ProposalRenderedDiffRefKind)['Type']

export type ProposalPayload = (typeof ProposalPayload)['Type']

export type MissionProposalDiff = (typeof MissionProposalDiff)['Type']

export type ModelProfileProposalFields = (typeof ModelProfileProposalFields)['Type']

export type ModelProfileProposalDiff = (typeof ModelProfileProposalDiff)['Type']

export type AgentRuleProposalDiff = (typeof AgentRuleProposalDiff)['Type']

export type ClassifierProposalDiff = (typeof ClassifierProposalDiff)['Type']

export type ProposalSafeMetadata = (typeof ProposalSafeMetadata)['Type']

export type ProposalTargetRef = (typeof ProposalTargetRef)['Type']

export type ProposalApprovalPolicy = (typeof ProposalApprovalPolicy)['Type']

export type ProposalPolicyViolation = (typeof ProposalPolicyViolation)['Type']

type ProposalRenderedDiffRef = (typeof ProposalRenderedDiffRef)['Type']

type ProposalRenderedDiffSection = (typeof ProposalRenderedDiffSection)['Type']

export type ProposalRenderedDiff = (typeof ProposalRenderedDiff)['Type']

export type ProposalRiskSummary = (typeof ProposalRiskSummary)['Type']

export type Proposal = (typeof Proposal)['Type']

export type ProposalRevision = (typeof ProposalRevision)['Type']

export type ProposalCommentAnchor = (typeof ProposalCommentAnchor)['Type']

export type ProposalComment = (typeof ProposalComment)['Type']

export type ProposalCheck = (typeof ProposalCheck)['Type']

export type ProposalApplication = (typeof ProposalApplication)['Type']
