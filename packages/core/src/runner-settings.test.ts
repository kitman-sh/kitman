import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import { defaultRunnerSettings, RunnerSettingsUpdate, runnerSettingChanges, verificationCap } from './runner'

const digest = `sha256:${'a'.repeat(64)}`

describe('Runner settings', () => {
  it('default to one Work Unit at a time, srt for a personal Runner and docker for a shared one', () => {
    expect(defaultRunnerSettings(true)).toMatchObject({ concurrency: 1, sandbox: 'srt', checkHosts: [] })
    expect(defaultRunnerSettings(false).sandbox).toBe('docker')
  })

  it('cap Verifications only when the settings lower it, and never run more than the concurrency', () => {
    expect(verificationCap({ ...defaultRunnerSettings(true), concurrency: 16 })).toBe(16)
    expect(verificationCap({ concurrency: 8, verificationConcurrency: 2 })).toBe(2)
    expect(verificationCap({ concurrency: 1, verificationConcurrency: 2 })).toBe(1)
    expect(verificationCap({ ...defaultRunnerSettings(true), concurrency: 16 }, 24)).toBe(8)
    expect(verificationCap({ concurrency: 16, verificationConcurrency: 12 }, 24)).toBe(12)
  })

  it('name each setting that changed, with its old and new value', () => {
    const before = defaultRunnerSettings(true)

    expect(runnerSettingChanges(before, { ...before, concurrency: 3, checkHosts: ['registry.npmjs.org'] })).toEqual([
      { setting: 'concurrency', from: 1, to: 3 },
      { setting: 'checkHosts', from: [], to: ['registry.npmjs.org'] }
    ])
    expect(runnerSettingChanges(before, { ...before, checkHosts: [] })).toEqual([])
  })

  it('take only images pinned by digest and concurrency from 1 to 32', () => {
    const valid = Schema.is(RunnerSettingsUpdate)

    expect(valid({ dockerImage: `agents@${digest}` })).toBe(true)
    expect(valid({ dockerImage: 'agents:latest' })).toBe(false)
    expect(valid({ dockerImage: null })).toBe(true)
    expect(valid({ concurrency: 8 })).toBe(true)
    expect(valid({ concurrency: 33 })).toBe(false)
    expect(valid({ concurrency: 0 })).toBe(false)
    expect(valid({ verificationConcurrency: 1 })).toBe(true)
    expect(valid({ verificationConcurrency: 0 })).toBe(false)
    expect(valid({ verificationConcurrency: 33 })).toBe(false)
    expect(valid({ checkHosts: ['*'] })).toBe(false)
  })
})
