import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import InboxMissionDraft from './InboxMissionDraft.vue'

mockNuxtImport('useWorkspacePeople', () => () => ref([{ id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' }]))

const draft = {
  id: 'draft-1',
  projectId: 'mission-1',
  addresseeId: 'ada',
  draftedBy: { kind: 'agent', agent: 'PM', runId: 'run-1' },
  draftKey: 'health-changed',
  health: 'off_track',
  note: 'Two Runs failed on the API.',
  writtenFrom: { runs: 6, taskChanges: 9 },
  draftedAt: '2026-12-01T10:00:00.000Z'
}

const sent = new Array<string>()

const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const path = new URL(request.url).pathname

  if (request.method !== 'GET') sent.push(`${request.method} ${path} ${await request.text()}`)

  if (request.method === 'POST' && path.endsWith('/drafts/draft-1/post'))
    return Response.json({
      ...draft,
      authorId: 'ada',
      approvedBy: 'ada',
      postedAt: '2026-12-01T11:00:00.000Z'
    })

  return Response.json({ items: request.method === 'GET' && sent.length === 0 ? [draft] : [] })
}

const mount = async () => {
  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(InboxMissionDraft, {
    props: { workspaceId: 'ws-1', projectId: 'mission-1', draftId: 'draft-1' },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

afterEach(() => {
  sent.length = 0
  document.body.innerHTML = ''
})

enableAutoUnmount(afterEach)

describe('an Inbox item for a drafted Mission Update', () => {
  test('shows the draft and its drafter with Approve, Edit and Discard', async () => {
    const wrapper = await mount()

    expect(wrapper.text()).toContain('Drafted by PM')
    expect(wrapper.find('[data-draft-note]').text()).toBe('Two Runs failed on the API.')
    expect(wrapper.text()).toContain('Off track')
    expect(wrapper.find('[data-approve]').text()).toBe('Approve')
    expect(wrapper.find('[data-edit]').text()).toBe('Edit')
    expect(wrapper.find('[data-discard]').text()).toBe('Discard')
  })

  test('Approve posts the draft as written', async () => {
    const wrapper = await mount()

    await wrapper.find('[data-approve]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([
      'POST /v1/workspaces/ws-1/missions/mission-1/drafts/draft-1/post {"health":"off_track","note":"Two Runs failed on the API."}'
    ])
  })

  test('Edit opens the draft to change its note and health before posting', async () => {
    const wrapper = await mount()

    await wrapper.find('[data-edit]').trigger('click')
    await flushPromises()

    const note = document.querySelector('textarea')

    expect(note?.value).toBe('Two Runs failed on the API.')
  })

  test('Discard discards it', async () => {
    const wrapper = await mount()

    await wrapper.find('[data-discard]').trigger('click')
    await flushPromises()

    expect(sent).toEqual(['DELETE /v1/workspaces/ws-1/missions/mission-1/drafts/draft-1 '])
  })
})
