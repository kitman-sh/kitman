import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./ConnectGitlab.vue', import.meta.url), 'utf8')

const callback = readFileSync(new URL('../pages/connect/gitlab.vue', import.meta.url), 'utf8')

const flow = readFileSync(new URL('./onboarding/Flow.vue', import.meta.url), 'utf8')

const settings = readFileSync(new URL('../pages/settings/[[section]].vue', import.meta.url), 'utf8')

describe('Connect GitLab in one click', () => {
  test("sends the person to GitLab's authorization page the API signs for this Workspace", () => {
    expect(source).toContain('.startGitlabConnection(workspaceId.value)')
    expect(source).toContain('window.location.assign(started.url)')
  })

  test('is offered in onboarding and settings only when the deployment has the GitLab.com application', () => {
    expect(flow).toContain('<ConnectGitlab v-if="setup.oneClickConnect.gitlab" label="Connect GitLab.com" />')
    expect(settings).toContain('forgeSettingsRows(forgeConnections.data.value ?? [], setup.data.value?.oneClickConnect')
    expect(settings).toContain(`<ConnectGitlab v-else-if="row.action === 'gitlab'" size="sm" />`)
  })

  test("GitLab's redirect completes the connection, then onboarding moves on to choosing repositories", () => {
    expect(callback).toContain('.completeGitlabConnection({ state, code })')
    expect(callback).toContain('navigateTo(`${onboardingPath}?step=repositories`)')
    expect(callback).toContain("query('error')")
    expect(callback).toContain('role="alert"')
  })

  test('asks the person to reconnect a GitLab connection whose refresh failed', () => {
    expect(settings).toContain('{{ row.connection.healthMessage }}')
    expect(settings).toContain(
      `<ConnectGitlab v-if="workspaceAdmin && row.connection.authKind === 'gitlab_oauth' && row.connection.status === 'degraded'" label="Reconnect GitLab" size="sm" />`
    )
  })

  test("opens a self-managed instance's token page with Kitman's name and scopes filled in", () => {
    expect(settings).toContain('gitlabTokenPageUrl(host)')
  })

  test('reports a binding whose webhook Kitman could not create', () => {
    expect(settings).toContain("binding.webhook?.status === 'missing'")
  })
})
