import { describe, expect, test } from 'vitest'
import {
  githubProviderOperationForDeliveryOperation,
  assertDeclaredGitHubRepository,
  assertExactGitHubSha,
  assertGitHubDeliveryTarget,
  assertGitHubProviderOperation,
  classifyGitHubProviderObservation,
  isDeclaredGitHubHost,
  type GitHubDeliveryExpectation,
  type GitHubProviderObservation
} from './github-delivery'
import { GitHubDeliveryCertificationFixtures } from './github-delivery-fixtures'
import type { DeliveryPolicy } from './delivery-policy'

const repository = {
  rowId: 'github-com-kitman',
  hostClass: 'github_com' as const,
  host: 'github.com',
  repositoryId: '42',
  owner: 'acme',
  repositoryName: 'kitman',
  adapterVersion: 'github.v1',
  apiVersion: '2022-11-28',
  accountScopeDigest: 'a'.repeat(64),
  apiBaseUrl: 'https://api.github.com'
}

const expectation: GitHubDeliveryExpectation = {
  operation: 'create_pull_request',
  deliveryOperation: 'create_change_request',
  repositoryId: '42',
  host: 'github.com',
  sourceBranch: 'kitman/epic-epic-1/task-task-1',
  targetBranch: 'kitman/epic-epic-1',
  sourceSha: 'b'.repeat(40),
  targetSha: 'a'.repeat(40),
  title: 'Task delivery',
  effectMarker: 'kitman-ee-v1-effect-1'
}

function requiredPin(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`Missing GitHub delivery fixture pin: ${name}`)

  return value
}

function pullRequest(overrides: Partial<GitHubProviderObservation> = {}): GitHubProviderObservation {
  return {
    operation: 'create_pull_request',
    repositoryId: '42',
    host: 'github.com',
    providerObjectId: 'node-9001',
    sourceBranch: requiredPin(expectation.sourceBranch, 'sourceBranch'),
    targetBranch: requiredPin(expectation.targetBranch, 'targetBranch'),
    sourceSha: requiredPin(expectation.sourceSha, 'sourceSha'),
    targetSha: requiredPin(expectation.targetSha, 'targetSha'),
    effectMarker: expectation.effectMarker,
    resultingSha: 'd'.repeat(40),
    ...overrides
  }
}

