import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  autoRunnerConcurrency,
  autoVerificationConcurrency,
  defaultRunnerSettings,
  resolveRunnerSettings,
  RunnerSettingsUpdate,
  runnerSettingChanges,
  legacyRunnerSettings,
  verificationCap
} from './runner'

const digest = `sha256:${'a'.repeat(64)}`

describe('Runner settings', () => {
  it('default to one Work Unit at a time, srt for a personal Runner and docker for a shared one', () => {
    expect(defaultRunnerSettings(true)).toMatchObject({ concurrency: 1, sandbox: 'srt', checkHosts: [] })
    expect(defaultRunnerSettings(false).sandbox).toBe('docker')
  })

  it('default verification concurrency to auto', () => {
    expect(defaultRunnerSettings(true).verificationConcurrency).toBe('auto')
    expect(defaultRunnerSettings(false).verificationConcurrency).toBe('auto')
  })

  it('default Priority to normal', () => {
    expect(defaultRunnerSettings(true).priority).toBe('normal')
    expect(defaultRunnerSettings(false).priority).toBe('normal')
  })

  it('cap Verifications at one per 3 effective cores with auto, and never run more than the concurrency', () => {
    expect(verificationCap({ concurrency: 16, verificationConcurrency: 'auto' }, 24)).toBe(8)
    expect(verificationCap({ concurrency: 16, verificationConcurrency: 'auto' }, 4)).toBe(2)
    expect(verificationCap({ concurrency: 1, verificationConcurrency: 'auto' }, 4)).toBe(1)
    expect(verificationCap({ concurrency: 16, verificationConcurrency: 'auto' })).toBe(16)
    expect(verificationCap({ concurrency: 8, verificationConcurrency: 2 })).toBe(2)
    expect(verificationCap({ concurrency: 1, verificationConcurrency: 2 })).toBe(1)
    expect(verificationCap({ concurrency: 16, verificationConcurrency: 12 }, 24)).toBe(12)
  })

  it('read a stored verification concurrency of 32 as exactly 32', () => {
    expect(verificationCap({ concurrency: 40, verificationConcurrency: 32 }, 24)).toBe(32)
  })

  it('give a Runner that does not read auto 32 in place of auto, and concurrency no higher than 32', () => {
    const settings = { ...defaultRunnerSettings(true), concurrency: 40 }

    expect(legacyRunnerSettings(settings)).toMatchObject({ concurrency: 32, verificationConcurrency: 32 })
    expect(legacyRunnerSettings({ ...settings, verificationConcurrency: 3 })).toMatchObject({
      concurrency: 32,
      verificationConcurrency: 3
    })
    expect(legacyRunnerSettings({ ...settings, verificationConcurrency: 40 })).toMatchObject({
      verificationConcurrency: 32
    })
    expect(legacyRunnerSettings({ ...settings, concurrency: 4 })).toMatchObject({ concurrency: 4 })
  })

  it('name each setting that changed, with its old and new value', () => {
    const before = defaultRunnerSettings(true)

    expect(runnerSettingChanges(before, { ...before, concurrency: 3, checkHosts: ['registry.npmjs.org'] })).toEqual([
      { setting: 'concurrency', from: 1, to: 3 },
      { setting: 'checkHosts', from: [], to: ['registry.npmjs.org'] }
    ])
    expect(runnerSettingChanges(before, { ...before, checkHosts: [] })).toEqual([])
  })

  it('take only images pinned by digest, concurrency from 1 up, and verification concurrency auto or from 1 up', () => {
    const valid = Schema.is(RunnerSettingsUpdate)

    expect(valid({ dockerImage: `agents@${digest}` })).toBe(true)
    expect(valid({ dockerImage: 'agents:latest' })).toBe(false)
    expect(valid({ dockerImage: null })).toBe(true)
    expect(valid({ concurrency: 8 })).toBe(true)
    expect(valid({ concurrency: 33 })).toBe(true)
    expect(valid({ concurrency: 1000 })).toBe(true)
    expect(valid({ concurrency: 0 })).toBe(false)
    expect(valid({ concurrency: -1 })).toBe(false)
    expect(valid({ concurrency: 1.5 })).toBe(false)
    expect(valid({ concurrency: 'auto' })).toBe(false)
    expect(valid({ verificationConcurrency: 1 })).toBe(true)
    expect(valid({ verificationConcurrency: 0 })).toBe(false)
    expect(valid({ verificationConcurrency: 33 })).toBe(true)
    expect(valid({ verificationConcurrency: 'auto' })).toBe(true)
    expect(valid({ verificationConcurrency: 2.5 })).toBe(false)
    expect(valid({ verificationConcurrency: 'many' })).toBe(false)
    expect(valid({ checkHosts: ['*'] })).toBe(false)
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

  it('auto-sizes default concurrency and verificationConcurrency from host CPU cores and RAM', () => {
    const gib = 1024 ** 3

    expect(autoRunnerConcurrency(4, 8 * gib)).toBe(2)
    expect(autoRunnerConcurrency(8, 16 * gib)).toBe(4)
    expect(autoRunnerConcurrency(16, 32 * gib)).toBe(8)
    expect(autoRunnerConcurrency(24, 64 * gib)).toBe(12)
    expect(autoRunnerConcurrency(64, 128 * gib)).toBe(16)
    // Memory-constrained high-core host is bounded by RAM.
    expect(autoRunnerConcurrency(16, 8 * gib)).toBe(3)
    expect(autoRunnerConcurrency(2, 4 * gib)).toBe(1)

    expect(autoVerificationConcurrency(24, 64 * gib)).toBe(8)
    expect(autoVerificationConcurrency(8, 8 * gib)).toBe(1)
    expect(autoVerificationConcurrency(16, 16 * gib)).toBe(3)
    expect(verificationCap({ concurrency: 16, verificationConcurrency: 'auto' }, 16, 16 * gib)).toBe(3)
  })

  it('keeps explicit user concurrency overrides authoritative while auto-sizing unset defaults', () => {
    const gib = 1024 ** 3
    const host = { cores: 16, totalMemoryBytes: 32 * gib }

    // Unset concurrency (explicitSettings does not include 'concurrency') auto-sizes to 8.
    const autoSized = resolveRunnerSettings({
      personal: true,
      settings: defaultRunnerSettings(true),
      explicitSettings: [],
      host
    })

    expect(autoSized.concurrency).toBe(8)

    // Explicit user override (even overriding down to 1) stays authoritative.
    const explicitOne = resolveRunnerSettings({
      personal: true,
      settings: { ...defaultRunnerSettings(true), concurrency: 1 },
      explicitSettings: ['concurrency'],
      host
    })

    expect(explicitOne.concurrency).toBe(1)

    // Without explicitSettings list, any setting provided in `settings` is respected; omitted fields auto-size.
    expect(resolveRunnerSettings({ personal: true, settings: {}, host }).concurrency).toBe(8)
    expect(resolveRunnerSettings({ personal: true, settings: { concurrency: 3 }, host }).concurrency).toBe(3)
  })
})
