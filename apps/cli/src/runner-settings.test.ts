import { describe, expect, it } from 'vitest'
import { defaultRunnerSettings } from '@kitman/core'
import {
  appliedCheckSandbox,
  appliedSandbox,
  deprecationWarnings,
  environmentSettings,
  fullAccessAllowed,
  harnessVersionFromFlag,
  previousHarnessesAfter,
  joinedProblems,
  settingFromFlag,
  settingRows
} from './runner-settings'

const pinned = `agents@sha256:${'c'.repeat(64)}`

describe('environmentSettings', () => {
  it('reads each deprecated variable that is set, as the setting it gave, a low concurrency as 8 io slots', () => {
    expect(
      environmentSettings({
        KITMAN_RUNNER_CONCURRENCY: '4',
        KITMAN_RUNNER_SANDBOX: 'host',
        KITMAN_RUNNER_DOCKER_IMAGE: pinned,
        KITMAN_RUNNER_CHECK_HOSTS: 'registry.npmjs.org, github.com',
        KITMAN_RUNNER_CHECK_DOCKER_IMAGE: pinned,
        KITMAN_RUNNER_CHECK_REGISTRY_IMAGE: pinned
      })
    ).toEqual({
      settings: {
        ioConcurrency: 8,
        sandbox: 'host',
        dockerImage: pinned,
        checkHosts: ['registry.npmjs.org', 'github.com'],
        checkDockerImage: pinned,
        checkRegistryImage: pinned
      },
      variables: [
        'KITMAN_RUNNER_CONCURRENCY',
        'KITMAN_RUNNER_SANDBOX',
        'KITMAN_RUNNER_DOCKER_IMAGE',
        'KITMAN_RUNNER_CHECK_HOSTS',
        'KITMAN_RUNNER_CHECK_DOCKER_IMAGE',
        'KITMAN_RUNNER_CHECK_REGISTRY_IMAGE'
      ]
    })
  })

  it('reports nothing for an unset or empty variable', () => {
    expect(environmentSettings({ KITMAN_RUNNER_CONCURRENCY: ' ' })).toEqual({ settings: {}, variables: [] })
  })

  it('takes concurrency from 1 up and leaves out what Kitman would refuse', () => {
    expect(
      environmentSettings({
        KITMAN_RUNNER_CONCURRENCY: '99',
        KITMAN_RUNNER_SANDBOX: 'firecracker',
        KITMAN_RUNNER_DOCKER_IMAGE: 'agents:latest',
        KITMAN_RUNNER_CHECK_HOSTS: 'registry.npmjs.org,*'
      })
    ).toEqual({
      settings: { ioConcurrency: 99, checkHosts: ['registry.npmjs.org'] },
      variables: [
        'KITMAN_RUNNER_CONCURRENCY',
        'KITMAN_RUNNER_SANDBOX',
        'KITMAN_RUNNER_DOCKER_IMAGE',
        'KITMAN_RUNNER_CHECK_HOSTS'
      ]
    })
  })

  it('leaves out a concurrency past the largest whole number a setting holds, or no number at all', () => {
    for (const value of ['9007199254740992', '-Infinity', 'Infinity', 'NaN'])
      expect(environmentSettings({ KITMAN_RUNNER_CONCURRENCY: value })).toEqual({
        settings: {},
        variables: ['KITMAN_RUNNER_CONCURRENCY']
      })
  })
})

describe('fullAccessAllowed', () => {
  it('takes KITMAN_RUNNER_ALLOW_FULL_ACCESS=1, or the host sandbox this machine chose itself before', () => {
    expect(fullAccessAllowed({})).toBe(false)
    expect(fullAccessAllowed({ KITMAN_RUNNER_ALLOW_FULL_ACCESS: '1' })).toBe(true)
    expect(fullAccessAllowed({ KITMAN_RUNNER_ALLOW_FULL_ACCESS: 'yes' })).toBe(false)
    expect(fullAccessAllowed({ KITMAN_RUNNER_SANDBOX: 'host' })).toBe(true)
    expect(fullAccessAllowed({ KITMAN_RUNNER_FULL_ACCESS: '1' })).toBe(false)
  })
})

