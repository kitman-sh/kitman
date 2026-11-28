import type * as Schema from 'effect/Schema'
import { guard, jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  RunnerCapabilities,
  RepoBindingCredentialProviderTypes,
  RepoBindingCredentialRef,
  RepoBindingTargetOverride,
  RunnerRepoBindingCapability,
  findForbiddenRepoBindingSecretPath,
  normalizeRepoBindingPathPrefix,
  RepoBindingCreate,
  type RepoBinding as RepoBindingValue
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

function repoBinding(overrides: Partial<RepoBindingValue> = {}): RepoBindingValue {
  return {
    id: 'repo-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    name: 'acme',
    repositoryUrl: 'https://github.com/acme/acme.git',
    pathPrefix: 'platform',
    defaultTargetBranch: 'main',
    expectedBranch: 'main',
    expectedCommitSha: 'abc123',
    credentialRefs: [{ kind: 'runner_secret', runnerSecretName: 'github-token', providerType: 'env' }],
    status: 'active',
    createdAt: new Date('2026-06-01T00:00:00.000Z').toISOString(),
    updatedAt: new Date('2026-06-01T00:00:00.000Z').toISOString(),
    ...overrides
  }
}

describe('RepoBinding core contracts', () => {
  test('models required credential references without credential values', () => {
    const validator = guard(RepoBindingCredentialRef)

    expect(RepoBindingCredentialProviderTypes).toEqual(['env', 'file', 'exec'])
    expect(validator({ kind: 'runner_secret', runnerSecretName: 'github-token', providerType: 'env' })).toBe(true)
    expect(validator({ kind: 'local_env', envName: 'GITHUB_TOKEN' })).toBe(true)
    expect(validator({ kind: 'ssh_agent' })).toBe(true)
    expect(validator({ kind: 'runner_secret', token: 'secret' })).toBe(false)
    expect(findForbiddenRepoBindingSecretPath(repoBinding())).toBeUndefined()
    expect(
      findForbiddenRepoBindingSecretPath({ repositoryUrl: 'https://token:x-oauth-basic@github.com/org/repo.git' })
    ).toBe('repositoryUrl')
    expect(
      findForbiddenRepoBindingSecretPath({ credentialRefs: [{ kind: 'runner_secret', secretValue: 'ghp_secret' }] })
    ).toBe('credentialRefs.0.secretValue')
  })

  test('validates repository-relative path prefixes', () => {
    const validator = guard(RepoBindingCreate)

    const validInput = {
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      name: 'acme',
      pathPrefix: 'packages/platform',
      defaultTargetBranch: 'main'
    }

    expect(validator(validInput)).toBe(true)
    expect(normalizeRepoBindingPathPrefix('packages/platform')).toBe('packages/platform')

    for (const pathPrefix of [
      '/packages/platform',
      '../platform',
      'packages/../platform',
      'packages\\platform',
      '',
      '   ',
      ' packages/platform',
      'packages/platform ',
      'packages//platform'
    ]) {
      expect(validator({ ...validInput, pathPrefix })).toBe(false)
      expect(normalizeRepoBindingPathPrefix(pathPrefix)).toBeUndefined()
    }
  })

  test('defines target branch override and runner RepoBinding capability advertisement', () => {
    expect(Object.keys(schemaProperties(RepoBindingTargetOverride))).toEqual(['targetBranch'])
    expect(requiredFields(RunnerRepoBindingCapability)).toEqual([
      'repoBindingId',
      'provider',
      'host',
      'accessModes',
      'credentialProviderTypes',
      'authenticated'
    ])
    expect(Object.keys(schemaProperties(RunnerRepoBindingCapability))).toEqual([
      'repoBindingId',
      'provider',
      'host',
      'accessModes',
      'credentialProviderTypes',
      'authenticated',
      'canPush'
    ])
    expect(Object.keys(schemaProperties(RunnerCapabilities))).toContain('repoBindings')
  })
})
