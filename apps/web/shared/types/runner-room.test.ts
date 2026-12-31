import type { Runner, RunnerSettings } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  formatRoomDelta,
  formatRoomMemory,
  formatRoomMemorySum,
  isShortRoomWindow,
  roomHeldSummary,
  roomHiddenLine,
  roomItemLabel,
  roomItemReasons,
  roomItemSubline,
  roomOtherBackendTitle,
  runsAutomaticWorkload
} from './runner-room'

const baseSettings: RunnerSettings = {
  ioConcurrency: 4,
  computeConcurrency: 2,
  priority: 'normal',
  sandbox: 'vm',
  checkSandbox: null,
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  failedWorkspaceRetentionHours: 0,
  memoryGib: 'auto',
  cpuCores: 'auto',
  previousHarnesses: [],
  environmentDiskGib: 'auto'
}

const makeRunner = (
  settings: RunnerSettings | undefined,
  appliedSettings?: Runner['appliedSettings']
): Pick<Runner, 'settings' | 'appliedSettings'> => ({
  ...(settings === undefined ? undefined : { settings }),
  ...(appliedSettings === undefined ? undefined : { appliedSettings })
})

describe('runsAutomaticWorkload', () => {
  test('is true only when both agents and checks run in vm', () => {
    expect(
      runsAutomaticWorkload(
        makeRunner(baseSettings, {
          ...baseSettings,
          ioConcurrency: 4,
          computeConcurrency: 2,
          memoryGib: 8,
          cpuCores: 4,
          environmentDiskGib: 100,
          fullAccessAllowed: false
        })
      )
    ).toBe(true)

    expect(
      runsAutomaticWorkload(
        makeRunner(
          { ...baseSettings, sandbox: 'vm', checkSandbox: 'docker' },
          {
            ...baseSettings,
            ioConcurrency: 4,
            computeConcurrency: 2,
            memoryGib: 8,
            cpuCores: 4,
            environmentDiskGib: 100,
            fullAccessAllowed: false,
            sandbox: 'vm',
            checkSandbox: 'docker'
          }
        )
      )
    ).toBe(false)

    expect(
      runsAutomaticWorkload(
        makeRunner(
          { ...baseSettings, sandbox: 'srt', checkSandbox: 'vm' },
          {
            ...baseSettings,
            ioConcurrency: 4,
            computeConcurrency: 2,
            memoryGib: 8,
            cpuCores: 4,
            environmentDiskGib: 100,
            fullAccessAllowed: false,
            sandbox: 'srt',
            checkSandbox: 'vm'
          }
        )
      )
    ).toBe(false)

    expect(
      runsAutomaticWorkload(
        makeRunner(
          { ...baseSettings, sandbox: 'docker', checkSandbox: null },
          {
            ...baseSettings,
            ioConcurrency: 4,
            computeConcurrency: 2,
            memoryGib: 8,
            cpuCores: 4,
            environmentDiskGib: 100,
            fullAccessAllowed: false,
            sandbox: 'docker',
            checkSandbox: 'docker'
          }
        )
      )
    ).toBe(false)

    // Without appliedSettings, environmentWorkOf treats agents as srt.
    expect(runsAutomaticWorkload(makeRunner(baseSettings, undefined))).toBe(false)
    expect(runsAutomaticWorkload(makeRunner(undefined, undefined))).toBe(false)
  })
})

describe('room formatting helpers', () => {
  test('formats deltas in seconds, minutes, and hours', () => {
    expect(formatRoomDelta(undefined)).toBe('No paired starts yet')
    expect(formatRoomDelta(0)).toBe('0 s')
    expect(formatRoomDelta(-45_000)).toBe('45 s earlier')
    expect(formatRoomDelta(150_000)).toBe('2.5 min later')
    expect(formatRoomDelta(-7_200_000)).toBe('2.0 h earlier')
  })

  test('formats memory sums beside what the Runner may use', () => {
    expect(formatRoomMemory(512)).toBe('512 MiB')
    expect(formatRoomMemory(4096)).toBe('4.0 GiB')
    expect(formatRoomMemorySum({ memoryMib: 6144, mayUseMemoryMib: 12_288 })).toBe('6.0 GiB of 12.0 GiB')
    expect(formatRoomMemorySum({ memoryMib: 768 })).toBe('768 MiB')
  })

  test('labels items, sublines, reasons, held breakdowns, and counts', () => {
    expect(roomItemLabel({ id: 'wu-1', kind: 'verification', step: 'unit-tests' })).toBe('Check · unit-tests')
    expect(roomItemLabel({ id: 'wu-2', kind: 'after_merge' })).toBe('After merge')
    expect(
      roomItemSubline({
        backend: 'vm',
        repository: { repoBindingId: 'rb-1', host: 'github.com', owner: 'kitman-sh', name: 'kitman' }
      })
    ).toBe('kitman-sh/kitman')
    expect(
      roomItemSubline({
        backend: 'docker',
        repository: { repoBindingId: 'rb-1', host: 'github.com', owner: 'kitman-sh', name: 'kitman' }
      })
    ).toBe('kitman-sh/kitman · docker')
    expect(roomItemSubline({ backend: 'vm' })).toBeUndefined()

    expect(roomItemReasons({ waitedFor: 'memory' })).toEqual(['Waited for memory'])
    expect(roomItemReasons({ waitedFor: 'processor', heldReason: 'processor' })).toEqual(['Held for processor'])
    expect(roomItemReasons({ waitedFor: 'memory', heldReason: 'model_usage' })).toEqual([
      'Waited for memory',
      'Held for model usage'
    ])

    expect(
      roomHeldSummary({
        heldCount: 3,
        items: [
          { id: '1', kind: 'agent', backend: 'vm', startedAt: '2026-12-31T10:00:00.000Z', heldReason: 'memory' },
          { id: '2', kind: 'verification', backend: 'vm', startedAt: '2026-12-31T10:01:00.000Z', heldReason: 'memory' }
        ]
      })
    ).toBe('2 for memory, 1 in work you may not see')

    expect(roomHeldSummary({ heldCount: 0, items: [] })).toBeUndefined()
    expect(roomHiddenLine(1)).toBe('1 Work Unit in work you may not see')
    expect(roomHiddenLine(4)).toBe('4 Work Units in work you may not see')
    expect(roomOtherBackendTitle(1)).toBe('1 Work Unit in another backend excluded')
    expect(roomOtherBackendTitle(2)).toBe('2 Work Units in another backend excluded')
  })

  test('detects a window shorter than a day', () => {
    const now = Date.parse('2026-12-31T14:00:00.000Z')

    expect(isShortRoomWindow({ since: '2026-12-31T08:00:00.000Z' }, now)).toBe(true)
    expect(isShortRoomWindow({ since: '2026-12-24T14:00:00.000Z' }, now)).toBe(false)
  })
})