describe('appliedSandbox', () => {
  const host = { available: ['host', 'srt', 'docker'] as const, fullAccessAllowed: false }

  it('runs a personal Runner where its settings say', () => {
    expect(appliedSandbox({ ...host, wanted: 'docker', personal: true })).toEqual({ sandbox: 'docker' })
    expect(appliedSandbox({ ...host, wanted: 'srt', personal: true })).toEqual({ sandbox: 'srt' })
  })

  it('never runs agents on the host when its machine does not allow it, whatever Kitman says', () => {
    expect(appliedSandbox({ ...host, wanted: 'host', personal: true })).toEqual({
      sandbox: 'srt',
      problem: expect.objectContaining({
        code: 'full_access_refused',
        fix: expect.stringContaining('KITMAN_RUNNER_ALLOW_FULL_ACCESS=1')
      })
    })
    expect(appliedSandbox({ ...host, fullAccessAllowed: true, wanted: 'host', personal: true })).toEqual({
      sandbox: 'host'
    })
  })

  it('runs a shared Runner where its settings say, in docker where it can for host, and never on the host', () => {
    expect(appliedSandbox({ ...host, wanted: 'docker', personal: false })).toEqual({ sandbox: 'docker' })
    expect(appliedSandbox({ ...host, wanted: 'srt', personal: false })).toEqual({ sandbox: 'srt' })
    expect(appliedSandbox({ ...host, fullAccessAllowed: true, wanted: 'host', personal: false })).toEqual({
      sandbox: 'docker'
    })
  })

  it('runs another sandbox this machine has where the one its settings say is missing, and a personal Runner says why', () => {
    const unavailable = [{ backend: 'docker' as const, missing: ['no Docker image'] }]

    expect(
      appliedSandbox({ ...host, available: ['host', 'srt'], unavailable, wanted: 'docker', personal: true })
    ).toEqual({
      sandbox: 'srt',
      problem: expect.objectContaining({ code: 'sandbox_missing', message: expect.stringContaining('no Docker image') })
    })
    expect(appliedSandbox({ ...host, available: ['host', 'srt'], wanted: 'docker', personal: false })).toEqual({
      sandbox: 'srt'
    })
    expect(appliedSandbox({ ...host, available: ['host', 'docker'], wanted: 'srt', personal: false })).toEqual({
      sandbox: 'docker'
    })
  })

  it('keeps the sandbox it runs while the one its settings say is missing, but never falls back to the host', () => {
    const unavailable = [{ backend: 'docker' as const, missing: ['no Docker image'] }]

    expect(
      appliedSandbox({
        ...host,
        available: ['host', 'srt', 'docker'],
        unavailable,
        current: 'docker',
        wanted: 'srt',
        personal: true
      })
    ).toEqual({ sandbox: 'srt' })
    expect(
      appliedSandbox({
        ...host,
        available: ['host', 'docker'],
        current: 'docker',
        wanted: 'srt',
        personal: true
      })
    ).toEqual({ sandbox: 'docker', problem: expect.objectContaining({ code: 'sandbox_missing' }) })
    expect(
      appliedSandbox({
        ...host,
        available: ['host', 'srt'],
        unavailable,
        fullAccessAllowed: true,
        current: 'host',
        wanted: 'docker',
        personal: true
      })
    ).toEqual({
      sandbox: 'srt',
      problem: expect.objectContaining({ code: 'sandbox_missing', message: expect.stringContaining('no Docker image') })
    })
    expect(
      appliedSandbox({ ...host, available: ['host'], fullAccessAllowed: true, wanted: 'srt', personal: true })
    ).toEqual({
      sandbox: 'srt',
      problem: expect.objectContaining({ code: 'sandbox_missing' })
    })
  })
})

