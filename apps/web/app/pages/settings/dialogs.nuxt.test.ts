import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { DOMWrapper, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import SettingsPage from './[[section]].vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ actorType: 'human', userId: 'user-1', displayName: 'Ada', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

const unmounts: (() => void)[] = []

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount()
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()
}

const fetchFake = (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : input)
  const listBody = { items: [], files: [], devices: [] }
  const body = url.pathname.endsWith('/organization/list-members') ? { ...listBody, members: [], total: 0 } : listBody

  return Promise.resolve(
    new Response(encodeJsonStringSync(body), {
      headers: { 'content-type': 'application/json' }
    })
  )
}

/** Mounts the settings section and opens the dialog behind the button labelled `opener`. */
const openDialog = async (section: string, opener: string, fetch = fetchFake) => {
  vi.stubGlobal('fetch', fetch)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetch))]]
  })

  const wrapper = await mountSuspended(SettingsPage, {
    route: `/settings/${section}`,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  unmounts.push(() => wrapper.unmount())
  await settle()

  const button = wrapper.findAll('button').find(candidate => candidate.text() === opener)

  expect(button, `a "${opener}" button`).toBeDefined()
  await button?.trigger('click')
  await settle()

  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')

  if (dialog === null) throw new Error(`No "${opener}" dialog opened`)

  return new DOMWrapper(dialog)
}

const submitLabel = (dialog: DOMWrapper<HTMLElement>) => dialog.find('button[type="submit"]').text()

const closeButton = (dialog: DOMWrapper<HTMLElement>) => dialog.find('button[aria-label="Close"]')

describe('Settings › Invite member dialog', () => {
  test('submits with "Send invite"', async () => {
    const dialog = await openDialog('members', 'Invite member')

    expect(submitLabel(dialog)).toBe('Send invite')
  })

  test('does not reuse the generic "saved directly to the active workspace" copy', async () => {
    const dialog = await openDialog('members', 'Invite member')

    expect(dialog.text()).not.toContain('saved directly to the active workspace')
  })

  test('shows no unsaved-changes banner while the email is being typed', async () => {
    const dialog = await openDialog('members', 'Invite member')

    await dialog.get('input[type="email"]').setValue('grace@example.com')
    await settle()

    expect(dialog.text()).not.toContain('Unsaved changes')
  })

  test('shows the unsaved-changes banner on the first close with changes, and closes on the second', async () => {
    const dialog = await openDialog('members', 'Invite member')

    await dialog.get('input[type="email"]').setValue('grace@example.com')
    await closeButton(dialog).trigger('click')
    await settle()

    expect(dialog.text()).toContain('Unsaved changes')

    await closeButton(dialog).trigger('click')
    await settle()

    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  test('announces the blocked close to assistive technology', async () => {
    const dialog = await openDialog('members', 'Invite member')

    await dialog.get('input[type="email"]').setValue('grace@example.com')
    await closeButton(dialog).trigger('click')
    await settle()

    const alerts = dialog.findAll('[role="alert"]')
    expect(alerts.some(alert => alert.text().includes('close again to discard'))).toBe(true)
  })

  test('warns again before discarding edits made after reverting a warned close', async () => {
    const dialog = await openDialog('members', 'Invite member')
    const email = dialog.get('input[type="email"]')

    await email.setValue('grace@example.com')
    await closeButton(dialog).trigger('click')
    await email.setValue('')
    await email.setValue('ada@example.com')
    await settle()

    expect(dialog.text()).not.toContain('Unsaved changes')

    await closeButton(dialog).trigger('click')
    await settle()

    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    expect(dialog.text()).toContain('Unsaved changes')
  })

  test('has a close button', async () => {
    const dialog = await openDialog('members', 'Invite member')

    expect(closeButton(dialog).exists()).toBe(true)
  })
})

describe('Settings › Another forge dialog', () => {
  test('submits with "Connect" and has a close button', async () => {
    const dialog = await openDialog('forges', 'Connect')

    expect(submitLabel(dialog)).toBe('Connect')
    expect(closeButton(dialog).exists()).toBe(true)
  })
})
