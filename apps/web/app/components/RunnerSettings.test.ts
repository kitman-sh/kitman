import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { runnerSandboxChoices } from '../../shared/types/runner-settings'

const source = readFileSync(new URL('./RunnerSettings.vue', import.meta.url), 'utf8')

const panel = readFileSync(new URL('./RunnerPanel.vue', import.meta.url), 'utf8')

const mutations = readFileSync(new URL('../composables/use-runner-operations.ts', import.meta.url), 'utf8')

describe('Runner settings', () => {
  test('are in each Runner panel, editable by whoever may manage the Runner', () => {
    expect(panel).toContain(
      '<RunnerSettings v-if="runner.settings" :runner="runner" :settings="runner.settings" :can-manage="canManage" :me="me" />'
    )
    expect(source).toContain('<form v-if="canManage"')

    for (const setting of ['dockerImage', 'checkHosts', 'checkDockerImage', 'checkRegistryImage'])
      expect(source).toContain(`shownRunnerSetting(settings.${setting})`)
  })

  test('take auto or any whole number for both pools, and show auto with the number the Runner applies', () => {
    expect(source).toContain('<UInput v-model="form[setting]"')
    expect(source).toContain('shownConcurrency(props.settings[setting], props.runner.appliedSettings?.[setting])')
    expect(source).not.toContain('UInputNumber')
  })

  test('save only what changed, and show the server reason a change failed', () => {
    expect(source).toContain('updateSettings.mutateAsync({ runnerId: props.runner.id, settings: changes.value })')
    expect(source).toContain('{{ updateSettings.error.value.message }}')
    expect(source).toMatch(/try \{\s+await updateSettings\.mutateAsync/u)
    expect(mutations).toContain('.updateRunnerSettings(runnerId, settings)')
  })

  test('offer host only for a personal Runner, and say it takes the machine’s consent', () => {
    const offered = (personal: boolean) => runnerSandboxChoices({ personal, unavailable: [] }).map(({ value }) => value)

    expect(offered(true)).toEqual(['srt', 'docker', 'vm', 'host'])
    expect(offered(false)).toEqual(['srt', 'docker', 'vm'])
    expect(source).toContain('KITMAN_RUNNER_ALLOW_FULL_ACCESS=1')
  })

  test('show what the Runner applies now where it differs, and the history of changes', () => {
    expect(source).toContain('runnerSettingsNotApplied(props.settings, props.runner.appliedSettings, {')
    expect(source).toContain('runnerSettingChangeSentence(change, me)')
    expect(mutations).toContain('.listRunnerSettingsHistory(runnerId.value)')
  })

  test('let runner owners toggle detected harnesses on or off', () => {
    expect(source).toContain('v-for="harness in runnerHarnesses"')
    expect(source).toContain('isHarnessEnabled(harness)')
    expect(source).toContain('setHarnessEnabled(harness, enabled)')
  })
})
