import {
  canonicalAgentRuleMatch,
  createId,
  DefaultExperimentErrorRate,
  evaluateArmQualification,
  findForbiddenProposalPayloadPath,
  formatAgentRuleMatch,
  formatExperimentProposalBody,
  isClassifierAgreementExperiment,
  isClassifierArmSet,
  isKnownHarness,
  isSimilarArmSet,
  normalizeAgentRuleMatch,
  parseClassifierAgreementExperimentId,
  PinnedHarnessIds,
  type AgentRuleCandidate,
  type AgentRuleMatch,
  type AgentRuleOwner,
  type AgentRuleProposalDiff,
  type AgentRuleSet,
  type ClassifierModelStage,
  type ClassifierProposalDiff,
  type ClassifierStage,
  type Experiment,
  type ExperimentArm,
  type ExperimentMatch,
  type ExperimentVerdictSummary,
  type ModelProfileOwner,
  type ModelProfileProposalDiff,
  type ModelProfileProposalFields,
  type ProposalApprovalPolicy,
  type ProposalPayload,
  type ProposalRenderedDiff,
  type ProposalRiskSummary,
  type ProposalTargetRef
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  agentRuleRevisions,
  agentRules,
  classifierRevisions,
  classifiers,
  modelProfileRevisions,
  modelProfiles,
  proposalRevisions,
  proposals
} from '@kitman/db'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import {
  evaluateAgentRuleFlagsIn,
  lockModelChoiceConfig,
  resolveAgentRuleFlagNotificationsIn,
  validateAgentRuleMatchIn,
  validateAgentRuleSetIn
} from './agent-rule'
import {
  classifierAgreementChallengerRevision,
  startClassifierAgreementExperimentIn,
  stopRunningClassifierAgreementExperimentsIn
} from './classifier-agreement-experiment'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import type { Transaction } from './program-run/agent-step-unit'

type Reader = KitmanDbValue | Transaction

const experimentProposalApprovalPolicy: ProposalApprovalPolicy = {
  mode: 'require_workspace_owner_or_admin',
  autonomousAgentApprovalAllowed: false,
  deniedViolationCodes: ['autonomous_self_approval']
}

