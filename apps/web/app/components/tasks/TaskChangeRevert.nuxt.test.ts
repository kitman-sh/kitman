import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import type { ChangeDelivery } from '~/utils/task-delivery'
import TaskChangeRevert from './TaskChangeRevert.vue'

const change = (overrides: Partial<ChangeDelivery> = {}): ChangeDelivery => ({
  changeRequestId: 'cr-12',
  number: '12',
  title: 'Totals',
  url: 'https://gitlab.com/acme/platform/-/merge_requests/12',
  repoBindingId: 'repo-1',
  teamId: 'team-1',
  repository: 'acme/platform',
  branch: 'main',
  status: 'released',
  prereleases: [],
  deployTargets: [],
  ...overrides
})

// SAFETY: the button reads only the Task's Team.
const task = { team: { id: 'team-1', key: 'KIT', name: 'Kitman' } } as TeamTask

const loop = (id: string) => ({
  id,
  title: id,
  layer: 'workspace',
  digest: `digest-${id}`,
  offers: [],
  publishedAt: '2026-11-01T00:00:00.000Z',
  kit: '@kitman-sh/software-engineering'
})

let loops = ['build', 'revert']

const started: unknown[] = []

const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const path = new URL(request.url).pathname

  if (path.endsWith('/workspaces/ws-1/program-loops')) return Response.json({ items: loops.map(loop) })

  if (path.endsWith('/runs/start')) {
    started.push(await request.json())

    return Response.json({ error: 'not_now', message: 'Not in this test' }, { status: 409 })
  }

  return Response.json({}, { status: 404 })
}

const mount = async (shown: ChangeDelivery) => {
  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(TaskChangeRevert, {
    props: { workspaceId: 'ws-1', task, change: shown },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

afterEach(() => {
  loops = ['build', 'revert']
  started.length = 0
})

enableAutoUnmount(afterEach)

describe('Revert on a Task’s merged change', () => {
  test('starts Revert for the change with the reason, in the Task’s Team and the change’s repository', async () => {
    const wrapper = await mount(change())

    await vi.waitFor(() => expect(wrapper.find('[data-revert-change]').exists()).toBe(true))
    await wrapper.find('[data-revert-change]').trigger('click')
    expect(started).toHaveLength(0)

    await wrapper.find('[data-revert-form] input').setValue('It locks people out')
    await wrapper.find('[data-revert-form]').trigger('submit')
    await vi.waitFor(() => expect(started).toHaveLength(1))

    expect(started[0]).toEqual({
      workspaceId: 'ws-1',
      loop: 'revert',
      teamId: 'team-1',
      input: { changeRequestId: 'cr-12', reason: 'It locks people out' },
      context: { repoBindingId: 'repo-1' }
    })
  })

  test('is not offered for a change a revert took out, of another Team, or where the Team has no Revert', async () => {
    const reverted = await mount(change({ status: 'reverted' }))

    expect(reverted.find('[data-revert-change]').exists()).toBe(false)

    const ofAnotherTeam = await mount(change({ teamId: 'team-2' }))

    expect(ofAnotherTeam.find('[data-revert-change]').exists()).toBe(false)

    loops = ['build']

    const without = await mount(change())

    expect(without.find('[data-revert-change]').exists()).toBe(false)
  })
})
