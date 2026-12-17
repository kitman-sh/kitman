import { describe, expect, test } from 'vitest'
import type { RunnerSettings } from '@kitman/core'
import {
  runnerSettingChangeSentence,
  runnerAppliesPriority,
  runnerPriorityNotes,
  runnerSettingLabels,
  runnerSettingsForm,
  runnerSettingsFormRefusals,
  runnerSettingsNotApplied,
  runnerSettingsSavedStatus,
  runnerSettingsUpdate,
  shownVerificationConcurrency
} from './runner-settings'

const settings = {
  concurrency: 1,
  verificationConcurrency: 2,
  priority: 'normal',
  sandbox: 'srt',
  dockerImage: null,
  checkHosts: ['registry.npmjs.org'],
  checkDockerImage: null,
  checkRegistryImage: null,
  failedWorkspaceRetentionHours: 0
} satisfies RunnerSettings

const personal = { shared: false, problems: [], readsAutoSettings: true }

const pinned = `agents@sha256:${'d'.repeat(64)}`

describe('Runner settings form', () => {
  test('sends only what changed, an empty image clearing it', () => {
    const form = runnerSettingsForm({ ...settings, dockerImage: pinned })

    expect(runnerSettingsUpdate({ ...settings, dockerImage: pinned }, form)).toEqual({})
    expect(
      runnerSettingsUpdate(
        { ...settings, dockerImage: pinned },
        { ...form, concurrency: '3', dockerImage: ' ', checkHosts: 'registry.npmjs.org, github.com' }
      )
    ).toEqual({ concurrency: 3, dockerImage: null, checkHosts: ['registry.npmjs.org', 'github.com'] })
  })

  test('validates and updates failed workspace retention hours from 0 up', () => {
    const form = runnerSettingsForm(settings)

    expect(runnerSettingsUpdate(settings, { ...form, failedWorkspaceRetentionHours: '24' })).toEqual({
      failedWorkspaceRetentionHours: 24
    })
    expect(runnerSettingsFormRefusals({ ...form, failedWorkspaceRetentionHours: '0' })).toEqual({})
    expect(runnerSettingsFormRefusals({ ...form, failedWorkspaceRetentionHours: '-1' })).toEqual({
      failedWorkspaceRetentionHours: 'Enter a whole number from 0 up.'
    })
  })

  test('tracks disabledHarnesses opt-out changes', () => {
    const form = runnerSettingsForm(settings)

    expect(runnerSettingsUpdate(settings, form)).toEqual({})
    expect(runnerSettingsUpdate(settings, { ...form, disabledHarnesses: ['codex', 'antigravity'] })).toEqual({
      disabledHarnesses: ['antigravity', 'codex']
    })

    const withDisabled = { ...settings, disabledHarnesses: ['antigravity'] }
    const reEnabledForm = { ...runnerSettingsForm(withDisabled), disabledHarnesses: [] }

    expect(runnerSettingsUpdate(withDisabled, reEnabledForm)).toEqual({ disabledHarnesses: [] })
  })

  test('changes verification concurrency as it changes concurrency', () => {
    const form = runnerSettingsForm({ ...settings, concurrency: 8 })

    expect(form.verificationConcurrency).toBe('2')
    expect(runnerSettingsUpdate({ ...settings, concurrency: 8 }, { ...form, verificationConcurrency: '3' })).toEqual({
      verificationConcurrency: 3
    })
    expect(runnerSettingLabels.verificationConcurrency).toBe('Verification concurrency')
  })

  test('sets verification concurrency to auto or a whole number, and concurrency above 32', () => {
    const form = runnerSettingsForm({ ...settings, verificationConcurrency: 'auto' })

    expect(form.verificationConcurrency).toBe('auto')
    expect(runnerSettingsUpdate({ ...settings, verificationConcurrency: 'auto' }, form)).toEqual({})
    expect(
      runnerSettingsUpdate(settings, { ...runnerSettingsForm(settings), verificationConcurrency: 'auto' })
    ).toEqual({ verificationConcurrency: 'auto' })
    expect(runnerSettingsUpdate(settings, { ...runnerSettingsForm(settings), concurrency: '40' })).toEqual({
      concurrency: 40
    })
    expect(
      runnerSettingsUpdate(
        { ...settings, concurrency: 4 },
        { ...runnerSettingsForm({ ...settings, concurrency: 4 }), verificationConcurrency: '32' }
      )
    ).toEqual({ verificationConcurrency: 32 })
  })

  test('refuses a number that is not a whole number from 1 up, rather than saving another', () => {
    const form = runnerSettingsForm({ ...settings, concurrency: 3 })

    expect(runnerSettingsFormRefusals(form)).toEqual({})

    for (const typed of ['0', '1.5', '', ' ', '-1', '1e3', 'auto', '9007199254740992']) {
      expect(runnerSettingsFormRefusals({ ...form, concurrency: typed })).toEqual({
        concurrency: 'Enter a whole number from 1 up.'
      })
      expect(runnerSettingsUpdate({ ...settings, concurrency: 3 }, { ...form, concurrency: typed })).toEqual({})
    }

    for (const typed of ['0', '2.5', '', 'many'])
      expect(runnerSettingsFormRefusals({ ...form, verificationConcurrency: typed })).toEqual({
        verificationConcurrency: 'Enter a whole number from 1 up.'
      })
  })

  test('says a Runner that does not read auto applies concurrency above 32, or 32 Verifications, only once updated', () => {
    const forty = { ...settings, concurrency: 40, verificationConcurrency: 'auto' as const }
    const older = { ...personal, readsAutoSettings: false }

    expect(
      runnerSettingsNotApplied(
        forty,
        { ...forty, concurrency: 32, verificationConcurrency: 8, fullAccessAllowed: false },
        older
      )
    ).toEqual([
      'Concurrency: 32 now, because its kitman, from 0.43.x or before, runs at most 32; update the Runner to apply this.'
    ])
    expect(
      runnerSettingsNotApplied(
        { ...settings, concurrency: 32, verificationConcurrency: 32 },
        { ...settings, concurrency: 32, verificationConcurrency: 8, fullAccessAllowed: false },
        older
      )
    ).toEqual([
      'Verification concurrency: 8 now, because its kitman, if 0.43.x, reads 32 as auto; update the Runner to apply this.'
    ])
    expect(
      runnerSettingsNotApplied(
        forty,
        { ...forty, concurrency: 3, verificationConcurrency: 1, fullAccessAllowed: false },
        personal
      )
    ).toEqual(['Concurrency: 3 now, because it applies this at its next heartbeat.'])
    expect(runnerSettingsSavedStatus(forty, false)).toBe(
      'The Runner takes verification concurrency, priority and check hosts at its next heartbeat, and the sandbox for its next Steps. Its kitman, from 0.43.x or before, never applies its concurrency: update the Runner to apply it.'
    )
    expect(runnerSettingsSavedStatus({ ...forty, verificationConcurrency: 32 }, false)).toBe(
      'The Runner takes verification concurrency, priority and check hosts at its next heartbeat, and the sandbox for its next Steps. Its kitman, from 0.43.x or before, never applies its concurrency: update the Runner to apply it. If its kitman is 0.43.x, it reads verification concurrency 32 as auto until the Runner is updated.'
    )
    expect(runnerSettingsSavedStatus({ ...forty, verificationConcurrency: 33 }, false)).toBe(
      'The Runner takes priority and check hosts at its next heartbeat, and the sandbox for its next Steps. Its kitman, from 0.43.x or before, never applies its concurrency and verification concurrency: update the Runner to apply them.'
    )
    expect(
      runnerSettingsNotApplied(
        { ...forty, verificationConcurrency: 33 },
        { ...forty, concurrency: 32, verificationConcurrency: 32, fullAccessAllowed: false },
        older
      )
    ).toContain(
      'Verification concurrency: 32 now, because its kitman, from 0.43.x or before, takes at most 32; update the Runner to apply this.'
    )
    expect(runnerSettingsSavedStatus(forty, true)).toBe(
      'The Runner takes concurrency, verification concurrency, priority and check hosts at its next heartbeat, and the sandbox for its next Steps.'
    )
  })

  test('says a lower concurrency, not the Runner version, keeps Verifications below the number set', () => {
    const older = { ...personal, readsAutoSettings: false }

    for (const verificationConcurrency of [32, 40])
      expect(
        runnerSettingsNotApplied(
          { ...settings, concurrency: 4, verificationConcurrency },
          { ...settings, concurrency: 4, verificationConcurrency: 4, fullAccessAllowed: false },
          older
        )
      ).toEqual([
        'Verification concurrency: 4 now, because it runs no more Verifications at once than its concurrency.'
      ])
  })

  test('shows auto as auto, with the number the Runner applies on its machine', () => {
    expect(shownVerificationConcurrency('auto', 8)).toBe('auto (8 on this machine)')
    expect(shownVerificationConcurrency('auto', undefined)).toBe('auto')
    expect(shownVerificationConcurrency(32, 32)).toBe('32')
    expect(shownVerificationConcurrency(3, 2)).toBe('3')
  })

  test('says nothing more of a Runner at auto, whose number shows beside it', () => {
    expect(
      runnerSettingsNotApplied(
        { ...settings, concurrency: 16, verificationConcurrency: 'auto' },
        { ...settings, concurrency: 16, verificationConcurrency: 8, fullAccessAllowed: false },
        personal
      )
    ).toEqual([])
  })

  test('tells auto in the history as auto', () => {
    expect(
      runnerSettingChangeSentence(
        {
          id: 'change-2',
          setting: 'verificationConcurrency',
          from: 'auto',
          to: 32,
          actorType: 'human',
          actorId: 'user-1',
          source: 'person',
          changedAt: '2026-11-15T10:00:00.000Z'
        },
        'user-1'
      )
    ).toBe('You set verification concurrency from auto to 32.')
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

    expect(runnerSettingsNotApplied(docker, inSrt, { ...personal, shared: true })).toEqual([
      'Sandbox: srt now, because a shared Runner runs its agents where its machine can, in docker or else srt.'
    ])
    expect(runnerSettingsNotApplied(docker, inSrt, { ...personal, problems: [{ code: 'sandbox_missing' }] })).toEqual([
      "Sandbox: srt now, because its machine cannot run docker; see the Runner's Problems."
    ])
    expect(runnerSettingsNotApplied(docker, inSrt, personal)).toEqual([
      'Sandbox: srt now, because it applies this at its next heartbeat.'
    ])
  })

  test('sets Priority to normal or background', () => {
    const form = runnerSettingsForm(settings)

    expect(form.priority).toBe('normal')
    expect(runnerSettingsUpdate(settings, { ...form, priority: 'background' })).toEqual({ priority: 'background' })
    expect(runnerSettingLabels.priority).toBe('Priority')
  })

  test('says the Priority a Runner could not apply, and why', () => {
    const background = { ...settings, priority: 'background' as const }
    const reason = 'its machine has no systemd user manager it can reach'

    expect(
      runnerSettingsNotApplied(
        background,
        { ...settings, priority: 'normal', priorityNotApplied: reason, fullAccessAllowed: false },
        personal
      )
    ).toEqual([`Priority: normal now, because ${reason}.`])
    expect(
      runnerSettingsNotApplied(background, { ...settings, priority: 'normal', fullAccessAllowed: false }, personal)
    ).toEqual(['Priority: normal now, because it applies this at its next heartbeat.'])
    expect(runnerSettingsNotApplied(background, { ...background, fullAccessAllowed: false }, personal)).toEqual([])

    const { priority: _, ...withoutPriority } = { ...settings, fullAccessAllowed: false }
    const failed = 'systemctl --user set-property on its slice failed: no bus'

    expect(runnerSettingsNotApplied(background, { ...withoutPriority, priorityNotApplied: failed }, personal)).toEqual([
      `Priority: not applied, because ${failed}.`
    ])
    // A failed reset leaves its slice on background, which it reports.
    expect(
      runnerSettingsNotApplied(
        settings,
        { ...background, priorityNotApplied: failed, fullAccessAllowed: false },
        personal
      )
    ).toEqual([`Priority: background now, because ${failed}.`])
    expect(
      runnerPriorityNotes(settings, { ...background, priorityNotApplied: failed, fullAccessAllowed: false })
    ).toEqual([])
  })

  test('says a kitman from before Priority never applies background', () => {
    const background = { ...settings, priority: 'background' as const }
    const { priority: _, ...fromBefore } = { ...settings, fullAccessAllowed: false }

    expect(runnerAppliesPriority(fromBefore)).toBe(false)
    expect(runnerAppliesPriority(undefined)).toBe(true)
    expect(runnerAppliesPriority({ ...settings, fullAccessAllowed: false })).toBe(true)
    expect(runnerSettingsNotApplied(background, fromBefore, personal)).toEqual([
      'Priority: not applied, because its kitman is from before Priority; update the Runner to apply it.'
    ])
    expect(runnerSettingsSavedStatus(background, true, false)).toBe(
      'The Runner takes concurrency, verification concurrency and check hosts at its next heartbeat, and the sandbox for its next Steps. Its kitman is from before Priority, so it never applies background: update the Runner to apply it.'
    )
    expect(runnerSettingsSavedStatus(settings, true, false)).toBe(
      'The Runner takes concurrency, verification concurrency and check hosts at its next heartbeat, and the sandbox for its next Steps.'
    )
  })

  test('notes where Priority does not reach: a machine it cannot apply on, and a Runner started outside its service', () => {
    const applied = { ...settings, fullAccessAllowed: false }
    const reason = 'Priority applies only on Linux with a systemd user manager, and this Runner runs on darwin'

    expect(runnerPriorityNotes(settings, undefined)).toEqual([])
    expect(runnerPriorityNotes(settings, applied)).toEqual([])
    expect(runnerPriorityNotes(settings, { ...applied, priorityNotApplied: reason })).toEqual([
      `Priority is not applied on its machine: ${reason}.`
    ])
    // Its notApplied line says it for background.
    expect(
      runnerPriorityNotes({ ...settings, priority: 'background' }, { ...applied, priorityNotApplied: reason })
    ).toEqual([])
    expect(runnerPriorityNotes(settings, { ...applied, outsideSlice: true })).toEqual([
      'It was started outside its service, as from a terminal, so its own process and the Verifications it runs on its host run outside its slice: Priority, and any limit set on the slice, do not reach those processes, though they reach its agent Steps and the Docker containers placed in its slice. Run it as its service, which `kitman pair` writes, to cover them too.'
    ])
  })

  test('says, for each replica, which Docker containers its slice does not limit, and why', () => {
    const applied = { ...settings, fullAccessAllowed: false }

    const containersOutsideSlice = [
      {
        replicaId: 'replica-1',
        replicaName: 'replica-desk',
        outside: [
          {
            containers: 'The Docker containers its Steps and checks start',
            reason: 'its Docker daemon runs as root, under system.slice/docker.service'
          }
        ]
      },
      {
        replicaId: 'replica-2',
        replicaName: 'replica-lab',
        outside: [
          {
            containers: "The builds `docker build` runs through Docker's built-in BuildKit",
            reason: 'BuildKit runs them inside the Docker daemon'
          }
        ]
      }
    ]

    expect(runnerPriorityNotes(settings, { ...applied, containersOutsideSlice })).toEqual([
      'On replica-desk: The Docker containers its Steps and checks start run outside its slice, because its Docker daemon runs as root, under system.slice/docker.service. Priority, and any limit set on the slice, do not reach them.',
      "On replica-lab: The builds `docker build` runs through Docker's built-in BuildKit run outside its slice, because BuildKit runs them inside the Docker daemon. Priority, and any limit set on the slice, do not reach them."
    ])

    const unanswered = {
      replicaId: 'replica-3',
      replicaName: 'replica-attic',
      outside: [
        {
          containers: 'The Docker containers its Steps and checks start while Docker does not answer it',
          reason: 'its Docker daemon did not answer',
          uncertain: true
        }
      ]
    }

    expect(runnerPriorityNotes(settings, { ...applied, containersOutsideSlice: [unanswered] })).toEqual([
      'On replica-attic: The Docker containers its Steps and checks start while Docker does not answer it may run outside its slice, which it cannot confirm, because its Docker daemon did not answer. If they do, Priority, and any limit set on the slice, do not reach them.'
    ])
  })

  test('tells a Priority change in the history', () => {
    expect(
      runnerSettingChangeSentence(
        {
          id: 'change-3',
          setting: 'priority',
          from: 'normal',
          to: 'background',
          actorType: 'human',
          actorId: 'user-1',
          source: 'person',
          changedAt: '2026-12-05T10:00:00.000Z'
        },
        'user-1'
      )
    ).toBe('You set priority from normal to background.')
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
