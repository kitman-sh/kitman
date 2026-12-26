import type { ForgeConnection } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { forgeAddressFor, forgeSettingsRows, forgeTokenErrors, forgeTokenPage } from './forge-settings'

const gitlabCom: ForgeConnection = {
  id: 'fc-1',
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  authKind: 'gitlab_oauth',
  status: 'connected',
  credentialConfigured: true,
  capabilities: [
    'repository_read',
    'repository_write',
    'change_request_read',
    'change_request_write',
    'webhook_manage'
  ],
  tls: {},
  supportEvidence: [],
  webhookActive: true,
  eventIngress: 'webhooks',
  externalAccountLogin: 'acme',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z'
}

const codeberg: ForgeConnection = {
  ...gitlabCom,
  id: 'fc-2',
  provider: 'forgejo',
  host: 'codeberg.org',
  baseUrl: 'https://codeberg.org',
  authKind: 'access_token',
  externalAccountLogin: 'danielroe',
  capabilities: ['repository_read', 'repository_write', 'change_request_read', 'change_request_write', 'webhook_manage']
}

const azure: ForgeConnection = {
  ...codeberg,
  id: 'fc-3',
  provider: 'azure-devops',
  host: 'dev.azure.com',
  baseUrl: 'https://dev.azure.com/acme',
  webhookActive: false,
  eventIngress: 'off',
  capabilities: ['repository_read', 'change_request_read']
}

const oneClick = { github: true, gitlab: true }

describe('the Forges settings rows', () => {
  test('shows a one-click forge by its name, account and webhook health, and offers the one-click forge not yet connected', () => {
    const rows = forgeSettingsRows([gitlabCom], oneClick)

    expect(rows[0]).toMatchObject({
      title: 'GitLab.com',
      detail: 'acme · webhooks healthy',
      status: { label: 'Connected', color: 'success' }
    })
    expect(rows.map(row => row.title)).toEqual(['GitLab.com', 'GitHub', 'With an access token'])
    expect(rows[1]).toMatchObject({ detail: "One click with Kitman's GitHub App", action: 'github' })
    expect(rows[2]).toMatchObject({
      detail: 'GitHub, GitLab, Forgejo, Gitea, Bitbucket, Azure DevOps or Gitee, on their own site or your server.',
      action: 'token'
    })
  })

  test('lists what a token-connected forge can and cannot do, in words', () => {
    const [row] = forgeSettingsRows([codeberg], { github: false, gitlab: false })

    expect(row).toMatchObject({ title: 'Forgejo · codeberg.org', detail: 'danielroe · webhooks healthy' })
    expect(row?.capabilities).toEqual({
      available:
        'Read repositories, create branches and commits, read ChangeRequests, open and update ChangeRequests, make webhooks',
      unavailable: 'Publish checks'
    })
    expect(row?.note).toBe(
      'Tasks move when a ChangeRequest opens, updates, merges or closes. Automation from CI state, review state and labels is unavailable on Forgejo.'
    )
  })

  test('says plainly when a forge is connected for reading and delivery only', () => {
    const [row] = forgeSettingsRows([azure], { github: false, gitlab: false })

    expect(row).toMatchObject({
      title: 'Azure DevOps · dev.azure.com',
      detail: 'danielroe · reading and delivery only'
    })
    expect(row?.capabilities?.unavailable).toBe(
      'Create branches and commits, open and update ChangeRequests, publish checks, make webhooks'
    )
    expect(row?.note).toBe(
      'Azure DevOps makes no webhooks Kitman can use, so it is connected for reading and delivery only. Task automation from its events is unavailable.'
    )
  })

  describe('the webhook warning', () => {
    const none = { github: false, gitlab: false }
    const unverifiedCodeberg = { ...codeberg, webhookActive: false }

    test('leads to choosing repositories while none bound from the forge has a webhook, apart from the detail', () => {
      const [row] = forgeSettingsRows([{ ...unverifiedCodeberg, bindingWebhooks: 'none' }], none)

      expect(row?.detail).toBe('danielroe')
      expect(row?.webhookWarning).toEqual({
        message:
          'Webhooks not verified. No repository is bound from this forge yet, so Tasks will not move on its events. Choose repositories and Kitman makes a webhook on each.',
        fix: 'choose-repositories'
      })
    })

    test('clears once a repository bound from the forge, by any Team, has an active webhook', () => {
      const [row] = forgeSettingsRows([{ ...unverifiedCodeberg, bindingWebhooks: 'active' }], none)

      expect(row?.webhookWarning).toBeUndefined()
      expect(row?.detail).toBe('danielroe · webhooks healthy')
    })

    test('points to the repositories when Kitman could not make their webhooks', () => {
      const [row] = forgeSettingsRows([{ ...unverifiedCodeberg, bindingWebhooks: 'missing' }], none)

      expect(row?.webhookWarning?.fix).toBe('see-repositories')
      expect(row?.webhookWarning?.message).toContain('Tasks will not move on its events')
    })

    test('says GitLab without webhooks, as from localhost, is asked every 15 minutes instead', () => {
      const [row] = forgeSettingsRows([{ ...gitlabCom, webhookActive: false, bindingWebhooks: 'missing' }], none)

      expect(row?.webhookWarning?.message).toContain('looks at their open ChangeRequests every 15 minutes')
    })

    test('waits for the listing to say, and never shows on a verified, disconnected, webhook-less or GitHub connection', () => {
      const unbound = { ...unverifiedCodeberg, bindingWebhooks: 'none' } as const

      expect(forgeSettingsRows([unverifiedCodeberg], none)[0]?.webhookWarning).toBeUndefined()
      expect(forgeSettingsRows([{ ...unbound, webhookActive: true }], none)[0]?.webhookWarning).toBeUndefined()
      expect(forgeSettingsRows([{ ...azure, bindingWebhooks: 'none' }], none)[0]?.webhookWarning).toBeUndefined()
      expect(forgeSettingsRows([{ ...unbound, status: 'disconnected' }], none)[0]?.webhookWarning).toBeUndefined()

      const [enterprise] = forgeSettingsRows([{ ...unbound, provider: 'github', host: 'github.example.com' }], none)

      expect(enterprise?.webhookWarning).toBeUndefined()
      expect(enterprise?.note).toBe(
        'Kitman makes webhooks only through a GitHub App. Here it looks at open ChangeRequests every 15 minutes, so their Tasks move a little later, and no Loop starts on an event from GitHub.'
      )
    })
  })

  test('marks a connection that needs attention, and offers no one-click connect the Workspace cannot use', () => {
    const rows = forgeSettingsRows([{ ...gitlabCom, status: 'degraded' }], { github: false, gitlab: true })

    expect(rows[0]?.status).toEqual({ label: 'Needs attention', color: 'warning' })
    expect(rows.map(row => row.title)).toEqual(['GitLab.com', 'With an access token'])
  })
})

