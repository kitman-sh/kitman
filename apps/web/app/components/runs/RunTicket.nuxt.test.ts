import type { RunGraph } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { expect, test } from 'vitest'
import RunGraphView from './RunGraph.vue'

const startedAt = '2026-11-24T12:00:00.000Z'

const graph: RunGraph = {
  columns: [
    [
      {
        id: 'ask/ticketBuilt[cli]/mergeTried/conflict',
        name: 'ticketBuilt[cli]/mergeTried/conflict',
        kind: 'question',
        status: 'needs_you',
        startedAt,
        attempts: []
      }
    ]
  ],
  needs: [],
  waves: [
    [
      {
        key: 'cli',
        title: 'Build cli',
        status: 'needs_you',
        startedAt,
        steps: ['ask/ticketBuilt[cli]/mergeTried/conflict']
      }
    ],
    [{ key: 'web', title: 'Build web', status: 'queued', steps: [] }]
  ]
}

test('a Plan Run shows each ticket once in its wave, and opens it to the Step that waits on a person', async () => {
  const wrapper = await mountSuspended(RunGraphView, {
    props: { runId: 'run-1', graph, now: new Date('2026-11-24T12:05:00.000Z') }
  })

  expect(wrapper.findAll('ol.kitman-run-column').map(column => column.attributes('aria-label'))).toEqual([
    'Column 1 of 2, wave 1 of 2',
    'Column 2 of 2, wave 2 of 2'
  ])

  const cli = wrapper.get('button[aria-label="cli Build cli, ticket, needs you"]')

  expect(cli.text()).toContain('Needs you · 5m')
  expect(wrapper.get('button[aria-label="web Build web, ticket, queued"]').attributes('disabled')).toBeDefined()
  expect(wrapper.findAll('[data-step-node]')).toHaveLength(0)

  await cli.trigger('click')
  await wrapper.get('[data-step-node="ask/ticketBuilt[cli]/mergeTried/conflict"]').trigger('click')

  expect(wrapper.emitted('select')?.[0]?.[0]).toMatchObject({ id: 'ask/ticketBuilt[cli]/mergeTried/conflict' })

  const delivery = {
    id: 'change_request/delivered/deliver:repo-a',
    name: 'delivered/deliver:repo-a',
    kind: 'activity',
    status: 'succeeded',
    startedAt: '2026-11-24T12:04:00.000Z',
    attempts: []
  } as const

  await wrapper.setProps({ graph: { ...graph, columns: [...graph.columns, [delivery]] } })

  expect(wrapper.findAll('ol.kitman-run-column')).toHaveLength(3)
  expect(wrapper.get('button[aria-label="cli Build cli, ticket, needs you"]').attributes('aria-expanded')).toBe('true')
})