describe('GitHub delivery contract', () => {
  test('forces child PRs to the Epic branch and final PRs to the protected default', () => {
    // SAFETY: the target check reads only these DeliveryPolicy fields.
    const policy = {
      repositoryIdentity: { provider: 'github' },
      providerHostClass: 'github_com',
      topology: 'epic_integration',
      integrationBranch: { ref: 'kitman/epic-1', generatedRefTemplate: 'kitman/epic/{epicTaskId}' },
      defaultBranch: { ref: 'main', sha: 'a'.repeat(40) }
    } as DeliveryPolicy

    expect(() =>
      assertGitHubDeliveryTarget({ policy, operation: 'create_change_request', targetBranch: 'main' })
    ).toThrow('TARGET_MISMATCH')
    expect(() =>
      assertGitHubDeliveryTarget({ policy, operation: 'create_final_change_request', targetBranch: 'main' })
    ).not.toThrow()
  })

  test('keeps GitHub.com and GHES certification rows independent', () => {
    for (const fixture of GitHubDeliveryCertificationFixtures)
      expect(() => assertDeclaredGitHubRepository(fixture)).not.toThrow()
    expect(isDeclaredGitHubHost(repository)).toBe(true)
    expect(
      isDeclaredGitHubHost({ ...repository, hostClass: 'github_enterprise_server', host: 'github.example.test' })
    ).toBe(true)
    expect(isDeclaredGitHubHost({ ...repository, hostClass: 'github_enterprise_server', host: 'github.com' })).toBe(
      false
    )
    expect(isDeclaredGitHubHost({ ...repository, hostClass: 'github_com', host: 'github.example.test' })).toBe(false)
    expect(() => assertDeclaredGitHubRepository({ ...repository, apiBaseUrl: 'https://attacker.test/api/v3' })).toThrow(
      'INVALID_GITHUB_API_BASE'
    )
  })

  test('reconciles a lost response by exact repository, refs, and SHA without a hidden marker', () => {
    const branchExpectation: GitHubDeliveryExpectation = {
      operation: 'create_branch',
      deliveryOperation: 'create_branch',
      repositoryId: '42',
      host: 'github.com',
      sourceBranch: 'kitman/epic-1/task-1',
      targetSha: 'a'.repeat(40),
      effectMarker: 'marker-1'
    }

    expect(
      classifyGitHubProviderObservation(branchExpectation, {
        operation: 'create_branch',
        repositoryId: '42',
        host: 'github.com',
        sourceBranch: requiredPin(branchExpectation.sourceBranch, 'branch sourceBranch'),
        targetSha: requiredPin(branchExpectation.targetSha, 'branch targetSha')
      })
    ).toBe('found_same')
  })

  test('matches a lost PR only when repository, refs, SHAs, and marker match', () => {
    expect(classifyGitHubProviderObservation(expectation, pullRequest())).toBe('found_same')
    expect(classifyGitHubProviderObservation(expectation, pullRequest({ sourceSha: 'c'.repeat(40) }))).toBe(
      'found_conflict'
    )
    expect(classifyGitHubProviderObservation(expectation, pullRequest({ repositoryId: '99' }))).toBe('found_conflict')
    expect(classifyGitHubProviderObservation(expectation, null)).toBe('not_found')
  })

  test('requires update-branch reconciliation to confirm the requested new SHA', () => {
    const updateExpectation: GitHubDeliveryExpectation = {
      operation: 'update_branch',
      deliveryOperation: 'push_commit',
      repositoryId: '42',
      host: 'github.com',
      sourceBranch: 'kitman/epic-epic-1',
      sourceSha: 'b'.repeat(40),
      targetSha: 'a'.repeat(40),
      effectMarker: 'marker-1'
    }

    expect(
      classifyGitHubProviderObservation(updateExpectation, {
        operation: 'update_branch',
        repositoryId: '42',
        host: 'github.com',
        sourceBranch: 'kitman/epic-epic-1',
        targetSha: 'a'.repeat(40),
        resultingSha: 'c'.repeat(40)
      })
    ).toBe('found_conflict')
    expect(
      classifyGitHubProviderObservation(updateExpectation, {
        operation: 'update_branch',
        repositoryId: '42',
        host: 'github.com',
        sourceBranch: 'kitman/epic-epic-1',
        targetSha: 'a'.repeat(40),
        resultingSha: 'b'.repeat(40)
      })
    ).toBe('found_same')
  })

  test('requires every exact PR identity pin and a resulting SHA for merge', () => {
    const mergeExpectation: GitHubDeliveryExpectation = {
      ...expectation,
      operation: 'merge_pull_request',
      deliveryOperation: 'merge_intermediate',
      pullRequestNumber: '7'
    }

    expect(classifyGitHubProviderObservation(mergeExpectation, pullRequest({ operation: 'merge_pull_request' }))).toBe(
      'found_conflict'
    )
    expect(
      classifyGitHubProviderObservation(
        mergeExpectation,
        pullRequest({ operation: 'merge_pull_request', pullRequestNumber: '7' })
      )
    ).toBe('found_same')
    expect(
      classifyGitHubProviderObservation(
        mergeExpectation,
        pullRequest({ operation: 'merge_pull_request', pullRequestNumber: '7', resultingSha: '' })
      )
    ).toBe('found_conflict')
    expect(
      classifyGitHubProviderObservation(
        mergeExpectation,
        pullRequest({ operation: 'merge_pull_request', pullRequestNumber: '7', resultingSha: 'not-a-sha' })
      )
    ).toBe('found_conflict')
    expect(
      classifyGitHubProviderObservation(
        mergeExpectation,
        pullRequest({ operation: 'merge_pull_request', pullRequestNumber: '7', targetSha: 'c'.repeat(40) })
      )
    ).toBe('found_conflict')
  })

  test('matches SHA pins case-insensitively while rejecting malformed pins', () => {
    expect(
      classifyGitHubProviderObservation(
        { ...expectation, sourceSha: requiredPin(expectation.sourceSha, 'sourceSha').toUpperCase() },
        pullRequest({ sourceSha: requiredPin(expectation.sourceSha, 'sourceSha').toUpperCase() })
      )
    ).toBe('found_same')
    expect(classifyGitHubProviderObservation({ ...expectation, sourceSha: 'not-a-sha' }, pullRequest())).toBe(
      'found_conflict'
    )
  })

  test('maps policy operations to one provider operation and validates exact SHA', () => {
    expect(githubProviderOperationForDeliveryOperation('publish_check')).toBe('publish_check_run')
    expect(() => assertGitHubProviderOperation('create_change_request', 'create_pull_request')).not.toThrow()
    expect(() => assertGitHubProviderOperation('merge_final', 'create_pull_request')).toThrow(
      'PROVIDER_OPERATION_MISMATCH'
    )
    // SAFETY: a GitLab-only operation name is passed on purpose; the GitHub check must reject it.
    expect(() => assertGitHubProviderOperation('revert', 'revert_pull_request' as never)).toThrow(
      'UNSUPPORTED_PROVIDER_OPERATION'
    )
    expect(() => assertExactGitHubSha('a'.repeat(40), 'a'.repeat(40), 'target')).not.toThrow()
    expect(() => assertExactGitHubSha('a'.repeat(40), 'b'.repeat(40), 'target')).toThrow('TARGET_SHA_MISMATCH')
  })
})