const lockExperimentProposal = (tx: Transaction, experimentId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`experiment_proposal:${experimentId}`}, 0))`)

const ownerWhereModelProfile = (owner: ModelProfileOwner) =>
  and(
    eq(modelProfiles.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(modelProfiles.teamId) : eq(modelProfiles.teamId, owner.teamId)
  )

const ownerWhereAgentRule = (owner: AgentRuleOwner) =>
  and(
    eq(agentRules.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(agentRules.teamId) : eq(agentRules.teamId, owner.teamId)
  )

const ownerWhereClassifier = (owner: ModelProfileOwner) =>
  and(
    eq(classifiers.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(classifiers.teamId) : eq(classifiers.teamId, owner.teamId)
  )

const sortJsonValue = (node: RuntimeType.JsonValue): RuntimeType.JsonValue => {
  if (Array.isArray(node)) return node.map(sortJsonValue)

  if (RuntimeType.isJsonObject(node)) {
    const sorted: { [key: string]: RuntimeType.JsonValue } = {}

    for (const key of Object.keys(node).sort((left, right) => left.localeCompare(right))) {
      const entry = node[key]

      if (entry !== undefined) sorted[key] = sortJsonValue(entry)
    }

    return sorted
  }

  return node
}

const canonicalJson = (value: RuntimeType.JsonValue | undefined): string =>
  value === undefined ? 'undefined' : JSON.stringify(sortJsonValue(value))

const experimentMatchToAgentRuleMatch = (match: ExperimentMatch): AgentRuleMatch =>
  normalizeAgentRuleMatch({
    ...(match.agent === undefined ? undefined : { agent: match.agent }),
    ...(match.role === undefined ? undefined : { role: match.role }),
    ...(match.loop === undefined ? undefined : { loop: match.loop }),
    ...(match.facts === undefined ? undefined : { facts: match.facts })
  })

const diffOnlyInSingleProfile = (
  baselineSet: AgentRuleSet,
  armSet: AgentRuleSet
): { readonly profileName: string; readonly replacement: AgentRuleCandidate } | undefined => {
  if (canonicalJson(baselineSet.effort) !== canonicalJson(armSet.effort)) return undefined

  if (canonicalJson(baselineSet.skills) !== canonicalJson(armSet.skills)) return undefined

  if (canonicalJson(baselineSet.instructions) !== canonicalJson(armSet.instructions)) return undefined

  const baseCandidates = baselineSet.candidates
  const armCandidates = armSet.candidates

  if (baseCandidates === undefined || armCandidates === undefined) return undefined

  if (baseCandidates.length === 0 || baseCandidates.length !== armCandidates.length) return undefined

  const diffIndices: number[] = []

  for (let index = 0; index < baseCandidates.length; index += 1) {
    if (canonicalJson(baseCandidates[index]) !== canonicalJson(armCandidates[index])) {
      diffIndices.push(index)
    }
  }

  if (diffIndices.length !== 1) return undefined

  const idx = diffIndices[0]

  if (idx === undefined) return undefined

  const baseCandidate = baseCandidates[idx]
  const replacement = armCandidates[idx]

  if (!RuntimeType.isString(baseCandidate) || replacement === undefined) return undefined

  return {
    profileName: baseCandidate,
    replacement
  }
}

const truncate = (value: string, max: number): string => (value.length <= max ? value : `${value.slice(0, max - 3)}...`)

const summarizeModelProfileFields = (fields: ModelProfileProposalFields): string => {
  const parts: string[] = []

  if (fields.harness !== undefined) parts.push(`harness=${fields.harness}`)

  if (fields.model !== undefined) parts.push(`model=${fields.model}`)

  if (fields.effort !== undefined) parts.push(`effort=${fields.effort === null ? 'none' : fields.effort}`)

  if (fields.contextWindow !== undefined) {
    parts.push(`contextWindow=${fields.contextWindow === null ? 'none' : String(fields.contextWindow)}`)
  }

  return parts.length === 0 ? 'no field changes' : parts.join(', ')
}

const summarizeAgentRuleSet = (set: AgentRuleSet): string => {
  const parts: string[] = []

  if (set.candidates !== undefined) {
    parts.push(
      `candidates=[${set.candidates
        .map(candidate =>
          RuntimeType.isString(candidate)
            ? candidate
            : `${candidate.harness}${candidate.model === undefined ? '' : `/${candidate.model}`}${candidate.effort === undefined ? '' : `:${candidate.effort}`}`
        )
        .join(', ')}]`
    )
  }

  if (set.effort !== undefined) parts.push(`effort=${set.effort}`)

  if (set.skills !== undefined) {
    if (set.skills.add !== undefined && set.skills.add.length > 0) parts.push(`skills+=[${set.skills.add.join(', ')}]`)

    if (set.skills.remove !== undefined && set.skills.remove.length > 0) {
      parts.push(`skills-=[${set.skills.remove.join(', ')}]`)
    }
  }

  if (set.instructions !== undefined) {
    parts.push(`instructions=${set.instructions.map(patch => `${patch.mode} ${patch.section}`).join(', ')}`)
  }

  return parts.length === 0 ? 'empty set' : parts.join(', ')
}

export interface ExperimentProposalActor {
  readonly actorType: 'human' | 'delegated_agent' | 'agent'
  readonly actorId: string
  readonly delegatedByUserId?: string | null | undefined
}

export interface OpenExperimentProposalResult {
  readonly proposalId: string
  readonly revisionId: string
  readonly targetType: 'model_profile' | 'agent_rule' | 'classifier'
  readonly targetId: string | null
  readonly qualifies: boolean
  readonly qualificationReasons: readonly string[]
  readonly alreadyExisted: boolean
}

const findExistingAutoProposalIn = (
  db: Reader,
  workspaceId: string,
  experimentId: string
): Effect.Effect<
  | {
      readonly proposalId: string
      readonly revisionId: string
      readonly targetType: 'model_profile' | 'agent_rule' | 'classifier'
      readonly targetId: string | null
      readonly qualifies: boolean
    }
  | undefined,
  Error
> =>
  Effect.gen(function* () {
    const result = yield* db.execute<{
      readonly proposal_id: string
      readonly revision_id: string
      readonly target_type: 'model_profile' | 'agent_rule' | 'classifier'
      readonly target_id: string | null
      readonly qualifies: boolean | null
    }>(sql`
      SELECT
        p.id AS proposal_id,
        pr.id AS revision_id,
        p.target_type,
        p.target_id,
        COALESCE(
          (pr.payload_json->'model_profile'->>'qualifies')::boolean,
          (pr.payload_json->'agent_rule'->>'qualifies')::boolean,
          (pr.payload_json->'classifier'->>'qualifies')::boolean
        ) AS qualifies
      FROM ${proposals} p
      INNER JOIN ${proposalRevisions} pr
        ON pr.proposal_id = p.id
        AND pr.revision_number = 1
      WHERE p.workspace_id = ${workspaceId}
        AND p.target_type IN ('agent_rule', 'model_profile', 'classifier')
        AND (
          (pr.payload_json->'model_profile'->>'experimentId' = ${experimentId}
            AND pr.payload_json->'model_profile'->>'source' = 'auto')
          OR (pr.payload_json->'agent_rule'->>'experimentId' = ${experimentId}
            AND pr.payload_json->'agent_rule'->>'source' = 'auto')
          OR (pr.payload_json->'classifier'->>'experimentId' = ${experimentId}
            AND pr.payload_json->'classifier'->>'source' = 'auto')
        )
      ORDER BY p.created_at ASC, p.id ASC
      LIMIT 1
    `)

    const row = result.rows[0]

    if (row === undefined) return undefined

    return {
      proposalId: row.proposal_id,
      revisionId: row.revision_id,
      targetType: row.target_type,
      targetId: row.target_id,
      qualifies: row.qualifies === true
    }
  })

/** Finds the auto-opened Proposal id for a concluded Experiment, if any. */
export const findAutoExperimentProposalIdIn = (
  db: Reader,
  workspaceId: string,
  experimentId: string
): Effect.Effect<string | undefined, Error> =>
  Effect.map(findExistingAutoProposalIn(db, workspaceId, experimentId), found => found?.proposalId)

const findActiveMatchingAgentRuleIn = (
  tx: Reader,
  owner: AgentRuleOwner,
  match: AgentRuleMatch
): Effect.Effect<typeof agentRules.$inferSelect | undefined, Error> =>
  Effect.gen(function* () {
    const targetKey = canonicalAgentRuleMatch(match)

    const rows = yield* tx
      .select()
      .from(agentRules)
      .where(and(ownerWhereAgentRule(owner), isNull(agentRules.deletedAt)))
      .orderBy(asc(agentRules.position), asc(agentRules.createdAt), asc(agentRules.id))

    let matched: typeof agentRules.$inferSelect | undefined

    for (const row of rows) {
      if (canonicalAgentRuleMatch(row.matchJson) === targetKey) {
        matched = row
      }
    }

    return matched
  })

const resolveReplacementProfileFieldsIn = (
  tx: Reader,
  owner: ModelProfileOwner,
  arm: ExperimentArm,
  replacement: AgentRuleCandidate
): Effect.Effect<ModelProfileProposalFields | undefined, Error> =>
  Effect.gen(function* () {
    if (!RuntimeType.isString(replacement)) {
      if (!isKnownHarness(replacement.harness)) return undefined

      return {
        harness: replacement.harness,
        ...(replacement.model === undefined ? undefined : { model: replacement.model }),
        effort: replacement.effort ?? null
      }
    }

    const pinned = arm.pinnedProfiles?.find(profile => profile.name === replacement)

    if (pinned !== undefined) {
      return {
        harness: pinned.harness,
        model: pinned.model,
        effort: pinned.effort ?? null,
        contextWindow: pinned.contextWindow ?? null
      }
    }

    const [ownerRow] = yield* tx
      .select()
      .from(modelProfiles)
      .where(and(ownerWhereModelProfile(owner), eq(modelProfiles.name, replacement), isNull(modelProfiles.deletedAt)))
      .limit(1)

    const resolvedRow =
      ownerRow ??
      (owner.teamId === undefined
        ? undefined
        : (yield* tx
            .select()
            .from(modelProfiles)
            .where(
              and(
                eq(modelProfiles.workspaceId, owner.workspaceId),
                isNull(modelProfiles.teamId),
                eq(modelProfiles.name, replacement),
                isNull(modelProfiles.deletedAt)
              )
            )
            .limit(1))[0])

    if (resolvedRow === undefined || !isKnownHarness(resolvedRow.harness)) return undefined

    return {
      harness: resolvedRow.harness,
      model: resolvedRow.model,
      effort: resolvedRow.effort ?? null,
      contextWindow: resolvedRow.contextWindow ?? null
    }
  })

interface ResolvedProposalTarget {
  readonly target: ProposalTargetRef
  readonly targetId: string | null
  readonly title: string
  readonly payload: ProposalPayload
  readonly beforeSummary: string
  readonly afterSummary: string
  readonly sectionTitle: string
}

const resolveExperimentProposalTargetIn = (
  tx: Transaction,
  input: {
    readonly owner: ModelProfileOwner
    readonly experiment: Experiment
    readonly armName: string
    readonly qualifies: boolean
    readonly source: 'auto' | 'manual'
  }
): Effect.Effect<ResolvedProposalTarget, Error> =>
  Effect.gen(function* () {
    const baselineArm = input.experiment.arms.find(arm => arm.name === input.experiment.baseline)
    const targetArm = input.experiment.arms.find(arm => arm.name === input.armName)

    if (baselineArm === undefined) {
      return yield* new ApplicationError(
        'experiment_invalid',
        `Baseline arm "${input.experiment.baseline}" not found on Experiment "${input.experiment.id}".`
      )
    }

    if (targetArm === undefined) {
      return yield* new ApplicationError(
        'experiment_invalid',
        `Arm "${input.armName}" not found on Experiment "${input.experiment.id}".`
      )
    }

    if (isClassifierAgreementExperiment(input.experiment)) {
      const classifierId = parseClassifierAgreementExperimentId(input.experiment.match)

      if (classifierId === undefined) {
        return yield* new ApplicationError(
          'experiment_invalid',
          `Agreement Experiment "${input.experiment.id}" is missing its Classifier id.`
        )
      }

      const [classifierRow] = yield* tx
        .select()
        .from(classifiers)
        .where(and(ownerWhereClassifier(input.owner), eq(classifiers.id, classifierId), isNull(classifiers.deletedAt)))
        .limit(1)

      if (classifierRow === undefined) {
        return yield* new ApplicationError(
          'proposal_target_stale',
          `Classifier "${classifierId}" no longer exists or was deleted.`
        )
      }

      const modelStage = classifierRow.stagesJson.find(stage => stage.kind === 'model')

      if (modelStage === undefined) {
        return yield* new ApplicationError(
          'experiment_invalid',
          `Classifier "${classifierRow.name}" no longer has a model stage.`
        )
      }

      const baseRevision =
        classifierAgreementChallengerRevision({
          arms: input.experiment.arms,
          baseline: input.experiment.baseline
        }) ?? classifierRow.revision

      if (baseRevision < 1) {
        return yield* new ApplicationError(
          'experiment_invalid',
          `Agreement Experiment "${input.experiment.id}" has invalid challenger revision ${String(baseRevision)}.`
        )
      }

      const diff: ClassifierProposalDiff = {
        owner: input.owner,
        classifierId: classifierRow.id,
        name: classifierRow.name,
        baseRevision,
        mode: 'live',
        experimentId: input.experiment.id,
        arm: input.armName,
        qualifies: input.qualifies,
        source: input.source
      }

      const prefix = input.qualifies ? '' : '[Does not qualify] '

      return {
        target: { type: 'classifier', id: classifierRow.id },
        targetId: classifierRow.id,
        title: truncate(`${prefix}Set Classifier "${classifierRow.name}" model stage to live`, 240),
        payload: { classifier: diff },
        beforeSummary: `rev ${baseRevision}: model stage mode=shadow, inputs=[${modelStage.inputs.join(', ')}]`,
        afterSummary: `model stage mode=live, inputs=[${modelStage.inputs.join(', ')}]`,
        sectionTitle: `Classifier ${classifierRow.name}`
      }
    }

    if (
      isClassifierArmSet(baselineArm.set) ||
      isSimilarArmSet(baselineArm.set) ||
      isClassifierArmSet(targetArm.set) ||
      isSimilarArmSet(targetArm.set)
    ) {
      return yield* new ApplicationError(
        'experiment_invalid',
        `Cannot open an Agent Rule or Model Profile Proposal for arm "${input.armName}" of Experiment "${input.experiment.name}".`
      )
    }

    const singleProfileDiff = diffOnlyInSingleProfile(baselineArm.set, targetArm.set)

    if (singleProfileDiff !== undefined) {
      const [baseProfile] = yield* tx
        .select()
        .from(modelProfiles)
        .where(
          and(
            ownerWhereModelProfile(input.owner),
            eq(modelProfiles.name, singleProfileDiff.profileName),
            isNull(modelProfiles.deletedAt)
          )
        )
        .limit(1)

      if (baseProfile !== undefined) {
        const fields = yield* resolveReplacementProfileFieldsIn(
          tx,
          input.owner,
          targetArm,
          singleProfileDiff.replacement
        )

        if (fields !== undefined) {
          const diff: ModelProfileProposalDiff = {
            owner: input.owner,
            profileId: baseProfile.id,
            name: baseProfile.name,
            baseRevision: baseProfile.revision,
            fields,
            experimentId: input.experiment.id,
            arm: input.armName,
            qualifies: input.qualifies,
            source: input.source
          }

          const beforeSummary = `rev ${baseProfile.revision}: harness=${baseProfile.harness}, model=${baseProfile.model}, effort=${baseProfile.effort ?? 'none'}, contextWindow=${baseProfile.contextWindow ?? 'none'}`
          const afterSummary = summarizeModelProfileFields(fields)
          const prefix = input.qualifies ? '' : '[Does not qualify] '

          return {
            target: { type: 'model_profile', id: baseProfile.id },
            targetId: baseProfile.id,
            title: truncate(`${prefix}Update Model Profile "${baseProfile.name}" from "${input.armName}"`, 240),
            payload: { model_profile: diff },
            beforeSummary,
            afterSummary,
            sectionTitle: `Model Profile ${baseProfile.name}`
          }
        }
      }
    }

    const match = experimentMatchToAgentRuleMatch(input.experiment.match)
    const existingRule = yield* findActiveMatchingAgentRuleIn(tx, input.owner, match)
    const matchLabel = formatAgentRuleMatch(match)
    const prefix = input.qualifies ? '' : '[Does not qualify] '

    const diff: AgentRuleProposalDiff = {
      owner: input.owner,
      ...(existingRule === undefined ? undefined : { ruleId: existingRule.id }),
      match,
      baseRevision: existingRule?.revision ?? 0,
      set: targetArm.set,
      experimentId: input.experiment.id,
      arm: input.armName,
      qualifies: input.qualifies,
      source: input.source
    }

    const target: ProposalTargetRef =
      existingRule === undefined
        ? {
            type: 'agent_rule',
            scopeType: input.owner.teamId === undefined ? 'workspace' : 'team',
            scopeId: input.owner.teamId ?? input.owner.workspaceId
          }
        : { type: 'agent_rule', id: existingRule.id }

    const title = truncate(
      existingRule === undefined
        ? `${prefix}Add Agent Rule for ${matchLabel} from "${input.armName}"`
        : `${prefix}Update Agent Rule ${existingRule.id} for ${matchLabel} from "${input.armName}"`,
      240
    )

    return {
      target,
      targetId: existingRule?.id ?? null,
      title,
      payload: { agent_rule: diff },
      beforeSummary:
        existingRule === undefined
          ? 'No active Agent Rule for this match.'
          : `rev ${existingRule.revision}: ${summarizeAgentRuleSet(existingRule.setJson)}`,
      afterSummary: summarizeAgentRuleSet(targetArm.set),
      sectionTitle: existingRule === undefined ? `New Agent Rule (${matchLabel})` : `Agent Rule ${existingRule.id}`
    }
  })

/**
 * Opens a Proposal (`model_profile` or `agent_rule`) from an Experiment arm and its verdict summary.
 * When `source` is `'auto'`, serializes on a per-Experiment advisory lock and returns any existing
 * auto-opened Proposal idempotently without creating duplicates.
 */
export const openExperimentProposalIn = (
  tx: Transaction,
  input: {
    readonly owner: ModelProfileOwner
    readonly experiment: Experiment
    readonly armName: string
    readonly verdicts: ExperimentVerdictSummary
    readonly source: 'auto' | 'manual'
    readonly actor: ExperimentProposalActor
    readonly now: Date
  }
): Effect.Effect<OpenExperimentProposalResult, Error> =>
  Effect.gen(function* () {
    if (input.source === 'auto') {
      yield* lockExperimentProposal(tx, input.experiment.id)
      const existing = yield* findExistingAutoProposalIn(tx, input.owner.workspaceId, input.experiment.id)

      if (existing !== undefined) {
        return {
          ...existing,
          qualificationReasons: [],
          alreadyExisted: true
        }
      }
    }

    const qualification = evaluateArmQualification(input.verdicts.measures, input.armName)

    const resolved = yield* resolveExperimentProposalTargetIn(tx, {
      owner: input.owner,
      experiment: input.experiment,
      armName: input.armName,
      qualifies: qualification.qualifies,
      source: input.source
    })

    const summary = formatExperimentProposalBody({
      experimentId: input.experiment.id,
      experimentName: input.experiment.name,
      arm: input.armName,
      baseline: input.experiment.baseline,
      qualifies: qualification.qualifies,
      qualificationReasons: qualification.reasons,
      verdicts: input.verdicts
    })

    const riskReasons = [
      `Experiment errorRate=${input.verdicts.errorRate}.`,
      ...(input.verdicts.aaFloor === undefined
        ? []
        : [`A/A floor=${input.verdicts.aaFloor.floor.toFixed(4)} (aaErrorRate=${input.verdicts.aaFloor.errorRate}).`]),
      ...(qualification.qualifies
        ? [`Arm "${input.armName}" meets all qualification criteria.`]
        : [`Arm "${input.armName}" does not qualify: ${qualification.reasons.join('; ')}.`]),
      'Requires human approval before applying.'
    ]

    const renderedDiff: ProposalRenderedDiff = {
      format: 'field_diff',
      title: resolved.title,
      summary,
      sections: [
        {
          title: truncate(resolved.sectionTitle, 240),
          beforeSummary: truncate(resolved.beforeSummary, 3900),
          afterSummary: truncate(resolved.afterSummary, 3900),
          risk: 'medium'
        }
      ],
      refs: [
        { kind: 'experiment', id: input.experiment.id, title: truncate(input.experiment.name, 240) },
        ...(resolved.targetId === null ? [] : [{ kind: resolved.target.type, id: resolved.targetId }])
      ]
    }

    const riskSummary: ProposalRiskSummary = {
      level: 'medium',
      summary: qualification.qualifies
        ? `Changes ${resolved.target.type} based on Experiment "${input.experiment.name}" (${input.experiment.id}).`
        : `Arm "${input.armName}" does not qualify; review carefully before approving.`,
      reasons: riskReasons.map(reason => truncate(reason, 3900))
    }

    const forbiddenPath = findForbiddenProposalPayloadPath({
      payload: resolved.payload,
      renderedDiff,
      riskSummary
    })

    if (forbiddenPath !== undefined) {
      return yield* new ApplicationError(
        'experiment_invalid',
        `Proposal payload rejected by safety filter at path: ${forbiddenPath.join('.')}`
      )
    }

    const proposalId = createId()
    const revisionId = createId()

    yield* tx.insert(proposals).values({
      id: proposalId,
      workspaceId: input.owner.workspaceId,
      teamId: input.owner.teamId ?? null,
      taskId: null,
      targetType: resolved.target.type,
      targetId: resolved.targetId,
      title: resolved.title,
      summary,
      status: 'proposed',
      riskLevel: 'medium',
      approvalPolicyJson: experimentProposalApprovalPolicy,
      proposedByActorType: input.actor.actorType,
      proposedByActorId: input.actor.actorId,
      delegatedByUserId: input.actor.delegatedByUserId ?? null,
      createdAt: input.now,
      updatedAt: input.now
    })

    yield* tx.insert(proposalRevisions).values({
      id: revisionId,
      proposalId,
      revisionNumber: 1,
      payloadJson: resolved.payload,
      renderedDiffJson: renderedDiff,
      riskSummaryJson: riskSummary,
      createdByActorType: input.actor.actorType,
      createdByActorId: input.actor.actorId,
      createdAt: input.now
    })

    const targetType: OpenExperimentProposalResult['targetType'] =
      resolved.target.type === 'model_profile'
        ? 'model_profile'
        : (() => {
            if (resolved.target.type === 'classifier') return 'classifier'

            return 'agent_rule'
          })()

    return {
      proposalId,
      revisionId,
      targetType,
      targetId: resolved.targetId,
      qualifies: qualification.qualifies,
      qualificationReasons: qualification.reasons,
      alreadyExisted: false
    }
  })

export interface AppliedTargetRevision {
  readonly targetId: string
  readonly versionBefore: string
  readonly versionAfter: string
}

/**
 * Applies a `model_profile` Proposal diff inside a transaction, refusing as `proposal_target_stale`
 * when the Profile's current revision differs from `diff.baseRevision`.
 */
export const applyModelProfileProposalIn = (
  tx: Transaction,
  diff: ModelProfileProposalDiff,
  userId: string,
  now: Date
): Effect.Effect<AppliedTargetRevision, Error> =>
  Effect.gen(function* () {
    yield* lockModelChoiceConfig(tx, diff.owner.workspaceId)

    const [current] = yield* tx
      .select()
      .from(modelProfiles)
      .where(
        and(ownerWhereModelProfile(diff.owner), eq(modelProfiles.id, diff.profileId), isNull(modelProfiles.deletedAt))
      )
      .limit(1)
      .for('update')

    if (current === undefined) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Model Profile "${diff.name}" (${diff.profileId}) no longer exists or was deleted. Propose again.`
      )
    }

    if (current.revision !== diff.baseRevision) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Model Profile "${diff.name}" is stale: Proposal pinned revision ${diff.baseRevision}, current revision is ${current.revision}. Propose again.`
      )
    }

    const harness = diff.fields.harness ?? current.harness

    if (!isKnownHarness(harness)) {
      return yield* new ApplicationError(
        'unknown_harness',
        `Unknown Harness "${harness}". Known Harnesses: ${PinnedHarnessIds.join(', ')}.`
      )
    }

    const model = diff.fields.model ?? current.model
    const effort = diff.fields.effort === undefined ? current.effort : diff.fields.effort
    const contextWindow = diff.fields.contextWindow === undefined ? current.contextWindow : diff.fields.contextWindow
    const nextRevision = current.revision + 1

    const [updated] = yield* tx
      .update(modelProfiles)
      .set({
        harness,
        model,
        effort,
        contextWindow,
        revision: nextRevision,
        createdBy: userId,
        createdAt: now
      })
      .where(eq(modelProfiles.id, current.id))
      .returning()

    if (updated === undefined) return yield* new ApplicationError('internal', 'Failed to apply Model Profile Proposal')

    yield* tx.insert(modelProfileRevisions).values({
      id: createId(),
      profileId: current.id,
      workspaceId: diff.owner.workspaceId,
      teamId: diff.owner.teamId ?? null,
      name: current.name,
      revision: nextRevision,
      action: 'updated',
      harness,
      model,
      effort,
      contextWindow,
      restoredFromRevision: null,
      createdBy: userId,
      createdAt: now
    })

    return {
      targetId: current.id,
      versionBefore: String(current.revision),
      versionAfter: String(nextRevision)
    }
  })

/**
 * Reverts an applied `model_profile` Proposal by restoring `diff.baseRevision` as a new `restored` revision.
 * Refuses as `proposal_target_stale` when the Profile changed after the Proposal was applied.
 */
export const revertModelProfileProposalIn = (
  tx: Transaction,
  diff: ModelProfileProposalDiff,
  expectedVersionAfter: string | null,
  userId: string,
  now: Date
): Effect.Effect<AppliedTargetRevision, Error> =>
  Effect.gen(function* () {
    yield* lockModelChoiceConfig(tx, diff.owner.workspaceId)

    const [current] = yield* tx
      .select()
      .from(modelProfiles)
      .where(
        and(ownerWhereModelProfile(diff.owner), eq(modelProfiles.id, diff.profileId), isNull(modelProfiles.deletedAt))
      )
      .limit(1)
      .for('update')

    if (current === undefined) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Model Profile "${diff.name}" (${diff.profileId}) no longer exists or was deleted.`
      )
    }

    if (expectedVersionAfter !== null && String(current.revision) !== expectedVersionAfter) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Model Profile "${diff.name}" changed after this Proposal was applied (expected revision ${expectedVersionAfter}, current revision is ${current.revision}).`
      )
    }

    const [target] = yield* tx
      .select()
      .from(modelProfileRevisions)
      .where(
        and(eq(modelProfileRevisions.profileId, current.id), eq(modelProfileRevisions.revision, diff.baseRevision))
      )
      .limit(1)

    if (target === undefined || target.action === 'deleted') {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Revision ${diff.baseRevision} of Model Profile "${diff.name}" cannot be restored.`
      )
    }

    const nextRevision = current.revision + 1

    yield* tx
      .update(modelProfiles)
      .set({
        harness: target.harness,
        model: target.model,
        effort: target.effort,
        contextWindow: target.contextWindow,
        revision: nextRevision,
        createdBy: userId,
        createdAt: now,
        deletedAt: null
      })
      .where(eq(modelProfiles.id, current.id))

    yield* tx.insert(modelProfileRevisions).values({
      id: createId(),
      profileId: current.id,
      workspaceId: diff.owner.workspaceId,
      teamId: diff.owner.teamId ?? null,
      name: current.name,
      revision: nextRevision,
      action: 'restored',
      harness: target.harness,
      model: target.model,
      effort: target.effort,
      contextWindow: target.contextWindow,
      restoredFromRevision: target.revision,
      createdBy: userId,
      createdAt: now
    })

    return {
      targetId: current.id,
      versionBefore: String(current.revision),
      versionAfter: String(nextRevision)
    }
  })

