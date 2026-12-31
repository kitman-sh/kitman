import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { Question, ReviewQueueItem } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ReviewQueue from './ReviewQueue.vue'

mockNuxtImport('useKitmanLive', () => () => ({
  connect: async () => undefined,
  isTransportReady: ref(false),
  subscribe: async () => ({ close: async () => undefined })
}))

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

const question = (id: string, runId: string, fields: Partial<Question>) => ({
  id,
  workspaceId: 'ws-1',
  runId,
  stepKey: 'next:1',
  waitId: `wait-${id}`,
  prompt: `Prompt ${id}`,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: hoursAgo(3),
  updatedAt: hoursAgo(3),
  ...fields
})

const memory = {
  id: 'm-1',
  workspaceId: 'ws-1',
  scopeType: 'workspace',
  scopeId: 'ws-1',
  content: 'Name versions in full semver.',
  status: 'proposed',
  confidence: 'medium',
  createdByActorType: 'human',
  createdByActorId: 'bob',
  createdAt: hoursAgo(5),
  updatedAt: hoursAgo(5)
}

const items: readonly ReviewQueueItem[] = [
  {
    key: 'memory:m-1',
    kind: 'memory',
    title: memory.content,
    subject: {},
    askedBy: { kind: 'person', name: 'Bob Smith' },
    askedAt: memory.createdAt,
    // SAFETY: the fixture is a Memory as the API sends it.
    memory: memory as never
  },
  {
    key: 'question:q-plan',
    kind: 'plan',
    title: 'What next for the plan?',
    subject: { run: shownRunStatus('needs_you') },
    task: { id: 'task-1', key: 'ENG-1', title: 'Add the queue' },
    run: { id: 'plan-1', loopId: 'plan', loopTitle: 'Plan' },
    askedBy: { kind: 'run', name: 'Plan', onBehalfOf: 'Ada Lovelace' },
    askedAt: hoursAgo(3),
    // SAFETY: the fixture is a Question as the API sends it.
    question: question('q-plan', 'plan-1', {
      prompt: 'What next for the plan?',
      options: ['File as Tasks', 'Refine', 'Finish'],
      recommended: 'File as Tasks'
    }) as never
  },
  {
    key: 'question:q-build',
    kind: 'question',
    title: 'Which scope?',
    subject: { run: shownRunStatus('needs_you') },
    run: { id: 'build-1', loopId: 'build', loopTitle: 'Build' },
    askedBy: { kind: 'run', name: 'Build', onBehalfOf: 'Ada Lovelace' },
    askedAt: hoursAgo(1),
    // SAFETY: the fixture is a Question as the API sends it.
    question: question('q-build', 'build-1', { prompt: 'Which scope?', options: ['Narrow', 'Wide'] }) as never
  }
]

let mounted: { unmount: () => void } | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  vi.restoreAllMocks()
})

