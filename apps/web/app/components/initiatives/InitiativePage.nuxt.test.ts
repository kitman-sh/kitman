import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { Initiative } from '@kitman-sh/sdk/effect'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import InitiativePage from './InitiativePage.vue'

const growth: Initiative = {
  id: 'growth',
  name: 'Growth',
  status: 'active',
  progress: { completed: 3, total: 4 },
  health: { off_track: 0, at_risk: 0, on_track: 1, no_update: 0 },
  projects: [
    { id: 'launch', name: 'Launch', status: 'active', progress: { completed: 3, total: 4 }, health: 'on_track' }
  ],
  visibility: 'workspace',
  memberIds: [],
  revision: 1
}

const projectOf = (id: string, name: string) => ({
  id,
  name,
  status: 'planned',
  milestones: [],
  progress: { completed: 0, total: 0 },
  teams: [],
  visibility: 'workspace',
  memberIds: [],
  revision: 1
})

type Sent = { method: string; path: string; body: unknown }

const sent = new Array<Sent>()

const mountInitiative = async (initiative: Initiative = growth) => {
  const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname

    if (request.method !== 'GET') {
      const text = await request.text()

      sent.push({ method: request.method, path, body: text === '' ? undefined : JSON.parse(text) })

      return Response.json(initiative)
    }

    if (path.endsWith(`/initiatives/${initiative.id}`)) return Response.json(initiative)

    if (path.endsWith('/projects'))
      return Response.json({ items: [projectOf('launch', 'Launch'), projectOf('docs', 'Docs')] })

    return Response.json({ items: [] })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(InitiativePage, {
    props: { workspaceId: 'ws-1', initiativeId: initiative.id },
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

describe('an Initiative page', () => {
  test('saves a new name, sending only the name', async () => {
    const wrapper = await mountInitiative()
    const name = wrapper.get('input#initiative-name')

    await name.setValue('Growth 2027')
    await flushPromises()

    expect(sent).toEqual([
      { method: 'PATCH', path: '/v1/workspaces/ws-1/initiatives/growth', body: { name: 'Growth 2027' } }
    ])
  })

  test('labels its status, owner and target date', async () => {
    const wrapper = await mountInitiative()
    const labels = wrapper.findAll('label').map(label => label.text())

    expect(labels).toEqual(expect.arrayContaining(['Status', 'Owner', 'Target date']))
  })

  test('says what its progress counts', async () => {
    const wrapper = await mountInitiative()

    expect(wrapper.text()).toContain('3 of 4 Tasks done')
  })

  test('links each of its Projects to the Project page, and takes one out', async () => {
    const wrapper = await mountInitiative()
    const launch = wrapper.get('ul[aria-label="Projects in Growth"] a')

    expect(launch.attributes('href')).toBe('/projects/launch')

    await wrapper.get('button[aria-label="Take Launch out of Growth"]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([
      { method: 'DELETE', path: '/v1/workspaces/ws-1/initiatives/growth/projects/launch', body: undefined }
    ])
  })

  test('offers only the Projects not in it to add', async () => {
    const wrapper = await mountInitiative()

    await wrapper.get('button[aria-label="Add a Project"]').trigger('click')
    await flushPromises()

    const options = [...document.querySelectorAll('[role="option"]')].map(option => option.textContent?.trim())

    expect(options).toEqual(['Docs'])

    document.querySelector<HTMLElement>('[role="option"]')?.click()
    await flushPromises()

    expect(sent).toEqual([
      { method: 'PUT', path: '/v1/workspaces/ws-1/initiatives/growth/projects/docs', body: undefined }
    ])
  })

  test('shows an empty state, not a 0% meter, when it has no Projects', async () => {
    const wrapper = await mountInitiative({ ...growth, projects: [], progress: { completed: 0, total: 0 } })

    expect(wrapper.text()).toContain('No Projects in this Initiative yet')
    expect(wrapper.text()).not.toContain('0%')
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false)
  })
})
