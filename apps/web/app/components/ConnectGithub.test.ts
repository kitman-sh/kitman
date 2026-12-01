import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./ConnectGithub.vue', import.meta.url), 'utf8')

const callback = readFileSync(new URL('../pages/connect/github.vue', import.meta.url), 'utf8')

const flow = readFileSync(new URL('./onboarding/Flow.vue', import.meta.url), 'utf8')

const settings = readFileSync(new URL('../pages/settings/[[section]].vue', import.meta.url), 'utf8')

describe('Connect GitHub in one click', () => {
  test("sends the person to the GitHub App's installation page the API signs for this Workspace", () => {
    expect(source).toContain('.startGithubConnection(workspaceId.value)')
    expect(source).toContain('window.location.assign(started.url)')
    expect(source).toContain("label = 'Connect GitHub'")
  })

  test('is offered in onboarding and settings only when the deployment has the GitHub App', () => {
    expect(flow).toContain('<ConnectGithub v-if="setup.oneClickConnect.github" label="Connect GitHub" />')
    expect(settings).toContain('forgeSettingsRows(forgeConnections.data.value ?? [], setup.data.value?.oneClickConnect')
    expect(settings).toContain(`<ConnectGithub v-if="row.action === 'github'" size="sm" />`)
  })

  test("GitHub's return completes the connection, then onboarding moves on to choosing repositories", () => {
    expect(callback).toContain('.completeGithubConnection(')
    expect(callback).toContain("const installationId = query('installation_id')")
    expect(callback).toContain('navigateTo(`${onboardingPath}?step=repositories`)')
  })

  test('returning from GitHub after changing which repositories the App reaches goes to choosing them', () => {
    expect(callback).toContain("query('setup_action') === 'update' && state === undefined")
  })

  test('says why when GitHub returns without an installation, or the API refuses it', () => {
    expect(callback).toContain("query('setup_action') === 'request'")
    expect(callback).toContain('role="alert"')
  })
})
