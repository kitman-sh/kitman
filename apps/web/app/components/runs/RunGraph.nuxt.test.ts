import type { RunGraphNode } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import RunGraph from './RunGraph.vue'

const now = new Date(Date.UTC(2026, 10, 14, 15, 0))

const at = (minute: number) => new Date(Date.UTC(2026, 10, 14, 14, minute)).toISOString()

const steps = [
  ['agent_work/implement:1', 'implement'],
  ['verify:1', 'verify'],
  ['write_back/write-back:1', 'write_back/write-back:1'],
  ['sync/sync:1', 'sync/sync:1'],
  ['review/review:correctness', 'review:correctness'],
  ['ask/release-gate-failed:1', 'release-gate-failed'],
  ['ask/start-fix:1', 'start-fix'],
  ['verify:2', 'verify:2'],
  ['check/target-verify:3:0', 'target-verify:3:0'],
  ['check/target-verify:3:1', 'target-verify:3:1'],
  ['review/review:correctness:2', 'review:correctness:2'],
  ['deliver/push:1', 'push'],
  ['change_request/change-request:1', 'change_request/change-request:1']
] as const

const step = ([id, name]: (typeof steps)[number], index: number): RunGraphNode => ({
  id,
  name,
  kind: 'agent',
  status: 'succeeded',
  startedAt: at(index),
  endedAt: at(index + 1),
  attempts: []
})

describe('RunGraph of a Run with many Steps', () => {
  test('shows each Step under a human label, with its whole id as secondary text and in its accessible name', async () => {
    const wrapper = await mountSuspended(RunGraph, {
      props: { runId: 'run-1', graph: { columns: steps.map((entry, index) => [step(entry, index)]), needs: [] }, now }
    })

    const buttons = wrapper.findAll('button.kitman-run-node-button')

    expect(buttons).toHaveLength(steps.length)

    for (const [index, button] of buttons.entries()) {
      const [id, name] = steps[index] ?? ['', '']
      const label = button.get('.kitman-run-node-name').text()

      expect(label).not.toBe(name)
      expect(label).not.toMatch(/[_/:-]/)
      expect(button.get('.kitman-run-node-id').text()).toBe(id)
      expect(button.attributes('aria-label')).toContain(id)
    }

    const names = buttons.map(button => button.attributes('aria-label'))

    expect(new Set(names).size).toBe(steps.length)
  })
})
