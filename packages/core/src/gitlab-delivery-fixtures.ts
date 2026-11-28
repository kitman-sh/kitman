import type { DeclaredGitLabProject } from './gitlab-delivery'

/** Non-secret certification fixtures. They intentionally describe two independent rows. */
export const GitLabDeliveryCertificationFixtures = [
  {
    rowId: 'DELIVERY-GITLAB-COM-EPIC-INTEGRATION-V1',
    hostClass: 'gitlab_com' as const,
    host: 'gitlab.com',
    projectId: 'fixture-gitlab-com-project',
    owner: 'kitman-fixtures',
    repositoryName: 'epic-delivery',
    adapterVersion: 'gitlab.v1',
    accountScopeDigest: '1'.repeat(64),
    apiBaseUrl: 'https://gitlab.com/api/v4',
    protectionProfile: 'protected-default-human-merge',
    authMode: 'runner_secret_ref'
  },
  {
    rowId: 'DELIVERY-GITLAB-SELF-MANAGED-EPIC-INTEGRATION-V1',
    hostClass: 'gitlab_self_managed' as const,
    host: 'gitlab.example.test',
    projectId: 'fixture-gitlab-self-managed-project',
    owner: 'kitman-fixtures',
    repositoryName: 'epic-delivery',
    adapterVersion: 'gitlab.v1',
    accountScopeDigest: '2'.repeat(64),
    apiBaseUrl: 'https://gitlab.example.test/api/v4',
    protectionProfile: 'protected-default-human-merge',
    authMode: 'runner_secret_ref'
  }
] as const satisfies readonly (DeclaredGitLabProject & {
  readonly protectionProfile: string
  readonly authMode: string
})[]