/**
 * Applies an `agent_rule` Proposal diff inside a transaction, refusing as `proposal_target_stale`
 * when the rule's current revision differs from `diff.baseRevision` (or, for a new rule where
 * `baseRevision === 0`, when an active rule with the same normalized match already exists).
 */
export const applyAgentRuleProposalIn = (
  tx: Transaction,
  diff: AgentRuleProposalDiff,
  userId: string,
  now: Date
): Effect.Effect<AppliedTargetRevision, Error> =>
  Effect.gen(function* () {
    yield* lockModelChoiceConfig(tx, diff.owner.workspaceId)
    const match = normalizeAgentRuleMatch(diff.match)
    yield* validateAgentRuleMatchIn(tx, diff.owner, match)
    const set = yield* validateAgentRuleSetIn(tx, diff.owner, diff.set)

    if (diff.ruleId !== undefined) {
      const [current] = yield* tx
        .select()
        .from(agentRules)
        .where(and(ownerWhereAgentRule(diff.owner), eq(agentRules.id, diff.ruleId), isNull(agentRules.deletedAt)))
        .limit(1)
        .for('update')

      if (current === undefined) {
        return yield* new ApplicationError(
          'proposal_target_stale',
          `Agent Rule "${diff.ruleId}" no longer exists or was deleted. Propose again.`
        )
      }

      if (current.revision !== diff.baseRevision) {
        return yield* new ApplicationError(
          'proposal_target_stale',
          `Agent Rule "${diff.ruleId}" is stale: Proposal pinned revision ${diff.baseRevision}, current revision is ${current.revision}. Propose again.`
        )
      }

      const nextRevision = current.revision + 1
      const flags = yield* evaluateAgentRuleFlagsIn(tx, diff.owner, current.matchJson, set, current.flagsJson, now)

      yield* tx
        .update(agentRules)
        .set({
          setJson: set,
          flagsJson: flags.flags,
          revision: nextRevision,
          createdBy: userId,
          createdAt: now
        })
        .where(eq(agentRules.id, current.id))

      if (flags.flags.length === 0 && current.flagsJson.length > 0) {
        yield* resolveAgentRuleFlagNotificationsIn(tx, current.id, now)
      }

      yield* tx.insert(agentRuleRevisions).values({
        id: createId(),
        ruleId: current.id,
        workspaceId: diff.owner.workspaceId,
        teamId: diff.owner.teamId ?? null,
        revision: nextRevision,
        action: 'updated',
        matchJson: current.matchJson,
        setJson: set,
        position: current.position,
        restoredFromRevision: null,
        createdBy: userId,
        createdAt: now
      })

      return {
        targetId: current.id,
        versionBefore: String(current.revision),
        versionAfter: String(nextRevision)
      }
    }

    const existing = yield* findActiveMatchingAgentRuleIn(tx, diff.owner, match)

    if (existing !== undefined) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `An active Agent Rule (${existing.id}) for this match already exists (Proposal expected no rule, baseRevision 0). Propose again.`
      )
    }

    const positions = yield* tx
      .select({ position: agentRules.position })
      .from(agentRules)
      .where(and(ownerWhereAgentRule(diff.owner), isNull(agentRules.deletedAt)))
      .orderBy(asc(agentRules.position))

    const maxPos = positions.at(-1)?.position
    const position = maxPos === undefined ? 0 : maxPos + 1
    const ruleId = createId()

    const [created] = yield* tx
      .insert(agentRules)
      .values({
        id: ruleId,
        workspaceId: diff.owner.workspaceId,
        teamId: diff.owner.teamId ?? null,
        matchJson: match,
        setJson: set,
        position,
        revision: 1,
        createdBy: userId,
        createdAt: now,
        deletedAt: null
      })
      .returning()

    if (created === undefined) return yield* new ApplicationError('internal', 'Failed to create Agent Rule')

    yield* tx.insert(agentRuleRevisions).values({
      id: createId(),
      ruleId: created.id,
      workspaceId: diff.owner.workspaceId,
      teamId: diff.owner.teamId ?? null,
      revision: 1,
      action: 'created',
      matchJson: match,
      setJson: set,
      position,
      restoredFromRevision: null,
      createdBy: userId,
      createdAt: now
    })

    return {
      targetId: created.id,
      versionBefore: '0',
      versionAfter: '1'
    }
  })