/** Mounts the queue, on a screen 1024px wide or not, on an API whose queue loses each item once it is acted on. */
const mountQueue = async (
  options: {
    readonly wide?: boolean
    readonly items?: readonly ReviewQueueItem[]
    /** A write to this path stays unanswered until `answerHeld` is called. */
    readonly held?: string
  } = {}
) => {
  const media = Object.assign(new EventTarget(), { matches: options.wide ?? true })

  // SAFETY: useWideLayout reads only `matches` and listens for `change`, which this stand-in has.
  vi.spyOn(window, 'matchMedia').mockReturnValue(media as never)

  const requests: string[] = []
  let queued = [...(options.items ?? items)]
  const waiting: (() => void)[] = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    const path = new URL(url).pathname

    requests.push(`${method} ${path}`)

    if (path === options.held) await new Promise<void>(resolve => waiting.push(resolve))

    if (path.endsWith('/review-queue')) return new Response(encodeJsonStringSync({ items: queued }))

    if (path === '/v1/runs/plan-1/answer') {
      queued = queued.filter(item => item.key !== 'question:q-plan')

      return new Response(encodeJsonStringSync(question('q-plan', 'plan-1', { status: 'answered' })))
    }

    if (path === '/v1/memories/m-1/approve' || path === '/v1/memories/m-1/reject') {
      queued = queued.filter(item => item.key !== 'memory:m-1')

      return new Response(encodeJsonStringSync({ memory: { ...memory, status: 'accepted' } }))
    }

    return new Response('{}', { status: 404 })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(ReviewQueue, {
    props: { workspaceId: 'ws-1', userId: 'user-1' },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  mounted = wrapper
  await flushPromises()

  const press = async (key: string) => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    await flushPromises()
    await flushPromises()
  }

  const rows = () => wrapper.findAll('[data-queue-row]').map(row => row.attributes('data-queue-row'))

  const shown = () => wrapper.find('[data-queue-row][aria-current="true"]').attributes('data-queue-row')

  const pane = () => wrapper.find('.kitman-inbox-pane')

  const listShown = () =>
    wrapper.find('.kitman-inbox-split-list').attributes('style')?.includes('display: none') !== true

  const answerHeld = () => waiting.splice(0).forEach(answer => answer())

  return { wrapper, requests, press, rows, shown, pane, listShown, answerHeld }
}

describe('Review queue', () => {
  test('lists what waits on the person oldest first, each with its Task, Run, age and who asked', async () => {
    const { wrapper, rows, shown } = await mountQueue()

    expect(rows()).toEqual(['memory:m-1', 'question:q-plan', 'question:q-build'])
    expect(shown()).toBe('memory:m-1')
    const plan = wrapper.findAll('.kitman-inbox-row')[1]?.text()

    for (const shown of [
      'What next for the plan?',
      'ENG-1 Add the queue',
      'Plan Run',
      'Plan for Ada Lovelace',
      '3h ago'
    ])
      expect(plan).toContain(shown)
    expect(wrapper.findAll('.kitman-inbox-row')[0]?.text()).toContain('Bob Smith')
  })

  test('J and K move between items, and S skips one to the end', async () => {
    const { press, rows, shown } = await mountQueue()

    await press('j')
    expect(shown()).toBe('question:q-plan')
    await press('j')
    await press('k')
    expect(shown()).toBe('question:q-plan')

    await press('s')
    expect(rows()).toEqual(['memory:m-1', 'question:q-build', 'question:q-plan'])
    expect(shown()).toBe('question:q-build')
  })

  test("A takes a plan's recommended answer, and the item leaves the queue for the next", async () => {
    const { press, requests, rows, shown } = await mountQueue()

    await press('j')
    await press('a')

    expect(requests).toContain('POST /v1/runs/plan-1/answer')
    expect(rows()).toEqual(['memory:m-1', 'question:q-build'])
    expect(shown()).toBe('question:q-build')
  })

  test('R rejects a proposed Memory, A accepts one', async () => {
    const rejecting = await mountQueue()

    await rejecting.press('r')
    expect(rejecting.requests).toContain('POST /v1/memories/m-1/reject')
    expect(rejecting.rows()).toEqual(['question:q-plan', 'question:q-build'])
    mounted?.unmount()

    const accepting = await mountQueue()

    await accepting.press('a')
    expect(accepting.requests).toContain('POST /v1/memories/m-1/approve')
  })

  test('while a Memory is rejected, Reject spins and Accept waits for it with a reason', async () => {
    const { wrapper, answerHeld } = await mountQueue({ held: '/v1/memories/m-1/reject' })

    const button = (label: string) => {
      const found = wrapper
        .find('.kitman-inbox-pane')
        .findAll('button')
        .find(candidate => candidate.text() === label)

      if (found === undefined) throw new Error(`No "${label}" button`)

      return found
    }

    expect(button('Accept').attributes('title')).toBeUndefined()
    expect(button('Reject').attributes('title')).toBeUndefined()

    await button('Reject').trigger('click')
    await flushPromises()

    expect(button('Reject').find('.animate-spin').exists()).toBe(true)
    expect(button('Accept').find('.animate-spin').exists()).toBe(false)
    expect(button('Accept').attributes('disabled')).toBeDefined()
    expect(button('Accept').attributes('title')).toBe('Wait for the rejection to be recorded')
    expect(button('Accept').classes()).toContain('disabled:bg-muted')

    answerHeld()
    await flushPromises()
  })

  test('while a Memory is accepted, Accept spins and Reject waits for it with a reason', async () => {
    const { wrapper, answerHeld } = await mountQueue({ held: '/v1/memories/m-1/approve' })

    const button = (label: string) => {
      const found = wrapper
        .find('.kitman-inbox-pane')
        .findAll('button')
        .find(candidate => candidate.text() === label)

      if (found === undefined) throw new Error(`No "${label}" button`)

      return found
    }

    await button('Accept').trigger('click')
    await flushPromises()

    expect(button('Accept').find('.animate-spin').exists()).toBe(true)
    expect(button('Accept').attributes('title')).toBeUndefined()
    expect(button('Reject').find('.animate-spin').exists()).toBe(false)
    expect(button('Reject').attributes('disabled')).toBeDefined()
    expect(button('Reject').attributes('title')).toBe('Wait for the acceptance to be recorded')
    expect(button('Reject').classes()).toContain('disabled:bg-muted')

    answerHeld()
    await flushPromises()
  })

  test('on a narrow screen an item opens in place of the queue, and Esc goes back to it', async () => {
    const { press, requests, pane, listShown, wrapper } = await mountQueue({ wide: false })

    expect(listShown()).toBe(true)
    expect(pane().exists()).toBe(false)

    await press('a')
    expect(requests).not.toContain('POST /v1/memories/m-1/approve')

    await press('j')
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    )
    await flushPromises()

    expect(listShown()).toBe(false)
    expect(pane().text()).toContain('What next for the plan?')
    expect(wrapper.find('.kitman-inbox-split').classes()).not.toContain('is-wide')

    await press('Escape')
    expect(listShown()).toBe(true)
    expect(pane().exists()).toBe(false)
  })

  test('on a narrow screen the queue comes back, empty, once its last item is resolved', async () => {
    const { press, pane, listShown, wrapper } = await mountQueue({ wide: false, items: items.slice(0, 1) })

    await wrapper.find('[data-queue-row="memory:m-1"]').trigger('click')
    await flushPromises()
    expect(listShown()).toBe(false)

    await press('a')

    expect(pane().exists()).toBe(false)
    expect(listShown()).toBe(true)
    expect(wrapper.text()).toContain('Nothing is waiting on you.')
  })
})
