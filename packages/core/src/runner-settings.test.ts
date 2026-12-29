import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  autoComputeConcurrency,
  defaultRunnerSettings,
  environmentWorkOf,
  poolConcurrency,
  RunnerSettings,
  RunnerSettingsUpdate,
  runnerSettingChanges,
  vmWorkOf
} from './runner'

const gib = 1024 ** 3

const digest = `sha256:${'a'.repeat(64)}`

describe('Runner settings', () => {
  it('default to auto for both pools, srt for a personal Runner and docker for a shared one', () => {
    expect(defaultRunnerSettings(true)).toMatchObject({
      ioConcurrency: 'auto',
      computeConcurrency: 'auto',
      sandbox: 'srt',
      checkHosts: []
    })
    expect(defaultRunnerSettings(false)).toMatchObject({
      ioConcurrency: 'auto',
      computeConcurrency: 'auto',
      sandbox: 'docker'
    })
  })

  it('default Priority to normal', () => {
    expect(defaultRunnerSettings(true).priority).toBe('normal')
    expect(defaultRunnerSettings(false).priority).toBe('normal')
  })

  it('run 12 io Work Units with auto on any machine, and as many compute ones as it has cores and RAM for a check each', () => {
    const auto = { ioConcurrency: 'auto', computeConcurrency: 'auto' } as const

    expect(poolConcurrency(auto, 24)).toEqual({ io: 12, compute: 6 })
    expect(poolConcurrency(auto, 4)).toEqual({ io: 12, compute: 1 })
    expect(poolConcurrency(auto, 1)).toEqual({ io: 12, compute: 1 })
    expect(autoComputeConcurrency(24, 64 * gib)).toBe(6)
    // Six side by side timed out on this machine (KIT-1445).
    expect(autoComputeConcurrency(24, 31 * gib)).toBe(4)
    expect(autoComputeConcurrency(8, 8 * gib)).toBe(1)
    expect(autoComputeConcurrency(16, 16 * gib)).toBe(2)
  })

  it('run exactly the numbers set, neither pool bounding the other', () => {
    expect(poolConcurrency({ ioConcurrency: 1, computeConcurrency: 32 }, 4, 8 * gib)).toEqual({ io: 1, compute: 32 })
    expect(poolConcurrency({ ioConcurrency: 40, computeConcurrency: 1 }, 24)).toEqual({ io: 40, compute: 1 })
  })

  it('name each setting that changed, with its old and new value', () => {
    const before = defaultRunnerSettings(true)

    expect(runnerSettingChanges(before, { ...before, ioConcurrency: 3, checkHosts: ['registry.npmjs.org'] })).toEqual([
      { setting: 'ioConcurrency', from: 'auto', to: 3 },
      { setting: 'checkHosts', from: [], to: ['registry.npmjs.org'] }
    ])
    expect(runnerSettingChanges(before, { ...before, checkHosts: [] })).toEqual([])
  })

  it('take only images pinned by digest, and either concurrency auto or from 1 up', () => {
    const valid = Schema.is(RunnerSettingsUpdate)

    expect(valid({ dockerImage: `agents@${digest}` })).toBe(true)
    expect(valid({ dockerImage: 'agents:latest' })).toBe(false)
    expect(valid({ dockerImage: null })).toBe(true)

    for (const setting of ['ioConcurrency', 'computeConcurrency']) {
      for (const taken of [1, 8, 33, 1000, 'auto']) expect(valid({ [setting]: taken })).toBe(true)

      for (const refused of [0, -1, 1.5, 'many']) expect(valid({ [setting]: refused })).toBe(false)
    }

    expect(valid({ checkHosts: ['*'] })).toBe(false)
  })

  it('take memory and processor on auto, their default, or a number from 1 up, whole or not', () => {
    const valid = Schema.is(RunnerSettingsUpdate)

    expect(defaultRunnerSettings(true)).toMatchObject({ memoryGib: 'auto', cpuCores: 'auto' })

    for (const setting of ['memoryGib', 'cpuCores']) {
      for (const taken of ['auto', 1, 2.5, 4096]) expect(valid({ [setting]: taken })).toBe(true)

      for (const refused of [0, 0.5, -1, Number.POSITIVE_INFINITY, 'many', null])
        expect(valid({ [setting]: refused })).toBe(false)
    }
  })

  it('read memory and processor as auto from a control plane that keeps neither', () => {
    const { memoryGib: _memory, cpuCores: _cores, ...before } = defaultRunnerSettings(true)

    expect(Schema.decodeSync(RunnerSettings)(before)).toEqual(defaultRunnerSettings(true))
  })

  it('take a disk budget for Environments of auto, its default, or a number from 20 GiB up', () => {
    const valid = Schema.is(RunnerSettingsUpdate)
    const { environmentDiskGib, ...before } = defaultRunnerSettings(true)

    expect(environmentDiskGib).toBe('auto')
    expect(Schema.decodeSync(RunnerSettings)(before)).toEqual(defaultRunnerSettings(true))

    for (const taken of ['auto', 20, 62.5, 4096]) expect(valid({ environmentDiskGib: taken })).toBe(true)

    for (const refused of [0, 19.9, -1, Number.POSITIVE_INFINITY, 'many', null])
      expect(valid({ environmentDiskGib: refused })).toBe(false)
  })

  it('keep every Harness at its current version by default, and take only Harnesses Kitman pins', () => {
    const valid = Schema.is(RunnerSettingsUpdate)
    const { previousHarnesses, ...before } = defaultRunnerSettings(true)

    expect(previousHarnesses).toEqual([])
    expect(Schema.decodeSync(RunnerSettings)(before)).toEqual(defaultRunnerSettings(true))
    expect(valid({ previousHarnesses: ['codex', 'opencode'] })).toBe(true)
    expect(valid({ previousHarnesses: [] })).toBe(true)
    expect(valid({ previousHarnesses: ['cursor'] })).toBe(false)
    expect(valid({ previousHarnesses: null })).toBe(false)
  })

  it('take Priority normal or background only', () => {
    const valid = Schema.is(RunnerSettingsUpdate)

    expect(valid({ priority: 'normal' })).toBe(true)
    expect(valid({ priority: 'background' })).toBe(true)
    expect(valid({ priority: 'idle' })).toBe(false)
    expect(valid({ priority: null })).toBe(false)
  })

  it('name a Priority change with its old and new value', () => {
    const before = defaultRunnerSettings(true)

    expect(runnerSettingChanges(before, { ...before, priority: 'background' })).toEqual([
      { setting: 'priority', from: 'normal', to: 'background' }
    ])
  })

  it('take a sandbox for checks alone, vm included, which follows the sandbox while nobody sets it', () => {
    const valid = Schema.is(RunnerSettingsUpdate)

    expect(defaultRunnerSettings(true).checkSandbox).toBeNull()
    expect(defaultRunnerSettings(false).checkSandbox).toBeNull()

    for (const checkSandbox of ['host', 'srt', 'docker', 'vm', null]) expect(valid({ checkSandbox })).toBe(true)

    expect(valid({ sandbox: 'vm' })).toBe(true)
    expect(valid({ sandbox: null })).toBe(false)
    expect(valid({ checkSandbox: 'firecracker' })).toBe(false)
  })

  it('read as following the sandbox for checks from a control plane that keeps no such setting', () => {
    const { checkSandbox: _, ...before } = defaultRunnerSettings(true)

    expect(Schema.decodeSync(RunnerSettings)(before)).toEqual(defaultRunnerSettings(true))
  })

  it('name the work they run in VMs: agents and checks with sandbox, checks alone with checkSandbox', () => {
    const settings = defaultRunnerSettings(true)

    expect(vmWorkOf(settings)).toEqual([])
    expect(vmWorkOf({ ...settings, checkSandbox: 'vm' })).toEqual(['checks'])
    expect(vmWorkOf({ ...settings, sandbox: 'vm' })).toEqual(['agents', 'checks'])
    expect(vmWorkOf({ ...settings, sandbox: 'vm', checkSandbox: 'srt' })).toEqual(['agents'])
  })

  it('name the work a Runner runs in Environments by what it applies, and its agents only once it says so', () => {
    const settings = { ...defaultRunnerSettings(true), sandbox: 'vm' as const }

    expect(environmentWorkOf({ settings })).toEqual(['checks'])
    expect(environmentWorkOf({ settings, appliedSettings: { sandbox: 'srt' } })).toEqual(['checks'])
    expect(environmentWorkOf({ settings, appliedSettings: { sandbox: 'vm' } })).toEqual(['agents', 'checks'])
    expect(environmentWorkOf({ settings, appliedSettings: { sandbox: 'srt', checkSandbox: 'srt' } })).toEqual([])
    expect(environmentWorkOf({ settings: defaultRunnerSettings(true) })).toEqual([])
    expect(environmentWorkOf({ settings, appliedSettings: { sandbox: 'srt', programsInVm: true } })).toEqual([
      'checks',
      'programs'
    ])
  })
})