/**
 * Reverts an applied `agent_rule` Proposal: restores `diff.baseRevision` when the Proposal updated
 * an existing rule, or soft-deletes the created rule when `diff.baseRevision === 0`.
 * Refuses as `proposal_target_stale` when the rule changed after the Proposal was applied.
 */
export const revertAgentRuleProposalIn = (
  tx: Transaction,
  diff: AgentRuleProposalDiff,
  appliedTargetId: string | null,
  expectedVersionAfter: string | null,
  userId: string,
  now: Date
): Effect.Effect<AppliedTargetRevision, Error> =>
  Effect.gen(function* () {
    yield* lockModelChoiceConfig(tx, diff.owner.workspaceId)
    const ruleId = diff.ruleId ?? appliedTargetId

    if (ruleId === null) {
      return yield* new ApplicationError('proposal_target_stale', 'Cannot identify Agent Rule created by Proposal.')
    }

    const [current] = yield* tx
      .select()
      .from(agentRules)
      .where(and(ownerWhereAgentRule(diff.owner), eq(agentRules.id, ruleId), isNull(agentRules.deletedAt)))
      .limit(1)
      .for('update')

    if (current === undefined) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Agent Rule "${ruleId}" no longer exists or was deleted.`
      )
    }

    if (expectedVersionAfter !== null && String(current.revision) !== expectedVersionAfter) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Agent Rule "${ruleId}" changed after this Proposal was applied (expected revision ${expectedVersionAfter}, current revision is ${current.revision}).`
      )
    }

    const nextRevision = current.revision + 1

    if (diff.baseRevision === 0) {
      yield* tx
        .update(agentRules)
        .set({
          revision: nextRevision,
          createdBy: userId,
          createdAt: now,
          deletedAt: now
        })
        .where(eq(agentRules.id, current.id))

      yield* tx.insert(agentRuleRevisions).values({
        id: createId(),
        ruleId: current.id,
        workspaceId: diff.owner.workspaceId,
        teamId: diff.owner.teamId ?? null,
        revision: nextRevision,
        action: 'deleted',
        matchJson: current.matchJson,
        setJson: current.setJson,
        position: current.position,
        restoredFromRevision: null,
        createdBy: userId,
        createdAt: now
      })

      yield* resolveAgentRuleFlagNotificationsIn(tx, current.id, now)

      return {
        targetId: current.id,
        versionBefore: String(current.revision),
        versionAfter: String(nextRevision)
      }
    }

    const [target] = yield* tx
      .select()
      .from(agentRuleRevisions)
      .where(and(eq(agentRuleRevisions.ruleId, current.id), eq(agentRuleRevisions.revision, diff.baseRevision)))
      .limit(1)

    if (target === undefined || target.action === 'deleted') {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Revision ${diff.baseRevision} of Agent Rule "${current.id}" cannot be restored.`
      )
    }

    const set = yield* validateAgentRuleSetIn(tx, diff.owner, target.setJson)
    const match = normalizeAgentRuleMatch(target.matchJson)
    yield* validateAgentRuleMatchIn(tx, diff.owner, match)
    const flags = yield* evaluateAgentRuleFlagsIn(tx, diff.owner, match, set, current.flagsJson, now)

    yield* tx
      .update(agentRules)
      .set({
        matchJson: match,
        setJson: set,
        flagsJson: flags.flags,
        position: target.position,
        revision: nextRevision,
        createdBy: userId,
        createdAt: now,
        deletedAt: null
      })
      .where(eq(agentRules.id, current.id))

    if (flags.flags.length === 0 && current.flagsJson.length > 0) {
      yield* resolveAgentRuleFlagNotificationsIn(tx, current.id, now)
    }

    yield* tx.insert(agentRuleRevisions).values({
      id: createId(),
      ruleId: current.id,
      workspaceId: diff.owner.workspaceId,
      teamId: diff.owner.teamId ?? null,
      revision: nextRevision,
      action: 'restored',
      matchJson: match,
      setJson: set,
      position: target.position,
      restoredFromRevision: target.revision,
      createdBy: userId,
      createdAt: now
    })

    return {
      targetId: current.id,
      versionBefore: String(current.revision),
      versionAfter: String(nextRevision)
    }
  })

/**
 * Applies a `classifier` Proposal diff inside a transaction, setting the Classifier's model stage
 * to `live` and writing a new immutable revision. Refuses as `proposal_target_stale` when the
 * Classifier's current revision differs from `diff.baseRevision`, or when it no longer exists or
 * lacks a model stage.
 */
export const applyClassifierProposalIn = (
  tx: Transaction,
  diff: ClassifierProposalDiff,
  userId: string,
  now: Date
): Effect.Effect<AppliedTargetRevision, Error> =>
  Effect.gen(function* () {
    yield* lockModelChoiceConfig(tx, diff.owner.workspaceId)

    const [current] = yield* tx
      .select()
      .from(classifiers)
      .where(
        and(ownerWhereClassifier(diff.owner), eq(classifiers.id, diff.classifierId), isNull(classifiers.deletedAt))
      )
      .limit(1)
      .for('update')

    if (current === undefined) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Classifier "${diff.name}" (${diff.classifierId}) no longer exists or was deleted. Propose again.`
      )
    }

    if (current.revision !== diff.baseRevision) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Classifier "${diff.name}" is stale: Proposal pinned revision ${diff.baseRevision}, current revision is ${current.revision}. Propose again.`
      )
    }

    if (!current.stagesJson.some(stage => stage.kind === 'model')) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Classifier "${diff.name}" no longer has a model stage. Propose again.`
      )
    }

    const nextStages: ClassifierStage[] = current.stagesJson.map(stage => {
      if (stage.kind !== 'model') return stage

      return {
        kind: 'model',
        mode: diff.mode,
        inputs: [...stage.inputs],
        ...(stage.agreementErrorRate === undefined ? undefined : { agreementErrorRate: stage.agreementErrorRate })
      }
    })

    const nextRevision = current.revision + 1

    const [updated] = yield* tx
      .update(classifiers)
      .set({
        stagesJson: nextStages,
        revision: nextRevision,
        createdBy: userId,
        createdAt: now
      })
      .where(eq(classifiers.id, current.id))
      .returning()

    if (updated === undefined) return yield* new ApplicationError('internal', 'Failed to apply Classifier Proposal')

    yield* tx.insert(classifierRevisions).values({
      id: createId(),
      classifierId: current.id,
      workspaceId: diff.owner.workspaceId,
      teamId: diff.owner.teamId ?? null,
      name: current.name,
      revision: nextRevision,
      action: 'updated',
      description: current.description,
      cardinality: current.cardinality,
      tagsJson: [...current.tagsJson],
      stagesJson: nextStages,
      restoredFromRevision: null,
      createdBy: userId,
      createdAt: now
    })

    yield* stopRunningClassifierAgreementExperimentsIn(tx, diff.owner, current.id, { userId, now })

    return {
      targetId: current.id,
      versionBefore: String(current.revision),
      versionAfter: String(nextRevision)
    }
  })

