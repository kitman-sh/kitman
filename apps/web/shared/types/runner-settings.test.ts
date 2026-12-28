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
  sameAsAgents,
  shownConcurrency
} from './runner-settings'

const settings = {
  ioConcurrency: 1,
  computeConcurrency: 2,
  priority: 'normal',
  sandbox: 'srt',
  checkSandbox: null,
  dockerImage: null,
  checkHosts: ['registry.npmjs.org'],
  checkDockerImage: null,
  checkRegistryImage: null,
  failedWorkspaceRetentionHours: 0,
  memoryGib: 8,
  cpuCores: 4,
  previousHarnesses: ['codex'],
  environmentDiskGib: 100
} satisfies RunnerSettings

const personal = { shared: false, problems: [] }

const pinned = `agents@sha256:${'d'.repeat(64)}`

describe('Runner settings form', () => {
  test('sends only what changed, an empty image clearing it', () => {
    const form = runnerSettingsForm({ ...settings, dockerImage: pinned })

    expect(runnerSettingsUpdate({ ...settings, dockerImage: pinned }, form)).toEqual({})
    expect(
      runnerSettingsUpdate(
        { ...settings, dockerImage: pinned },
        { ...form, ioConcurrency: '3', dockerImage: ' ', checkHosts: 'registry.npmjs.org, github.com' }
      )
    ).toEqual({ ioConcurrency: 3, dockerImage: null, checkHosts: ['registry.npmjs.org', 'github.com'] })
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

  test('sets either concurrency to auto or a whole number, neither bounding the other', () => {
    const form = runnerSettingsForm({ ...settings, computeConcurrency: 'auto' })

    expect(form.computeConcurrency).toBe('auto')
    expect(runnerSettingsUpdate({ ...settings, computeConcurrency: 'auto' }, form)).toEqual({})
    expect(runnerSettingsUpdate(settings, { ...runnerSettingsForm(settings), ioConcurrency: 'auto' })).toEqual({
      ioConcurrency: 'auto'
    })
    expect(
      runnerSettingsUpdate(settings, { ...runnerSettingsForm(settings), ioConcurrency: '40', computeConcurrency: '64' })
    ).toEqual({ ioConcurrency: 40, computeConcurrency: 64 })
  })

  test('refuses a number that is not a whole number from 1 up, rather than saving another', () => {
    const form = runnerSettingsForm({ ...settings, ioConcurrency: 3 })

    expect(runnerSettingsFormRefusals(form)).toEqual({})

    for (const typed of ['0', '1.5', '', ' ', '-1', '1e3', '9007199254740992']) {
      expect(runnerSettingsFormRefusals({ ...form, ioConcurrency: typed })).toEqual({
        ioConcurrency: 'Enter auto or a whole number from 1 up.'
      })
      expect(runnerSettingsUpdate({ ...settings, ioConcurrency: 3 }, { ...form, ioConcurrency: typed })).toEqual({})
    }

    for (const typed of ['0', '2.5', '', 'many'])
      expect(runnerSettingsFormRefusals({ ...form, computeConcurrency: typed })).toEqual({
        computeConcurrency: 'Enter auto or a whole number from 1 up.'
      })
  })

  test('shows auto as auto, with the number the Runner applies on its machine', () => {
    expect(shownConcurrency('auto', 8)).toBe('auto (8 on this machine)')
    expect(shownConcurrency('auto', undefined)).toBe('auto')
    expect(shownConcurrency(32, 32)).toBe('32')
    expect(shownConcurrency(3, 2)).toBe('3')
  })

  test('says nothing more of a Runner at auto, whose number shows beside it', () => {
    expect(
      runnerSettingsNotApplied(
        { ...settings, ioConcurrency: 16, computeConcurrency: 'auto' },
        { ...settings, ioConcurrency: 16, computeConcurrency: 8, fullAccessAllowed: false },
        personal
      )
    ).toEqual([])
  })

  test('tells auto in the history as auto', () => {
    expect(
      runnerSettingChangeSentence(
        {
          id: 'change-2',
          setting: 'computeConcurrency',
          from: 'auto',
          to: 32,
          actorType: 'human',
          actorId: 'user-1',
          source: 'person',
          changedAt: '2026-11-15T10:00:00.000Z'
        },
        'user-1'
      )
    ).toBe('You set compute concurrency from auto to 32.')
  })

  test('says a number the Runner has not taken yet, and nothing of one it does not report', () => {
    const { computeConcurrency: _, ...applied } = settings

    expect(runnerSettingsNotApplied(settings, { ...applied, fullAccessAllowed: false }, personal)).toEqual([])
    expect(
      runnerSettingsNotApplied(settings, { ...settings, ioConcurrency: 9, fullAccessAllowed: false }, personal)
    ).toEqual(['IO concurrency: 9 now, because it applies this at its next heartbeat.'])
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

  test('says what runs the checks while the vm their setting gives is missing', () => {
    const inVm = { ...settings, checkSandbox: 'vm' as const }
    const inSrt = { ...settings, checkSandbox: 'srt' as const, fullAccessAllowed: false }

    for (const shared of [false, true])
      expect(runnerSettingsNotApplied(inVm, inSrt, { shared, problems: [{ code: 'sandbox_missing' }] })).toEqual([
        "Checks run in: srt now, because its machine cannot run vm; see the Runner's Problems."
      ])
  })

  test("says a Runner without vm's Problem is yet to apply it, or needs an update to", () => {
    expect(
      runnerSettingsNotApplied({ ...settings, sandbox: 'vm' }, { ...settings, fullAccessAllowed: false }, personal)
    ).toEqual([
      'Sandbox: srt now, because it applies this at its next heartbeat, once its kitman is new enough to know vm.'
    ])
  })

  test('says where checks run until the Runner reports a choice for them, and nothing where that is the choice', () => {
    const { checkSandbox: _, ...unreported } = { ...settings, fullAccessAllowed: false }

    expect(runnerSettingsNotApplied({ ...settings, checkSandbox: 'docker' }, unreported, personal)).toEqual([
      'Checks run in: srt now, because it applies this at its next heartbeat, once its kitman is new enough to know it.'
    ])
    expect(runnerSettingsNotApplied({ ...settings, checkSandbox: 'srt' }, unreported, personal)).toEqual([])
    expect(runnerSettingsNotApplied(settings, unreported, personal)).toEqual([])
  })

  test('says checks are yet to follow the agents again, whatever Problem their last sandbox left', () => {
    expect(
      runnerSettingsNotApplied(
        settings,
        { ...settings, checkSandbox: 'docker', fullAccessAllowed: false },
        { shared: false, problems: [{ code: 'sandbox_missing' }] }
      )
    ).toEqual(['Checks run in: Docker now, because it applies this at its next heartbeat.'])
  })

  test('sends null for checks that go back to the same sandbox as agents', () => {
    const inVm = { ...settings, checkSandbox: 'vm' as const }

    expect(runnerSettingsUpdate(inVm, { ...runnerSettingsForm(inVm), checkSandbox: sameAsAgents })).toEqual({
      checkSandbox: null
    })
  })

  test('tells a change of where checks run in the history by the names of its choices', () => {
    expect(
      runnerSettingChangeSentence(
        {
          id: 'change-4',
          setting: 'checkSandbox',
          from: null,
          to: 'vm',
          actorType: 'human',
          actorId: 'user-1',
          source: 'person',
          changedAt: '2026-12-25T10:00:00.000Z'
        },
        'user-1'
      )
    ).toBe('You set where checks run from same as agents to Virtual machine.')
  })

  test('keeps a sandbox for checks alone while another setting changes', () => {
    const inVm = { ...settings, sandbox: 'vm' as const, checkSandbox: 'vm' as const }

    expect(runnerSettingsUpdate(inVm, { ...runnerSettingsForm(inVm), ioConcurrency: '3' })).toEqual({
      ioConcurrency: 3
    })
  })

  test('keeps the memory and processor it does not show, and says nothing of what the Runner may use now', () => {
    const auto = { ...settings, memoryGib: 'auto' as const, cpuCores: 'auto' as const }

    expect(runnerSettingsUpdate(auto, { ...runnerSettingsForm(auto), ioConcurrency: '3' })).toEqual({
      ioConcurrency: 3
    })
    expect(
      runnerSettingsNotApplied(auto, { ...settings, memoryGib: 17.5, cpuCores: 6, fullAccessAllowed: false }, personal)
    ).toEqual([])
  })

  test('tells a change of memory in the history', () => {
    expect(
      runnerSettingChangeSentence(
        {
          id: 'change-4',
          setting: 'memoryGib',
          from: 'auto',
          to: 24,
          actorType: 'human',
          actorId: 'user-1',
          source: 'person',
          changedAt: '2026-12-25T10:00:00.000Z'
        },
        'user-1'
      )
    ).toBe('You set memory in GiB from auto to 24.')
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
    expect(runnerSettingsSavedStatus(background, false)).toBe(
      'The Runner takes IO concurrency, compute concurrency and check hosts at its next heartbeat, and the sandbox for its next Steps. Its kitman is from before Priority, so it never applies background: update the Runner to apply it.'
    )
    expect(runnerSettingsSavedStatus(settings, false)).toBe(
      'The Runner takes IO concurrency, compute concurrency and check hosts at its next heartbeat, and the sandbox for its next Steps.'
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
      setting: 'ioConcurrency',
      from: 1,
      to: 3,
      actorType: 'human',
      actorId: 'user-1',
      source: 'person',
      changedAt: '2026-11-15T10:00:00.000Z'
    } as const

    expect(runnerSettingChangeSentence(change, 'user-1')).toBe('You set IO concurrency from 1 to 3.')
    expect(runnerSettingChangeSentence({ ...change, actorType: 'agent', source: 'environment' }, 'user-1')).toBe(
      "The Runner's environment variables set IO concurrency from 1 to 3."
    )
    expect(runnerSettingChangeSentence(change, 'user-2')).toBe(
      'Workspace member user-1 set IO concurrency from 1 to 3.'
    )
    expect(runnerSettingChangeSentence({ ...change, actorType: 'delegated_agent' }, 'user-2')).toBe(
      'Agent user-1 set IO concurrency from 1 to 3.'
    )
  })
})
