import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { MarketplaceItem } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { NuxtPage } from '#components'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const research: MarketplaceItem = {
  id: 'research-kit',
  kind: 'kit',
  name: 'Research',
  publisher: 'Acme',
  description: 'Researches.',
  category: 'Engineering',
  source: 'npm @acme/research',
  reference: { type: 'npm', name: '@acme/research' },
  status: { state: 'add' }
}

const writing: MarketplaceItem = {
  ...research,
  id: 'writing-kit',
  name: 'Writing',
  source: 'git https://github.com/acme/writing',
  reference: { type: 'git' }
}

const researchPreview = {
  name: '@acme/research',
  version: '1.1.0',
  loops: [{ id: 'triage', title: 'Triage', when: [] }],
  agents: ['triager'].map(id => ({ id })),
  skills: [{ name: 'research' }],
  plugins: [],
  mcpServers: [],
  secrets: []
}

/** The API: reads answer the Marketplace and the Kit's preview, and every write is recorded and refused. */
const api = () => {
  const writes: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')

    if (method !== 'GET') {
      writes.push(`${method} ${url.pathname}`)

      return Promise.reject(new TypeError('Failed to fetch'))
    }

    const answer = url.pathname.endsWith('/marketplace')
      ? { items: [research, writing] }
      : url.pathname.endsWith('/kit-installs/preview')
        ? researchPreview
        : { items: [] }

    return Promise.resolve(
      new Response(encodeJsonStringSync(answer), { headers: { 'content-type': 'application/json' } })
    )
  }

  vi.stubGlobal('fetch', fetchFake)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { writes, provide: { [registryKey as symbol]: registry } }
}

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()
}

/** Whichever page the router shows, as the app does, starting at `route`, at 1024px and wider when `wide`. */
const mountApp = async (route: string, wide = false) => {
  const media = Object.assign(new EventTarget(), { matches: wide })

  // SAFETY: useWideLayout reads only `matches` and listens for `change`, which this stand-in has.
  vi.spyOn(window, 'matchMedia').mockReturnValue(media as never)

  const { writes, provide } = api()

  const wrapper = await mountSuspended(NuxtPage, { route, attachTo: document.body, global: { provide } })

  await settle()

  return { wrapper, writes }
}

const card = (wrapper: VueWrapper, name = 'Research') => {
  const tile = wrapper.findAll('ul[aria-label="Items"] > li').find(item => item.text().includes(name))

  if (tile === undefined) throw new Error(`The ${name} card is not shown`)

  return tile
}

const controls = (wrapper: VueWrapper, name = 'Research') => card(wrapper, name).findAll('button, a')

const openDetails = async (wrapper: VueWrapper) => {
  const details =
    controls(wrapper).find(control => control.text().trim() === 'Details') ??
    controls(wrapper).find(control => control.text().trim() === 'Research')

  if (details === undefined) throw new Error('The Research card has no way to open its details')

  await details.trigger('click')
  await settle()
}

/** Each heading that names the Kit's details. */
const detailHeadings = () =>
  [...document.body.querySelectorAll('h1, h2')].filter(heading => heading.textContent?.trim() === 'Research')

describe('a Marketplace card', () => {
  test('its button either adds the Kit or is labelled Details', async () => {
    const { wrapper, writes } = await mountApp('/marketplace')

    const add = controls(wrapper).filter(control => /^Add\b/.test(control.text().trim()))
    const details = controls(wrapper).filter(control => control.text().trim() === 'Details')

    expect(add.length + details.length).toBeGreaterThan(0)

    for (const button of add) {
      await button.trigger('click')
      await settle()

      expect(writes, `"${button.text().trim()}" on the card did not add the Kit`).toContain(
        'POST /v1/workspaces/ws-1/marketplace/add'
      )
    }
  })

  test('a git Kit is added from its card', async () => {
    const { wrapper, writes } = await mountApp('/marketplace')

    const add = controls(wrapper, 'Writing').find(control => /^Add\b/.test(control.text().trim()))

    if (add === undefined) throw new Error('The Writing card has no Add button')

    await add.trigger('click')
    await settle()

    expect(writes).toContain('POST /v1/workspaces/ws-1/marketplace/add')
  })

  test('opens the Kit details in a pane beside the list with a URL, not as a card in the grid', async () => {
    const { wrapper } = await mountApp('/marketplace', true)

    await openDetails(wrapper)

    expect(useRouter().currentRoute.value.fullPath).toContain('research-kit')

    const items = wrapper.find('ul[aria-label="Items"]')
    const heading = detailHeadings()[0]

    if (heading === undefined) throw new Error('The Research details are not shown')

    expect(items.isVisible(), 'the list is hidden beside the details').toBe(true)
    expect(items.element.contains(heading), 'the details are laid out in the card grid').toBe(false)
    expect(heading.closest('aside'), 'the details are not a pane').not.toBeNull()
    expect(document.activeElement).toBe(heading)
  })

  test('below 1024px the details replace the list, and closing them returns to the card', async () => {
    const { wrapper } = await mountApp('/marketplace')

    await openDetails(wrapper)

    expect(wrapper.find('ul[aria-label="Items"]').isVisible()).toBe(false)
    expect(document.activeElement).toBe(detailHeadings()[0])

    await wrapper.find('button[aria-label="Close Research"]').trigger('click')
    await settle()

    expect(useRouter().currentRoute.value.query.item).toBeUndefined()
    expect(wrapper.find('ul[aria-label="Items"]').isVisible()).toBe(true)
    expect(document.activeElement?.textContent?.trim()).toBe('Details')
  })

  test('labels in the Kit details share one style', async () => {
    const { wrapper } = await mountApp('/marketplace')

    await openDetails(wrapper)

    const heading = detailHeadings()[0]
    const panel = heading?.closest('aside')

    if (panel === null || panel === undefined) throw new Error('The Research details are not shown')

    const labels = [...panel.querySelectorAll('dt, h3, h4')].filter(label =>
      ['Source', 'Category', 'Add to', 'Loops', 'Agents', 'Skills'].includes(label.textContent?.trim() ?? '')
    )

    expect(labels.map(label => label.textContent?.trim())).toEqual(
      expect.arrayContaining(['Source', 'Loops', 'Skills'])
    )
    expect(new Set(labels.map(label => `${label.tagName} ${label.className}`)).size).toBe(1)
  })
})
