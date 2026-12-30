import { describe, expect, it } from '@effect/vitest'
import { CheckName } from '@kitman/core'
import * as Schema from 'effect/Schema'
import type { EnvironmentSize } from './environment-sizes'
import { reportedSize, setupCommandName } from './reported-size'

const size = (fields: Partial<EnvironmentSize> = {}): EnvironmentSize => ({
  id: 'size-1',
  environment: 'env-1',
  work: { kind: 'agent', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: 'binding-1' },
  startedAtMillis: 1000,
  peakMemoryMib: 900,
  cpuMillis: 2500,
  durationMillis: 5000,
  partial: false,
  endedAtMillis: 9000,
  ...fields
})

describe('reportedSize', () => {
  it('gives what the work of an Environment used, under its Work Unit and repository', () => {
    expect(reportedSize(size())).toEqual({
      id: 'size-1',
      environment: 'env-1',
      repoBindingId: 'binding-1',
      workUnitId: 'unit-1',
      work: { kind: 'agent' },
      peakMemoryMib: 900,
      cpuMillis: 2500,
      durationMillis: 5000,
      partial: false,
      endedAt: '1970-01-01T00:00:09.000Z'
    })
  })

  it('tells setup from the checks of one Environment', () => {
    const work = { kind: 'check', workUnitId: 'unit-1' } as const

    expect(reportedSize(size({ work, name: setupCommandName }))?.work).toEqual({ kind: 'setup' })
    expect(reportedSize(size({ work, name: 'lint' }))?.work).toEqual({ kind: 'check', check: 'lint' })
  })

  it('takes a check called setup for a check', () => {
    expect(reportedSize(size({ work: { kind: 'check' }, name: 'setup' }))?.work).toEqual({
      kind: 'check',
      check: 'setup'
    })
    expect(Schema.is(CheckName)(setupCommandName)).toBe(false)
  })

  it('says with how much memory the work ran out', () => {
    expect(reportedSize(size())).not.toHaveProperty('outOfMemoryMib')
    expect(reportedSize(size({ outOfMemoryMib: 4096 }))?.outOfMemoryMib).toBe(4096)
  })

  it('says when a size from an earlier version ended, by its start and duration', () => {
    const { endedAtMillis: _, ...earlier } = size()

    expect(reportedSize(earlier)?.endedAt).toBe('1970-01-01T00:00:06.000Z')
  })

  it('gives none for work that is not sized', () => {
    expect(reportedSize(size({ work: { kind: 'other' } }))).toBeUndefined()
  })
})
