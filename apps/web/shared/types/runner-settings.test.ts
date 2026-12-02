import { describe, expect, test } from 'vitest'
import type { RunnerSettings } from '@kitman/core'
import {
  runnerSettingChangeSentence,
  runnerSettingLabels,
  runnerSettingsForm,
  runnerSettingsNotApplied,
  runnerSettingsUpdate
} from './runner-settings'

const settings: RunnerSettings = {
  concurrency: 1,
  verificationConcurrency: 2,
  sandbox: 'srt',
  dockerImage: null,
  checkHosts: ['registry.npmjs.org'],
  checkDockerImage: null,
  checkRegistryImage: null
}

const personal = { shared: false, problems: [] }

const pinned = `agents@sha256:${'d'.repeat(64)}`

describe('Runner settings form', () => {
  test('sends only what changed, an empty image clearing it', () => {
    const form = runnerSettingsForm({ ...settings, dockerImage: pinned })

    expect(runnerSettingsUpdate({ ...settings, dockerImage: pinned }, form)).toEqual({})
    expect(
      runnerSettingsUpdate(
        { ...settings, dockerImage: pinned },
        { ...form, concurrency: 3, dockerImage: ' ', checkHosts: 'registry.npmjs.org, github.com' }
      )
    ).toEqual({ concurrency: 3, dockerImage: null, checkHosts: ['registry.npmjs.org', 'github.com'] })
  })

  test('changes verification concurrency as it changes concurrency', () => {
    const form = runnerSettingsForm({ ...settings, concurrency: 8 })

    expect(form.verificationConcurrency).toBe(2)
    expect(runnerSettingsUpdate({ ...settings, concurrency: 8 }, { ...form, verificationConcurrency: 3 })).toEqual({
      verificationConcurrency: 3
    })
    expect(runnerSettingLabels.verificationConcurrency).toBe('Verification concurrency')
  })

  test('says a Runner at the default runs one Verification per 3 of its cores', () => {
    expect(
      runnerSettingsNotApplied(
        { ...settings, concurrency: 16, verificationConcurrency: 32 },
        { ...settings, concurrency: 16, verificationConcurrency: 8, fullAccessAllowed: false },
        personal
      )
    ).toEqual([
      "Verification concurrency: 8 now, because at the default it runs one Verification per 3 of its machine's cores."
    ])
  })

  test('says nothing of verification concurrency for a Runner from before it', () => {
    const { verificationConcurrency: _, ...applied } = settings

    expect(runnerSettingsNotApplied(settings, { ...applied, fullAccessAllowed: false }, personal)).toEqual([])
    expect(
      runnerSettingsNotApplied(
        settings,
        { ...settings, verificationConcurrency: 1, fullAccessAllowed: false },
        personal
      )
    ).toEqual(['Verification concurrency: 1 now, because it runs no more Verifications at once than its concurrency.'])
    expect(
      runnerSettingsNotApplied(
        { ...settings, concurrency: 8, verificationConcurrency: 3 },
        { ...settings, concurrency: 8, fullAccessAllowed: false },
        personal
      )
    ).toEqual(['Verification concurrency: 2 now, because it applies this at its next heartbeat.'])
  })

  test('says what the Runner applies instead, and why', () => {
    expect(runnerSettingsNotApplied(settings, undefined, personal)).toEqual([])
    expect(
      runnerSettingsNotApplied(
        { ...settings, sandbox: 'host', dockerImage: pinned },
        {
          ...settings,
          fullAccessAllowed: false
        },
        personal
      )
    ).toEqual([
      'Sandbox: srt now, because its machine does not allow agents on the host; set KITMAN_RUNNER_ALLOW_FULL_ACCESS=1 there.',
      'Docker image: none now, because images apply when the Runner restarts.'
    ])
  })

  test('says why the Runner runs another sandbox for good, where it does', () => {
    const docker = { ...settings, sandbox: 'docker' as const }
    const inSrt = { ...settings, fullAccessAllowed: false }

    expect(runnerSettingsNotApplied(docker, inSrt, { shared: true, problems: [] })).toEqual([
      'Sandbox: srt now, because a shared Runner runs its agents where its machine can, in docker or else srt.'
    ])
    expect(runnerSettingsNotApplied(docker, inSrt, { shared: false, problems: [{ code: 'sandbox_missing' }] })).toEqual(
      ["Sandbox: srt now, because its machine cannot run docker; see the Runner's Problems."]
    )
    expect(runnerSettingsNotApplied(docker, inSrt, personal)).toEqual([
      'Sandbox: srt now, because it applies this at its next heartbeat.'
    ])
  })

  test('tells each change as who set which setting from what to what', () => {
    const change = {
      id: 'change-1',
      setting: 'concurrency',
      from: 1,
      to: 3,
      actorType: 'human',
      actorId: 'user-1',
      source: 'person',
      changedAt: '2026-11-15T10:00:00.000Z'
    } as const

    expect(runnerSettingChangeSentence(change, 'user-1')).toBe('You set concurrency from 1 to 3.')
    expect(runnerSettingChangeSentence({ ...change, actorType: 'agent', source: 'environment' }, 'user-1')).toBe(
      "The Runner's environment variables set concurrency from 1 to 3."
    )
    expect(runnerSettingChangeSentence(change, 'user-2')).toBe('Workspace member user-1 set concurrency from 1 to 3.')
    expect(runnerSettingChangeSentence({ ...change, actorType: 'delegated_agent' }, 'user-2')).toBe(
      'Agent user-1 set concurrency from 1 to 3.'
    )
  })
})
