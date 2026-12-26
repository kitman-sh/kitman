import type * as Schema from 'effect/Schema'
import { guard, jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  ForgeConnection,
  ForgeConnectionWrite,
  ChangeRequestProviderIntegrationMetadata,
  ChangeRequestProviderWebhookReceipt,
  gitlabRepositoryTokenPageUrl,
  githubTokenPageUrl,
  gitlabTokenPageUrl,
  ProviderChangeRequestWebhookEvent
} from './integration'

type SchemaProperties = { readonly [field: string]: JsonValue }

function schemaProperties(schema: Schema.Top) {
  // SAFETY: these contracts are Structs, whose JSON Schema is an object schema.
  return (jsonSchema(schema).properties ?? {}) as SchemaProperties
}

describe('ChangeRequest provider integration contracts', () => {
  test('keeps stored forge credentials write-only', () => {
    const write = guard(ForgeConnectionWrite)
    const read = guard(ForgeConnection)
    expect(
      write({
        provider: 'github',
        host: 'github.com',
        authKind: 'github_app',
        installationId: '42',
        privateKey: 'private-key'
      })
    ).toBe(true)
    expect(
      read({
        id: 'connection-1',
        workspaceId: 'workspace-1',
        provider: 'github',
        host: 'github.com',
        authKind: 'github_app',
        status: 'connected',
        capabilities: ['repository_read'],
        credentialConfigured: true,
        webhookActive: false,
        privateKey: 'must-never-be-returned',
        createdAt: '2026-08-14T00:00:00.000Z',
        updatedAt: '2026-08-14T00:00:00.000Z'
      })
    ).toBe(false)
    expect(
      write({
        provider: 'gitlab',
        host: 'gitlab.com',
        authKind: 'gitlab_personal_access_token',
        accessToken: 'glpat-secret'
      })
    ).toBe(true)
    expect(
      write({
        provider: 'gitlab',
        host: 'gitlab.com',
        authKind: 'gitlab_personal_access_token',
        accessToken: 'glpat-secret',
        refreshToken: 'not-supported'
      })
    ).toBe(false)
    expect(write({ provider: 'gitlab', host: 'gitlab.com', authKind: 'gitlab_oauth', accessToken: 'token' })).toBe(
      false
    )
  })

  test('publishes a CA reference and capability evidence without CA contents or self-asserted ownership', () => {
    const write = guard(ForgeConnectionWrite)
    const read = guard(ForgeConnection)
    expect(
      write({
        provider: 'github',
        host: 'github.enterprise.example',
        authKind: 'github_app',
        installationId: '42',
        appId: 'app-1',
        privateKey: 'write-only',
        tls: { customCaRef: 'KITMAN_FORGE_CA_ENTERPRISE' }
      })
    ).toBe(true)
    expect(
      write({
        provider: 'github',
        host: 'github.enterprise.example',
        authKind: 'github_app',
        tls: { customCaRef: 'workspace-ca:enterprise' }
      })
    ).toBe(false)
    expect(
      read({
        id: 'connection-1',
        workspaceId: 'workspace-1',
        provider: 'github',
        host: 'github.enterprise.example',
        authKind: 'github_app',
        status: 'connected',
        eventIngress: 'webhooks',
        capabilities: ['repository_read'],
        credentialConfigured: true,
        webhookActive: true,
        tls: { customCaRef: 'KITMAN_FORGE_CA_ENTERPRISE' },
        supportEvidence: [
          {
            capability: 'repository_read',
            support: 'certified',
            observedAt: '2026-08-14T00:00:00.000Z'
          }
        ],
        createdAt: '2026-08-14T00:00:00.000Z',
        updatedAt: '2026-08-14T00:00:00.000Z'
      })
    ).toBe(true)
    expect(Object.keys(schemaProperties(ForgeConnection))).not.toContain('customCaPem')

    for (const removed of ['administratorOwned', 'allowedHosts'])
      expect(Object.keys(schemaProperties(ForgeConnectionWrite))).not.toContain(removed)
  })
  test('stores provider app and OAuth metadata without credentials or raw webhook data', () => {
    const validator = guard(ChangeRequestProviderIntegrationMetadata)

    expect(
      validator({
        provider: 'github',
        host: 'github.com',
        authKind: 'github_app',
        externalAccountId: '12345',
        externalAccountLogin: 'acme',
        appId: '98765',
        appSlug: 'kitman-reviewer',
        installationId: '54321',
        scopes: ['pull_requests:read'],
        webhookActive: true
      })
    ).toBe(true)
    expect(
      validator({
        provider: 'gitlab',
        host: 'gitlab.com',
        authKind: 'oauth_app',
        externalAccountId: '24680',
        externalAccountLogin: 'acme',
        scopes: ['api'],
        webhookActive: true
      })
    ).toBe(true)

    expect(Object.keys(schemaProperties(ChangeRequestProviderIntegrationMetadata))).not.toEqual(
      expect.arrayContaining(['token', 'accessToken', 'webhookSecret', 'privateKey', 'rawProviderPayload'])
    )
    expect(validator({ provider: 'github', host: 'github.com', authKind: 'github_app', webhookSecret: 'secret' })).toBe(
      false
    )
    expect(
      validator({
        provider: 'github',
        host: 'github.com',
        authKind: 'github_app',
        appSlug: 'raw provider payload'
      })
    ).toBe(false)
    expect(
      validator({
        provider: 'github',
        host: 'github.com',
        authKind: 'github_app',
        appSlug: 'RAW_PROVIDER_PAYLOAD'
      })
    ).toBe(false)
    expect(validator({ provider: 'github', host: 'github.com', authKind: 'github_app', appSlug: 'private-key' })).toBe(
      false
    )
    expect(validator({ provider: 'gitlab', host: 'gitlab.com', authKind: 'oauth_app', scopes: ['glpat-secret'] })).toBe(
      false
    )
    expect(validator({ provider: 'gitlab', host: 'gitlab.com', authKind: 'oauth_app', scopes: ['api_key'] })).toBe(
      false
    )
  })

  test('defines shared normalized webhook receipt metadata without raw payload fields', () => {
    const eventValidator = guard(ProviderChangeRequestWebhookEvent)
    const receiptValidator = guard(ChangeRequestProviderWebhookReceipt)

    expect(eventValidator('change_request_opened')).toBe(true)
    expect(eventValidator('change_request_ready_for_review')).toBe(true)
    expect(
      receiptValidator({
        provider: 'gitlab',
        eventName: 'Merge Request Hook',
        deliveryId: 'delivery-1',
        normalizedEvent: 'change_request_opened',
        changeRequestCount: 1,
        admittedLoopDispatchCount: 1
      })
    ).toBe(true)
    expect(
      receiptValidator({
        provider: 'github',
        eventName: 'pull_request',
        rawProviderPayload: { action: 'opened' },
        changeRequestCount: 0,
        admittedLoopDispatchCount: 0
      })
    ).toBe(false)
    expect(
      receiptValidator({
        provider: 'github',
        eventName: 'pull_request',
        deliveryId: 'ghp_secret',
        changeRequestCount: 0,
        admittedLoopDispatchCount: 0
      })
    ).toBe(false)
    expect(
      receiptValidator({
        provider: 'github',
        eventName: 'Raw Log',
        changeRequestCount: 0,
        admittedLoopDispatchCount: 0
      })
    ).toBe(false)
  })
})

