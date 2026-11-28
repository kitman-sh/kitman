import type { DeclaredGitHubRepository } from './github-delivery'

/** Non-secret certification fixtures. Hosted GitHub and GHES remain independent rows. */
export const GitHubDeliveryCertificationFixtures = [
  {
    rowId: 'DELIVERY-GITHUB-COM-EPIC-INTEGRATION-V1',
    hostClass: 'github_com' as const,
    host: 'github.com',
    repositoryId: 'fixture-github-com-repository',
    owner: 'kitman-fixtures',
    repositoryName: 'epic-delivery',
    adapterVersion: 'github.v1',
    apiVersion: '2022-11-28',
    accountScopeDigest: '1'.repeat(64),
    apiBaseUrl: 'https://api.github.com',
    protectionProfile: 'protected-default-human-merge',
    authMode: 'runner_secret_ref'
  },
  {
    rowId: 'DELIVERY-GHES-EPIC-INTEGRATION-V1',
    hostClass: 'github_enterprise_server' as const,
    host: 'github.example.test',
    repositoryId: 'fixture-ghes-repository',
    owner: 'kitman-fixtures',
    repositoryName: 'epic-delivery',
    adapterVersion: 'github.v1',
    apiVersion: '2022-11-28',
    accountScopeDigest: '2'.repeat(64),
    apiBaseUrl: 'https://github.example.test/api/v3',
    protectionProfile: 'protected-default-human-merge',
    authMode: 'runner_secret_ref'
  }
] as const satisfies readonly (DeclaredGitHubRepository & {
  readonly protectionProfile: string
  readonly authMode: string
})[]
