import type * as Schema from 'effect/Schema'
import { guard, jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  AgentRuleProposalDiff,
  ClassifierProposalDiff,
  Proposal,
  ProposalApplication,
  ProposalApprovalPolicy,
  ProposalApprovalPolicyModes,
  ProposalCheck,
  ProposalComment,
  ProposalPayload,
  ProposalPolicyViolation,
  ProposalPolicyViolationCodes,
  ProposalRenderedDiff,
  ProposalRevision,
  ProposalStatuses,
  ProposalTargetRef,
  ProposalTargetTypes,
  ProposalRiskLevels,
  findForbiddenProposalPayloadPath
} from './index'

type SchemaProperties = { readonly [field: string]: JsonValue }

function schemaProperties(schema: Schema.Top) {
  // SAFETY: these contracts are Structs, whose JSON Schema is an object schema.
  return (jsonSchema(schema).properties ?? {}) as SchemaProperties
}

function requiredFields(schema: Schema.Top) {
  // SAFETY: as above.
  return (jsonSchema(schema).required ?? []) as readonly string[]
}

function approvalPolicy() {
  return {
    mode: 'require_workspace_owner_or_admin',
    requireDifferentApprover: true,
    autonomousAgentApprovalAllowed: false,
    deniedViolationCodes: ['autonomous_self_approval', 'self_capability_escalation']
  }
}

function targetRef() {
  return {
    type: 'decision',
    id: 'decision-1',
    scopeType: 'team',
    scopeId: 'team-1'
  }
}

function renderedDiff() {
  return {
    format: 'summary' as const,
    title: 'Create Decision',
    summary: 'Adds a durable Decision record for Loop terminology.',
    sections: [
      {
        title: 'Decision',
        beforeSummary: 'No active Decision record.',
        afterSummary: 'Loop is the canonical automation term.',
        risk: 'low' as const
      }
    ],
    refs: [{ kind: 'task' as const, id: 'task-1', title: 'CBL-001' }]
  }
}