describe('appliedSandbox for vm', () => {
  const missing = ['KVM starts no VMs on this machine']

  const host = {
    available: ['host', 'srt', 'docker'] as const,
    unavailable: [{ backend: 'vm' as const, missing }],
    fullAccessAllowed: false
  }

  const kvmMissing = expect.objectContaining({ code: 'sandbox_missing', message: expect.stringContaining('KVM') })

  it('falls back where the machine cannot run it, and a shared Runner says why too', () => {
    expect(appliedSandbox({ ...host, wanted: 'vm', personal: true })).toEqual({ sandbox: 'srt', problem: kvmMissing })
    expect(appliedSandbox({ ...host, wanted: 'vm', personal: false })).toEqual({
      sandbox: 'docker',
      problem: kvmMissing
    })
  })

  it('runs in it where the machine can', () => {
    expect(appliedSandbox({ ...host, available: ['host', 'srt', 'vm'], wanted: 'vm', personal: true })).toEqual({
      sandbox: 'vm'
    })
  })
})

describe('appliedCheckSandbox', () => {
  const host = {
    personal: true,
    available: ['host', 'srt', 'docker'] as const,
    unavailable: [{ backend: 'vm' as const, missing: ['KVM starts no VMs on this machine'] }],
    fullAccessAllowed: false
  }

  const kvmMissing = expect.objectContaining({ code: 'sandbox_missing', message: expect.stringContaining('KVM') })

  it('follows the agents while nobody sets it, wherever they run', () => {
    for (const agents of ['srt', 'docker', 'host'] as const)
      expect(appliedCheckSandbox({ ...host, settings: { sandbox: agents, checkSandbox: null }, agents })).toEqual({
        sandbox: agents
      })

    // The agents fell back from docker, which their own Problem says.
    expect(
      appliedCheckSandbox({ ...host, settings: { sandbox: 'docker', checkSandbox: null }, agents: 'srt' })
    ).toEqual({ sandbox: 'srt' })
  })

  it('runs checks where checkSandbox says, apart from the agents', () => {
    expect(
      appliedCheckSandbox({ ...host, settings: { sandbox: 'srt', checkSandbox: 'docker' }, agents: 'srt' })
    ).toEqual({ sandbox: 'docker' })
  })

  it('keeps checks where the agents run while vm is missing, but not on the host where a sandbox is left', () => {
    for (const settings of [
      { sandbox: 'docker', checkSandbox: 'vm' },
      { sandbox: 'vm', checkSandbox: null }
    ] as const)
      expect(appliedCheckSandbox({ ...host, settings, agents: 'docker' })).toEqual({
        sandbox: 'docker',
        problem: kvmMissing
      })

    const onHost = { ...host, fullAccessAllowed: true, settings: { sandbox: 'host', checkSandbox: 'vm' } as const }

    expect(appliedCheckSandbox({ ...onHost, agents: 'host' })).toEqual({ sandbox: 'srt', problem: kvmMissing })
    expect(appliedCheckSandbox({ ...onHost, available: ['host'], agents: 'host' })).toEqual({
      sandbox: 'host',
      problem: kvmMissing
    })
  })

  it('runs them in vm once the machine can run checks there, though its agents cannot yet', () => {
    expect(
      appliedCheckSandbox({
        ...host,
        available: ['host', 'srt', 'vm'],
        settings: { sandbox: 'vm', checkSandbox: null },
        agents: 'srt'
      })
    ).toEqual({ sandbox: 'vm' })
  })

  it('never runs checks on the host without the consent of the machine', () => {
    expect(
      appliedCheckSandbox({ ...host, settings: { sandbox: 'docker', checkSandbox: 'host' }, agents: 'docker' })
    ).toEqual({
      sandbox: 'srt',
      problem: expect.objectContaining({
        code: 'full_access_refused',
        message: expect.stringContaining('run checks on the host')
      })
    })
  })
})