describe('the access-token form', () => {
  const valid = { provider: 'forgejo', baseUrl: 'https://codeberg.org', accessToken: 'token-1' } as const

  test('accepts a provider, an https address and a token', () => {
    expect(forgeTokenErrors(valid)).toEqual({})
  })

  test("fills in GitHub's or GitLab's own address, and leaves one the person typed", () => {
    expect(forgeAddressFor('github', '')).toBe('https://github.com')
    expect(forgeAddressFor('gitlab', 'https://github.com')).toBe('https://gitlab.com')
    expect(forgeAddressFor('forgejo', 'https://gitlab.com')).toBe('')
    expect(forgeAddressFor('github', 'https://github.example.com')).toBe('https://github.example.com')
  })

  test("leads to GitHub's and GitLab's page for a new token", () => {
    expect(forgeTokenPage('github', 'https://github.com')).toEqual({
      label: 'Create the token on GitHub',
      url: 'https://github.com/settings/tokens/new?description=Kitman&scopes=repo%2Cworkflow'
    })
    expect(forgeTokenPage('gitlab', 'https://gitlab.example.com')?.url).toContain('https://gitlab.example.com/-/')
    expect(forgeTokenPage('gitlab', 'gitlab')).toBeUndefined()
    expect(forgeTokenPage('forgejo', 'https://codeberg.org')).toBeUndefined()
  })

  test('names what is missing, field by field', () => {
    expect(forgeTokenErrors({ provider: undefined, baseUrl: '', accessToken: '' })).toEqual({
      provider: 'Choose which forge this is.',
      baseUrl: "Enter the forge's address.",
      accessToken: 'Paste an access token.'
    })
  })

  test('refuses an address Kitman would not call', () => {
    expect(forgeTokenErrors({ ...valid, baseUrl: 'http://codeberg.org' }).baseUrl).toBe(
      'The address must start with https://.'
    )
    expect(forgeTokenErrors({ ...valid, baseUrl: 'codeberg' }).baseUrl).toBe('The address must start with https://.')
    expect(forgeTokenErrors({ ...valid, baseUrl: 'https://me:secret@codeberg.org' }).baseUrl).toBe(
      'Leave sign-in details, queries and fragments out of the address; the token goes below.'
    )
  })

  test('asks Azure DevOps for the organization in its address', () => {
    expect(forgeTokenErrors({ ...valid, provider: 'azure-devops', baseUrl: 'https://dev.azure.com' }).baseUrl).toBe(
      'Include the organization, such as https://dev.azure.com/your-organization.'
    )
    expect(forgeTokenErrors({ ...valid, provider: 'azure-devops', baseUrl: 'https://dev.azure.com/acme' })).toEqual({})
  })
})