describe('Proposal spine contracts', () => {
  test('defines generic Proposal lifecycle fields and target references', () => {
    const validator = guard(Proposal)

    const proposal = {
      id: 'proposal-1',
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      taskId: 'task-1',
      target: targetRef(),
      title: 'Create Loop terminology Decision',
      summary: 'Capture Loop as the canonical automation term.',
      status: 'proposed',
      riskLevel: 'medium',
      approvalPolicy: approvalPolicy(),
      proposedByActorType: 'delegated_agent',
      proposedByActorId: 'agent-1',
      delegatedByUserId: 'user-1',
      createdAt: '2026-06-08T12:00:00.000Z',
      updatedAt: '2026-06-08T12:05:00.000Z'
    }

    expect(ProposalStatuses).toEqual([
      'proposed',
      'in_review',
      'approved',
      'rejected',
      'applied',
      'reverted',
      'superseded',
      'canceled'
    ])
    expect(ProposalTargetTypes).toEqual([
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
      'kit_source',
      'kit_version',
      'kit_installation',
      'kit_activation',
      'kit_trust_policy'
    ])
    expect(ProposalRiskLevels).toEqual(['low', 'medium', 'high'])
    expect(Object.keys(schemaProperties(Proposal))).toEqual([
      'id',
      'workspaceId',
      'teamId',
      'taskId',
      'target',
      'title',
      'summary',
      'status',
      'riskLevel',
      'approvalPolicy',
      'proposedByActorType',
      'proposedByActorId',
      'delegatedByUserId',
      'missionId',
      'author',
      'createdAt',
      'updatedAt'
    ])
    expect(requiredFields(Proposal)).toEqual(
      expect.arrayContaining([
        'id',
        'workspaceId',
        'target',
        'title',
        'summary',
        'status',
        'riskLevel',
        'approvalPolicy',
        'proposedByActorType',
        'proposedByActorId',
        'createdAt',
        'updatedAt'
      ])
    )
    expect(validator(proposal)).toBe(true)
    expect(guard(ProposalTargetRef)({ type: 'task_dependency', id: 'dep-1' })).toBe(false)
  })

  test('defines revision, comment, check, and application records for one generic review spine', () => {
    const revisionValidator = guard(ProposalRevision)
    const commentValidator = guard(ProposalComment)
    const checkValidator = guard(ProposalCheck)
    const applicationValidator = guard(ProposalApplication)

    const revision = {
      id: 'revision-1',
      proposalId: 'proposal-1',
      revisionNumber: 1,
      payload: { decision: { title: 'Use Loop', status: 'active' } },
      renderedDiff: renderedDiff(),
      riskSummary: { level: 'medium', summary: 'Terminology change only.', reasons: ['Updates active docs.'] },
      createdByActorType: 'delegated_agent',
      createdByActorId: 'agent-1',
      createdAt: '2026-06-08T12:00:00.000Z'
    }

    expect(revisionValidator(revision)).toBe(true)
    expect(
      commentValidator({
        id: 'comment-1',
        proposalId: 'proposal-1',
        revisionId: 'revision-1',
        body: 'Looks safe.',
        anchor: { path: ['decision', 'title'], label: 'title' },
        actorType: 'human',
        actorId: 'user-1',
        createdAt: '2026-06-08T12:01:00.000Z'
      })
    ).toBe(true)
    expect(
      checkValidator({
        id: 'check-1',
        proposalId: 'proposal-1',
        revisionId: 'revision-1',
        kind: 'policy',
        status: 'passed',
        summary: 'No self-approval violation.',
        createdAt: '2026-06-08T12:02:00.000Z'
      })
    ).toBe(true)
    expect(
      applicationValidator({
        id: 'application-1',
        proposalId: 'proposal-1',
        revisionId: 'revision-1',
        action: 'applied',
        target: targetRef(),
        appliedByActorType: 'human',
        appliedByActorId: 'user-1',
        targetVersionBefore: 'v1',
        targetVersionAfter: 'v2',
        appliedAt: '2026-06-08T12:03:00.000Z'
      })
    ).toBe(true)
  })

  test('forbids unsafe raw payload and rendered diff categories by default', () => {
    const payloadValidator = guard(ProposalPayload)
    const diffValidator = guard(ProposalRenderedDiff)

    expect(payloadValidator({ memory: { content: 'Use Loop terminology.' } })).toBe(true)
    expect(payloadValidator({ rawDiff: 'diff --git a/file b/file' })).toBe(false)
    expect(payloadValidator({ decision: { fileContent: 'secret source' } })).toBe(false)
    expect(payloadValidator({ agent_environment_policy: { token: 'ghp_secret' } })).toBe(false)
    expect(findForbiddenProposalPayloadPath({ decision: { fileContent: 'secret source' } })).toEqual([
      'decision',
      'fileContent'
    ])
    expect(findForbiddenProposalPayloadPath({ agent_environment_policy: { token: 'ghp_secret' } })).toEqual([
      'agent_environment_policy',
      'token'
    ])
    expect(diffValidator(renderedDiff())).toBe(true)
    expect(diffValidator({ ...renderedDiff(), rawDiff: 'diff --git a/file b/file' })).toBe(false)
    expect(diffValidator({ ...renderedDiff(), summary: 'Bearer abc.def.ghi' })).toBe(false)
  })

  test('represents autonomous self-approval and self-capability escalation as policy violations', () => {
    const policyValidator = guard(ProposalApprovalPolicy)
    const violationValidator = guard(ProposalPolicyViolation)

    expect(ProposalApprovalPolicyModes).toEqual([
      'auto_approve_low_risk',
      'require_other_team_member',
      'require_workspace_owner_or_admin'
    ])
    expect(ProposalPolicyViolationCodes).toEqual([
      'autonomous_self_approval',
      'self_capability_escalation',
      'missing_required_approval',
      'unsafe_payload',
      'target_conflict'
    ])
    expect(policyValidator(approvalPolicy())).toBe(true)
    expect(policyValidator({ ...approvalPolicy(), autonomousAgentApprovalAllowed: true })).toBe(false)
    expect(
      violationValidator({
        code: 'autonomous_self_approval',
        severity: 'blocking',
        message: 'Autonomous AgentIdentity cannot approve its own Proposal.',
        actorId: 'agent-1',
        target: targetRef()
      })
    ).toBe(true)
    expect(
      violationValidator({
        code: 'self_capability_escalation',
        severity: 'blocking',
        message: 'Proposal would grant broader capabilities to the proposing AgentIdentity.',
        actorId: 'agent-1',
        target: { type: 'agent_environment_policy', scopeType: 'workspace', scopeId: 'workspace-1' }
      })
    ).toBe(true)
  })

  test('requires baseRevision 0 when AgentRuleProposalDiff omits ruleId', () => {
    const validator = guard(AgentRuleProposalDiff)
    const owner = { workspaceId: 'ws-1' }
    const match = { role: 'review' }
    const set = { effort: 'medium' as const }

    expect(validator({ owner, match, baseRevision: 0, set })).toBe(true)
    expect(validator({ owner, ruleId: 'rule-1', match, baseRevision: 1, set })).toBe(true)
    expect(validator({ owner, match, baseRevision: 1, set })).toBe(false)
    expect(validator({ owner, match, baseRevision: 2, set })).toBe(false)
  })

  test('validates ClassifierProposalDiff (KIT-843)', () => {
    const validator = guard(ClassifierProposalDiff)
    const owner = { workspaceId: 'ws-1' }

    expect(validator({ owner, classifierId: 'clf-1', name: 'area', baseRevision: 2, mode: 'live' })).toBe(true)
    expect(validator({ owner, classifierId: 'clf-1', name: 'area', baseRevision: 0, mode: 'live' })).toBe(false)
    expect(validator({ owner, classifierId: 'clf-1', name: 'area', baseRevision: 2, mode: 'shadow' })).toBe(false)
    expect(guard(ProposalTargetRef)({ type: 'classifier', id: 'clf-1' })).toBe(true)
  })
})