/**
 * Reverts an applied `classifier` Proposal by restoring `diff.baseRevision` as a new `restored` revision.
 * Refuses as `proposal_target_stale` when the Classifier changed after the Proposal was applied.
 */
export const revertClassifierProposalIn = (
  tx: Transaction,
  diff: ClassifierProposalDiff,
  expectedVersionAfter: string | null,
  userId: string,
  now: Date
): Effect.Effect<AppliedTargetRevision, Error> =>
  Effect.gen(function* () {
    yield* lockModelChoiceConfig(tx, diff.owner.workspaceId)

    const [current] = yield* tx
      .select()
      .from(classifiers)
      .where(
        and(ownerWhereClassifier(diff.owner), eq(classifiers.id, diff.classifierId), isNull(classifiers.deletedAt))
      )
      .limit(1)
      .for('update')

    if (current === undefined) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Classifier "${diff.name}" (${diff.classifierId}) no longer exists or was deleted.`
      )
    }

    if (expectedVersionAfter !== null && String(current.revision) !== expectedVersionAfter) {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Classifier "${diff.name}" changed after this Proposal was applied (expected revision ${expectedVersionAfter}, current revision is ${current.revision}).`
      )
    }

    const [target] = yield* tx
      .select()
      .from(classifierRevisions)
      .where(and(eq(classifierRevisions.classifierId, current.id), eq(classifierRevisions.revision, diff.baseRevision)))
      .limit(1)

    if (target === undefined || target.action === 'deleted') {
      return yield* new ApplicationError(
        'proposal_target_stale',
        `Revision ${diff.baseRevision} of Classifier "${diff.name}" cannot be restored.`
      )
    }

    const nextRevision = current.revision + 1

    yield* tx
      .update(classifiers)
      .set({
        description: target.description,
        cardinality: target.cardinality,
        tagsJson: [...target.tagsJson],
        stagesJson: [...target.stagesJson],
        revision: nextRevision,
        createdBy: userId,
        createdAt: now,
        deletedAt: null
      })
      .where(eq(classifiers.id, current.id))

    yield* tx.insert(classifierRevisions).values({
      id: createId(),
      classifierId: current.id,
      workspaceId: diff.owner.workspaceId,
      teamId: diff.owner.teamId ?? null,
      name: current.name,
      revision: nextRevision,
      action: 'restored',
      description: target.description,
      cardinality: target.cardinality,
      tagsJson: [...target.tagsJson],
      stagesJson: [...target.stagesJson],
      restoredFromRevision: target.revision,
      createdBy: userId,
      createdAt: now
    })

    yield* stopRunningClassifierAgreementExperimentsIn(tx, diff.owner, current.id, { userId, now })

    const restoredModelStage = target.stagesJson.find((stage): stage is ClassifierModelStage => stage.kind === 'model')

    if (restoredModelStage !== undefined && restoredModelStage.mode === 'shadow') {
      yield* startClassifierAgreementExperimentIn(tx, diff.owner, {
        classifierId: current.id,
        classifierName: current.name,
        revision: nextRevision,
        errorRate: restoredModelStage.agreementErrorRate ?? DefaultExperimentErrorRate,
        userId,
        now
      })
    }

    return {
      targetId: current.id,
      versionBefore: String(current.revision),
      versionAfter: String(nextRevision)
    }
  })
