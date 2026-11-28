import { describe, expect, test } from 'vitest'
import {
  assertDeclaredGitLabProject,
  assertGitLabDeliveryTarget,
  assertGitLabProviderOperation,
  classifyGitLabProviderObservation,
  gitlabProviderOperationForDeliveryOperation,
  isDeclaredGitLabHost,
  type GitLabDeliveryExpectation,
  type GitLabProviderObservation
} from './gitlab-delivery'
import type { DeliveryPolicy } from './delivery-policy'

const project = {
  rowId: 'gitlab-com-kitman',
  hostClass: 'gitlab_com' as const,
  host: 'gitlab.com',
  projectId: '42',
  owner: 'acme',
  repositoryName: 'kitman',
  adapterVersion: 'gitlab.v1',
  accountScopeDigest: 'a'.repeat(64),
  apiBaseUrl: 'https://gitlab.com/api/v4'
}

const expectation: GitLabDeliveryExpectation = {
  operation: 'create_merge_request',
  deliveryOperation: 'create_change_request',
  projectId: '42',
  host: 'gitlab.com',
  sourceBranch: 'kitman/epic-epic-1/task-task-1',
  targetBranch: 'kitman/epic-epic-1',
  sourceSha: 'b'.repeat(40),
  targetSha: 'a'.repeat(40),
  title: 'Task delivery',
  effectMarker: 'kitman-ee-v1-effect-1'
}

function requiredPin(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`Missing GitLab delivery fixture pin: ${name}`)

  return value
}

function mergeRequest(overrides: Partial<GitLabProviderObservation> = {}): GitLabProviderObservation {
  return {
    operation: 'create_merge_request',
    projectId: '42',
    host: 'gitlab.com',
    providerObjectId: '9001',
    sourceBranch: requiredPin(expectation.sourceBranch, 'sourceBranch'),
    targetBranch: requiredPin(expectation.targetBranch, 'targetBranch'),
    sourceSha: requiredPin(expectation.sourceSha, 'sourceSha'),
    targetSha: requiredPin(expectation.targetSha, 'targetSha'),
    effectMarker: expectation.effectMarker,
    resultingSha: 'd'.repeat(40),
    ...overrides
  }
}