describe('joinedProblems', () => {
  const problem = (code: 'sandbox_missing' | 'full_access_refused', message: string) => ({
    code,
    message,
    fix: message
  })

  it('says once what is missing for both agents and checks', () => {
    expect(joinedProblems(undefined, undefined)).toEqual([])
    expect(joinedProblems(problem('sandbox_missing', 'vm.'), problem('sandbox_missing', 'vm.'))).toEqual([
      problem('sandbox_missing', 'vm.')
    ])
  })

  it('joins two Problems of one code, since Kitman keeps one of each', () => {
    expect(joinedProblems(problem('sandbox_missing', 'docker.'), problem('sandbox_missing', 'vm.'))).toEqual([
      problem('sandbox_missing', 'docker. vm.')
    ])
    expect(joinedProblems(problem('full_access_refused', 'host.'), problem('sandbox_missing', 'vm.'))).toHaveLength(2)
  })
})

describe('deprecationWarnings', () => {
  it('names each variable still set, the setting Kitman now keeps and how to change it', () => {
    const warnings = deprecationWarnings(['KITMAN_RUNNER_CONCURRENCY', 'KITMAN_RUNNER_SANDBOX'], {
      ...defaultRunnerSettings(true),
      ioConcurrency: 3
    })

    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('KITMAN_RUNNER_CONCURRENCY')
    expect(warnings[0]).toContain('3')
    expect(warnings[0]).toContain('kitman runner settings')
    expect(warnings[1]).toContain('KITMAN_RUNNER_ALLOW_FULL_ACCESS=1')
  })
})

