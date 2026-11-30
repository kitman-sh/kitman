import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import type { RunListRow } from '~/utils/run-list'
import { runStatus } from '~/utils/run-status'
import RunTable from './RunTable.vue'

const row = (overrides: Partial<RunListRow>): RunListRow => ({
  id: 'run-1',
  to: '/runs/run-1',
  title: 'Build',
  loop: 'Build',
  loopId: 'build',
  status: runStatus('running', 'Run of Build'),
  retried: false,
  startedAt: '2026-11-14T10:00:00.000Z',
  duration: '50m 1s',
  miniGraph: ['succeeded', 'failed', 'queued'],
  steps: ['succeeded', 'succeeded', 'failed', 'failed', 'queued'],
  ...overrides
})

describe('RunTable', () => {
  test('counts every Step, side by side ones too, on one line, done out of all and what failed, named for a screen reader', async () => {
    const wrapper = await mountSuspended(RunTable, { props: { rows: [row({})], labelledby: 'runs', busy: false } })
    const steps = wrapper.get('.kitman-runs-steps')

    expect(steps.text()).toBe('2/5 · 2 failed')
    expect(steps.attributes('aria-label')).toBe('2 of 5 Steps done, 2 failed, 1 queued')
    expect(steps.attributes('role')).toBe('img')
    expect(steps.attributes('tabindex')).toBe('0')
  })

  test('labels a queued Run’s time as time in the queue, and a running one’s as it is', async () => {
    const wrapper = await mountSuspended(RunTable, {
      props: {
        rows: [
          row({ id: 'queued', timeNote: 'in queue', miniGraph: [], steps: [] }),
          row({ id: 'waiting', timeNote: 'since start, waiting for a Runner' }),
          row({ id: 'running' })
        ],
        labelledby: 'runs',
        busy: false
      }
    })

    const [queued, waiting, running] = wrapper.findAll('td.kitman-runs-duration').map(cell => cell.text())

    expect(queued).toBe('50m 1s in queue')
    expect(waiting).toBe('50m 1s since start, waiting for a Runner')
    expect(running).toBe('50m 1s')
    expect(wrapper.text()).toContain('No Steps yet')
  })
})