describe('gitlabTokenPageUrl', () => {
  test("opens the instance's new token page named Kitman with the api scope", () => {
    const url = new URL(gitlabTokenPageUrl('gitlab.example.com'))

    expect(`${url.origin}${url.pathname}`).toBe('https://gitlab.example.com/-/user_settings/personal_access_tokens')
    expect(url.searchParams.get('name')).toBe('Kitman')
    expect(url.searchParams.get('scopes')).toBe('api')
  })
})

describe('githubTokenPageUrl', () => {
  test("opens GitHub's new token page named Kitman with the repo and workflow scopes", () => {
    const url = new URL(githubTokenPageUrl('github.com'))

    expect(`${url.origin}${url.pathname}`).toBe('https://github.com/settings/tokens/new')
    expect(url.searchParams.get('description')).toBe('Kitman')
    expect(url.searchParams.get('scopes')).toBe('repo,workflow')
  })
})

describe('gitlabRepositoryTokenPageUrl', () => {
  const repository = { owner: 'acme/tools', name: 'api' }

  test("opens the project's own access tokens, or where a person makes a fine-grained one", () => {
    expect(gitlabRepositoryTokenPageUrl('gitlab.example.com', repository, false)).toBe(
      'https://gitlab.example.com/acme/tools/api/-/settings/access_tokens'
    )
    expect(gitlabRepositoryTokenPageUrl('gitlab.example.com', repository, true)).toBe(
      'https://gitlab.example.com/-/user_settings/personal_access_tokens/granular/new'
    )
  })
})