describe('settingFromFlag', () => {
  it('turns each kitman runner settings flag into the setting it changes, none clearing it', () => {
    expect(settingFromFlag('--io-concurrency', '3')).toEqual({ ioConcurrency: 3 })
    expect(settingFromFlag('--io-concurrency', '40')).toEqual({ ioConcurrency: 40 })
    expect(settingFromFlag('--io-concurrency', 'auto')).toEqual({ ioConcurrency: 'auto' })
    expect(settingFromFlag('--compute-concurrency', '2')).toEqual({ computeConcurrency: 2 })
    expect(settingFromFlag('--compute-concurrency', '32')).toEqual({ computeConcurrency: 32 })
    expect(settingFromFlag('--compute-concurrency', 'auto')).toEqual({ computeConcurrency: 'auto' })
    expect(settingFromFlag('--priority', 'background')).toEqual({ priority: 'background' })
    expect(settingFromFlag('--priority', 'normal')).toEqual({ priority: 'normal' })
    expect(settingFromFlag('--sandbox', 'docker')).toEqual({ sandbox: 'docker' })
    expect(settingFromFlag('--docker-image', pinned)).toEqual({ dockerImage: pinned })
    expect(settingFromFlag('--docker-image', 'none')).toEqual({ dockerImage: null })
    expect(settingFromFlag('--check-hosts', 'registry.npmjs.org, *.example.com')).toEqual({
      checkHosts: ['registry.npmjs.org', '*.example.com']
    })
    expect(settingFromFlag('--check-hosts', 'none')).toEqual({ checkHosts: [] })
    expect(settingFromFlag('--failed-workspace-retention-hours', '24')).toEqual({ failedWorkspaceRetentionHours: 24 })
    expect(settingFromFlag('--failed-workspace-retention-hours', '0')).toEqual({ failedWorkspaceRetentionHours: 0 })
    expect(settingFromFlag('--failed-workspace-retention-hours', 'none')).toEqual({ failedWorkspaceRetentionHours: 0 })
  })

  it('sets the sandbox of agents and checks, or of checks alone, which none has follow it', () => {
    expect(settingFromFlag('--sandbox', 'vm')).toEqual({ sandbox: 'vm' })
    expect(settingFromFlag('--check-sandbox', 'vm')).toEqual({ checkSandbox: 'vm' })
    expect(settingFromFlag('--check-sandbox', 'none')).toEqual({ checkSandbox: null })
  })

  it('sets how much memory and processor the Runner may use, a fraction included', () => {
    expect(settingFromFlag('--memory', '24')).toEqual({ memoryGib: 24 })
    expect(settingFromFlag('--memory', '1.5')).toEqual({ memoryGib: 1.5 })
    expect(settingFromFlag('--memory', 'auto')).toEqual({ memoryGib: 'auto' })
    expect(settingFromFlag('--cpu', '6')).toEqual({ cpuCores: 6 })
    expect(settingFromFlag('--cpu', 'auto')).toEqual({ cpuCores: 'auto' })

    for (const value of ['0', '0.5', '-1', '1e1', '24GiB', 'none', '', '9'.repeat(400)]) {
      expect(() => settingFromFlag('--memory', value)).toThrow('--memory takes auto or a number of GiB from 1 up')
      expect(() => settingFromFlag('--cpu', value)).toThrow('--cpu takes auto or a number of cores from 1 up')
    }
  })

  it('sets the disk its Environments may take, from 20 GiB up', () => {
    expect(settingFromFlag('--environment-disk', '120')).toEqual({ environmentDiskGib: 120 })
    expect(settingFromFlag('--environment-disk', 'auto')).toEqual({ environmentDiskGib: 'auto' })

    for (const value of ['19', '0', '100GiB', 'none', ''])
      expect(() => settingFromFlag('--environment-disk', value)).toThrow(
        '--environment-disk takes auto or a number of GiB from 20 up'
      )
  })

  it('refuses a value Kitman would, saying what the flag takes', () => {
    for (const value of ['0', '-1', '1.5', '1.0000000000000001', '1e1', '0x10', 'many', '', '9007199254740992'])
      expect(() => settingFromFlag('--io-concurrency', value)).toThrow(
        '--io-concurrency takes auto or a whole number from 1 up'
      )

    for (const value of ['0', '2.5', '40.000000000000001', 'many', ''])
      expect(() => settingFromFlag('--compute-concurrency', value)).toThrow(
        '--compute-concurrency takes auto or a whole number from 1 up'
      )
    expect(() => settingFromFlag('--priority', 'idle')).toThrow('--priority takes normal or background')
    expect(() => settingFromFlag('--sandbox', 'firecracker')).toThrow('srt, docker, vm or host')
    expect(() => settingFromFlag('--sandbox', 'none')).toThrow('srt, docker, vm or host')
    expect(() => settingFromFlag('--check-sandbox', 'firecracker')).toThrow('srt, docker, vm, host, or none')
    expect(() => settingFromFlag('--check-docker-image', 'docker:28-dind-rootless')).toThrow('pinned by digest')

    for (const value of ['-1', '1.5', 'abc', ''])
      expect(() => settingFromFlag('--failed-workspace-retention-hours', value)).toThrow(
        '--failed-workspace-retention-hours takes a whole number of hours from 0 up'
      )
  })
})

describe('--harness-version', () => {
  it('puts a Harness back to its previous version, or on its current one, and leaves the others', () => {
    expect(harnessVersionFromFlag('codex=previous')).toEqual({ codex: 'previous' })
    expect(previousHarnessesAfter(['pi'], { codex: 'previous' })).toEqual(['codex', 'pi'])
    expect(previousHarnessesAfter(['codex', 'pi'], { codex: 'current' })).toEqual(['pi'])
    expect(previousHarnessesAfter(['pi'], { pi: 'previous' })).toEqual(['pi'])
  })

  it('refuses a Harness Kitman does not pin and a version it does not name, saying what it takes', () => {
    for (const value of ['cursor=previous', 'codex', 'codex=0.179.0', 'codex=previous=1', '', '=previous'])
      expect(() => harnessVersionFromFlag(value)).toThrow(
        '--harness-version takes <harness>=previous or <harness>=current, for claude, codex, pi, opencode, antigravity'
      )
  })
})

