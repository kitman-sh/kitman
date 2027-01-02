import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { Memory } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { subjectMemoryAtom } from '~/utils/knowledge'
import SubjectMemory from './SubjectMemory.vue'

const memoryOf = (id: string, content: string, status: Memory['status']): Memory => ({
  id,
  workspaceId: 'ws-1',
  scopeType: 'vision',
  scopeId: 'growth',
  kind: 'rule',
  content,
  status,
  confidence: 'medium',
  createdByActorType: 'agent',
  createdByActorId: 'agent-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
})

type Sent = { method: string; path: string; body: unknown }

const sent = new Array<Sent>()

/** Whether an open proposal already says what is added. */
let alreadyProposed = false

/** The status the accepted list answers with; 200 lists it. */
let acceptedStatus = 200

const registryFor = (review: { reviewer: boolean; hasReviewer: boolean }) => {
  const accepted = [memoryOf('m-1', 'Grow through referrals.', 'accepted')]
  const proposed = [memoryOf('m-2', 'Paid ads waste money.', 'proposed')]

  const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)

    if (request.method !== 'GET') {
      const text = await request.text()
      sent.push({ method: request.method, path: url.pathname, body: text === '' ? undefined : JSON.parse(text) })

      if (url.pathname === '/v1/workspaces/ws-1/memories')
        return Response.json(alreadyProposed ? { status: 'already_proposed' } : memoryOf('m-3', 'New.', 'proposed'))

      return Response.json({ memory: proposed[0] })
    }

    if (url.pathname === '/v1/workspaces/ws-1/memories' && url.searchParams.get('visionId') === 'growth') {
      if (url.searchParams.get('status') === 'proposed')
        return review.reviewer ? Response.json({ items: proposed }) : Response.json({ message: 'no' }, { status: 403 })

      if (acceptedStatus !== 200) return Response.json({ message: 'Vision not found' }, { status: acceptedStatus })

      if (url.searchParams.get('cursor') === 'older')
        return Response.json({ items: [memoryOf('m-0', 'Our first note.', 'accepted')], review })

      return Response.json({ items: accepted, nextCursor: 'older', review })
    }

    return Response.json({ items: [] })
  }

  return AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })
}

let registry: AtomRegistry.AtomRegistry | undefined

const mountAs = async (review: { reviewer: boolean; hasReviewer: boolean }) => {
  registry = registryFor(review)

  const wrapper = await mountSuspended(SubjectMemory, {
    props: { workspaceId: 'ws-1', subject: 'vision', subjectId: 'growth' },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await vi.waitFor(() => expect(wrapper.find('form').exists(), 'the Memory is read').toBe(true))

  return wrapper
}

afterEach(() => {
  sent.length = 0
  acceptedStatus = 200
  alreadyProposed = false
  document.body.innerHTML = ''
})

enableAutoUnmount(afterEach)

describe('Memory about a Vision or Mission', () => {
  test('lists accepted Memory and, for a reviewer, proposals to accept, reject, edit and deprecate', async () => {
    const wrapper = await mountAs({ reviewer: true, hasReviewer: true })

    expect(wrapper.get('ul[aria-label="Memory"]').text()).toContain('Grow through referrals.')
    expect(wrapper.get('ul[aria-label="Proposed Memory"]').text()).toContain('Paid ads waste money.')

    await wrapper.get('button[aria-label="Accept Memory: Paid ads waste money."]').trigger('click')
    await vi.waitFor(() => expect(wrapper.get('p[role="status"]').text()).toBe('Memory accepted.'))
    await wrapper.get('button[aria-label="Deprecate Memory: Grow through referrals."]').trigger('click')
    await vi.waitFor(() => expect(wrapper.get('p[role="status"]').text()).toBe('Memory deprecated.'))

    expect(sent.map(request => [request.method, request.path])).toEqual([
      ['POST', '/v1/memories/m-2/approve'],
      ['POST', '/v1/memories/m-1/deprecate']
    ])
  })

  test('lets a reviewer edit accepted Memory', async () => {
    const wrapper = await mountAs({ reviewer: true, hasReviewer: true })

    await wrapper.get('button[aria-label="Edit Memory: Grow through referrals."]').trigger('click')
    await wrapper.get('textarea#memory-edit-m-1').setValue('Grow through referrals first.')
    wrapper.get('textarea#memory-edit-m-1').element.closest('form')?.requestSubmit()
    await vi.waitFor(() => expect(wrapper.get('p[role="status"]').text()).toBe('Memory saved.'))

    expect(sent).toEqual([
      { method: 'PATCH', path: '/v1/memories/m-1', body: { content: 'Grow through referrals first.' } }
    ])
  })

  test('adds Memory about the Vision', async () => {
    const wrapper = await mountAs({ reviewer: true, hasReviewer: true })

    await wrapper.get('textarea#vision-memory-new').setValue('Measure activation weekly.')
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(wrapper.get('p[role="status"]').text()).toBe('Memory added.'))

    expect(sent).toEqual([
      {
        method: 'POST',
        path: '/v1/workspaces/ws-1/memories',
        body: { visionId: 'growth', content: 'Measure activation weekly.' }
      }
    ])
  })

  test('says a proposal was already made when an open one says the same', async () => {
    alreadyProposed = true
    const wrapper = await mountAs({ reviewer: false, hasReviewer: true })

    await wrapper.get('textarea#vision-memory-new').setValue('Measure activation weekly.')
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() =>
      expect(wrapper.get('p[role="status"]').text()).toBe('Already proposed. A reviewer accepts or rejects it.')
    )
  })

  test('shows older Memory past the newest page on request', async () => {
    const wrapper = await mountAs({ reviewer: true, hasReviewer: true })

    expect(wrapper.text()).not.toContain('Our first note.')

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Show older Memory')
      ?.trigger('click')

    await vi.waitFor(() => expect(wrapper.get('ul[aria-label="Memory"]').text()).toContain('Our first note.'))
    expect(wrapper.text()).not.toContain('Show older Memory')
  })

  test('stops showing Memory once a fresh read is refused', async () => {
    const wrapper = await mountAs({ reviewer: true, hasReviewer: true })

    expect(wrapper.text()).toContain('Grow through referrals.')

    acceptedStatus = 404
    registry?.refresh(subjectMemoryAtom('ws-1')('vision:growth'))

    // The refused read settles over more turns than one flush waits for on a busy machine.
    await vi.waitFor(() => expect(wrapper.text()).toContain('Memory could not be read'))

    expect(wrapper.text()).not.toContain('Grow through referrals.')
    expect(wrapper.text()).not.toContain('Paid ads waste money.')
  })

  test('lets anyone else propose, shows no review actions, and says when nobody can review', async () => {
    const wrapper = await mountAs({ reviewer: false, hasReviewer: false })

    expect(wrapper.text()).toContain('No reviewer: set a lead')
    expect(wrapper.get('button[type="submit"]').text()).toBe('Propose Memory')
    expect(wrapper.find('ul[aria-label="Proposed Memory"]').exists()).toBe(false)
    expect(wrapper.find('button[aria-label^="Deprecate"]').exists()).toBe(false)
    expect(wrapper.find('button[aria-label^="Edit"]').exists()).toBe(false)
  })
})