describe('GitLab delivery contract', () => {
  test('forces child MRs to the Epic branch and final MRs to the protected default', () => {
    // SAFETY: the target check reads only these DeliveryPolicy fields.
    const policy = {
      repositoryIdentity: { provider: 'gitlab' },
      providerHostClass: 'gitlab_com',
      topology: 'epic_integration',
      integrationBranch: { ref: 'kitman/epic-1', generatedRefTemplate: 'kitman/epic/{epicTaskId}' },
      defaultBranch: { ref: 'main', sha: 'a'.repeat(40) }
    } as DeliveryPolicy

    expect(() =>
      assertGitLabDeliveryTarget({ policy, operation: 'create_change_request', targetBranch: 'main' })
    ).toThrow('TARGET_MISMATCH')
    expect(() =>
      assertGitLabDeliveryTarget({ policy, operation: 'create_final_change_request', targetBranch: 'main' })
    ).not.toThrow()
  })

  test('accepts only declared GitLab.com and self-managed rows', () => {
    expect(isDeclaredGitLabHost({ ...project })).toBe(true)
    expect(isDeclaredGitLabHost({ ...project, hostClass: 'gitlab_self_managed', host: 'gitlab.example.test' })).toBe(
      true
    )
    expect(isDeclaredGitLabHost({ ...project, hostClass: 'gitlab_self_managed', host: 'gitlab.com' })).toBe(false)
    expect(isDeclaredGitLabHost({ ...project, hostClass: 'gitlab_com', host: 'gitlab.example.test' })).toBe(false)
    expect(() => assertDeclaredGitLabProject({ ...project, apiBaseUrl: 'https://attacker.test/api/v4' })).toThrow(
      'INVALID_GITLAB_API_BASE'
    )
  })

  test('reconciles a lost branch response by exact project, ref, and SHA without needing a hidden marker', () => {
    const branchExpectation: GitLabDeliveryExpectation = {
      operation: 'create_branch',
      deliveryOperation: 'create_branch',
      projectId: '42',
      host: 'gitlab.com',
      sourceBranch: 'kitman/epic-1/task-1',
      targetSha: 'a'.repeat(40),
      effectMarker: 'marker-1'
    }

    expect(
      classifyGitLabProviderObservation(branchExpectation, {
        operation: 'create_branch',
        projectId: '42',
        host: 'gitlab.com',
        sourceBranch: requiredPin(branchExpectation.sourceBranch, 'branch sourceBranch'),
        targetSha: requiredPin(branchExpectation.targetSha, 'branch targetSha')
      })
    ).toBe('found_same')
  })

  test('matches a lost MR response only when project, refs, SHAs, and marker match', () => {
    expect(classifyGitLabProviderObservation(expectation, mergeRequest())).toBe('found_same')
    expect(classifyGitLabProviderObservation(expectation, mergeRequest({ sourceSha: 'c'.repeat(40) }))).toBe(
      'found_conflict'
    )
    expect(classifyGitLabProviderObservation(expectation, mergeRequest({ projectId: '99' }))).toBe('found_conflict')
    expect(classifyGitLabProviderObservation(expectation, null)).toBe('not_found')
  })

  test('does not match an MR row when any operation-specific identity pin is absent', () => {
    for (const field of ['sourceBranch', 'targetBranch', 'sourceSha', 'targetSha'] as const) {
      expect(classifyGitLabProviderObservation(expectation, mergeRequest({ [field]: undefined }))).toBe(
        'found_conflict'
      )
      expect(classifyGitLabProviderObservation({ ...expectation, [field]: undefined }, mergeRequest())).toBe(
        'found_conflict'
      )
    }

    const mergeExpectation: GitLabDeliveryExpectation = {
      ...expectation,
      operation: 'merge_merge_request',
      deliveryOperation: 'merge_intermediate',
      mergeRequestIid: '7'
    }

    expect(
      classifyGitLabProviderObservation(mergeExpectation, {
        operation: 'merge_merge_request',
        projectId: '42',
        host: 'gitlab.com',
        sourceBranch: requiredPin(expectation.sourceBranch, 'sourceBranch'),
        targetBranch: requiredPin(expectation.targetBranch, 'targetBranch'),
        sourceSha: requiredPin(expectation.sourceSha, 'sourceSha'),
        targetSha: requiredPin(expectation.targetSha, 'targetSha'),
        effectMarker: expectation.effectMarker
      })
    ).toBe('found_conflict')
  })

  test('requires exact target SHA for merge and rejects a moved target', () => {
    const mergeExpectation: GitLabDeliveryExpectation = {
      ...expectation,
      operation: 'merge_merge_request',
      deliveryOperation: 'merge_intermediate',
      mergeRequestIid: '7'
    }

    expect(
      classifyGitLabProviderObservation(
        mergeExpectation,
        mergeRequest({ operation: 'merge_merge_request', mergeRequestIid: '7' })
      )
    ).toBe('found_same')
    expect(
      classifyGitLabProviderObservation(
        mergeExpectation,
        mergeRequest({ operation: 'merge_merge_request', mergeRequestIid: '7', targetSha: 'c'.repeat(40) })
      )
    ).toBe('found_conflict')
    expect(
      classifyGitLabProviderObservation(
        mergeExpectation,
        mergeRequest({ operation: 'merge_merge_request', mergeRequestIid: '7', resultingSha: 'not-a-sha' })
      )
    ).toBe('found_conflict')
  })

  test('maps policy operations to one provider operation', () => {
    expect(() => assertGitLabProviderOperation('create_change_request', 'create_merge_request')).not.toThrow()
    expect(() => assertGitLabProviderOperation('merge_final', 'create_merge_request')).toThrow(
      'PROVIDER_OPERATION_MISMATCH'
    )
    expect(gitlabProviderOperationForDeliveryOperation('reply_review_thread')).toBe('reply_discussion')
    expect(gitlabProviderOperationForDeliveryOperation('publish_check')).toBe('publish_commit_status')
  })
})