describe('settingRows', () => {
  it('shows each setting, and what the Runner applies where that differs', () => {
    const settings = { ...defaultRunnerSettings(true), ioConcurrency: 2, sandbox: 'host' as const }

    expect(
      settingRows(settings, {
        ...settings,
        ioConcurrency: 2,
        computeConcurrency: 1,
        memoryGib: 8,
        cpuCores: 4,
        environmentDiskGib: 300,
        sandbox: 'srt',
        fullAccessAllowed: false
      }).slice(0, 6)
    ).toEqual([
      { setting: 'ioConcurrency', value: '2' },
      { setting: 'computeConcurrency', value: 'auto', applied: '1' },
      { setting: 'priority', value: 'normal' },
      { setting: 'sandbox', value: 'host', applied: 'srt' },
      { setting: 'checkSandbox', value: 'none' },
      { setting: 'dockerImage', value: 'none' }
    ])
  })

  it('shows what a Runner may use now beside auto, and beside a number its machine does not have', () => {
    const settings = { ...defaultRunnerSettings(true), cpuCores: 32 }

    const rows = settingRows(settings, {
      ...settings,
      ioConcurrency: 12,
      computeConcurrency: 8,
      memoryGib: 47.6,
      cpuCores: 24,
      environmentDiskGib: 300,
      fullAccessAllowed: false
    })

    expect(rows).toContainEqual({ setting: 'memoryGib', value: 'auto', applied: '47.6' })
    expect(rows).toContainEqual({ setting: 'cpuCores', value: '32', applied: '24' })
    expect(rows).toContainEqual({ setting: 'environmentDiskGib', value: 'auto', applied: '300' })
  })

  it('shows the Priority a Runner could not apply, and why', () => {
    const settings = { ...defaultRunnerSettings(true), priority: 'background' as const }

    expect(
      settingRows(settings, {
        ...settings,
        ioConcurrency: 2,
        computeConcurrency: 1,
        memoryGib: 8,
        cpuCores: 4,
        environmentDiskGib: 300,
        priority: 'normal',
        priorityNotApplied: 'its machine has no systemd user manager',
        fullAccessAllowed: false
      })[2]
    ).toEqual({
      setting: 'priority',
      value: 'background',
      applied: 'normal',
      why: 'its machine has no systemd user manager'
    })
  })

  it('shows Priority as not applied where the Runner cannot tell which its slice carries', () => {
    const { priority: _, ...settings } = { ...defaultRunnerSettings(true), priority: 'background' as const }

    expect(
      settingRows(
        { ...settings, priority: 'background' },
        {
          ...settings,
          ioConcurrency: 2,
          computeConcurrency: 1,
          memoryGib: 8,
          cpuCores: 4,
          environmentDiskGib: 300,
          priorityNotApplied: 'set-property failed',
          fullAccessAllowed: false
        }
      )[2]
    ).toEqual({ setting: 'priority', value: 'background', applied: 'not applied', why: 'set-property failed' })
  })

  it('shows no applied compute concurrency for a Runner that reports none', () => {
    const settings = defaultRunnerSettings(true)

    const {
      ioConcurrency: _io,
      computeConcurrency: _compute,
      memoryGib: _memory,
      cpuCores: _cores,
      environmentDiskGib: _disk,
      ...applied
    } = settings

    expect(settingRows(settings, { ...applied, fullAccessAllowed: false })[1]).toEqual({
      setting: 'computeConcurrency',
      value: 'auto'
    })
    expect(settingRows({ ...settings, computeConcurrency: 32 }, { ...applied, fullAccessAllowed: false })[1]).toEqual({
      setting: 'computeConcurrency',
      value: '32'
    })
  })
})
