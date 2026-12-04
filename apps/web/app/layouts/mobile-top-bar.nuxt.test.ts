import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import DashboardLayout from '~/layouts/dashboard.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({
  data: ref([{ id: 'ws-1', name: 'Acme' }]),
  isPending: ref(false),
  isFetching: ref(false),
  error: ref(null),
  refetch: () => undefined
}))

const humanSession = {
  actorType: 'human',
  actorId: 'user-1',
  userId: 'user-1',
  displayName: 'Ada Lovelace',
  workspaceRole: 'admin'
}

// SAFETY: widens the empty slot so each test can store a session or clear it.
const authSession = vi.hoisted(() => ({ data: undefined as unknown }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref(authSession.data),
  error: ref(null),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useSignedInPersonId', () => () => ref('user-1'))

mockNuxtImport('useLiveInvalidation', () => () => undefined)

mockNuxtImport('useCharacterKeysPreference', () => () => undefined)

mockNuxtImport('useTeamContextSwitcher', () => () => ({
  switchWorkspace: async () => ({ kind: 'committed' }),
  clearScope: () => undefined
}))

mockNuxtImport('useRunnerOperationsQuery', () => () => ({ data: ref(undefined) }))

mockNuxtImport('useWorkspaceSetupQuery', () => () => ({ data: ref(undefined) }))

mockNuxtImport('useAuthBoundary', () => () => ({ clear: () => undefined }))

// The stylesheet decides which of these show at which width; main.test.ts checks it.
const RunsPage = defineComponent({
  setup() {
    useSeoMeta({ title: 'Runs' })

    return () => h('p', 'Runs page body')
  }
})

beforeEach(() => {
  authSession.data = humanSession
})

async function mountAtRuns() {
  const wrapper = await mountSuspended(DashboardLayout, {
    route: '/runs',
    slots: { default: () => h(RunsPage) },
    global: { stubs: { ShellDirectory: true, InboxRailCount: true, TriageCount: true } }
  })

  await flushPromises()

  const shell: Element = wrapper.element
  const topBar = shell.querySelector('#dashboard-main > header')

  if (topBar === null) throw new Error('The shell rendered no top bar.')

  return { shell, topBar }
}

describe('the phone top bar', () => {
  test('shows the page title', async () => {
    const { topBar } = await mountAtRuns()

    expect(topBar.querySelector('.kitman-top-bar-title')?.textContent?.trim()).toBe('Runs')
  })

  test('has a search button, and the shell has no other search control a phone shows', async () => {
    const { shell } = await mountAtRuns()

    const searchControls = [...shell.querySelectorAll('[id^="global-search-trigger"]')]

    expect(
      searchControls.map(control => control.closest('.kitman-top-bar-actions, .kitman-header-search')?.className)
    ).toEqual(['kitman-top-bar-actions', expect.stringContaining('kitman-header-search')])
    expect(searchControls[0]?.getAttribute('aria-label')).toBe('Search')
    expect(shell.querySelector('.kitman-mobile-bottom-nav')?.textContent).not.toMatch(/search/i)
  })

  test('opens a create dialog in one tap', async () => {
    const { topBar } = await mountAtRuns()
    const newWork = useNewWork()

    newWork.value = undefined

    const create = topBar.querySelector<HTMLElement>('.kitman-top-bar-actions [aria-label="New task"]')

    expect(create).not.toBeNull()

    create?.click()
    await flushPromises()

    expect(newWork.value).toEqual({ what: 'task' })
  })
})

describe('the shell before the session loads', () => {
  test('renders while the session is still pending', async () => {
    authSession.data = undefined

    const { topBar } = await mountAtRuns()

    expect(topBar.querySelector('.kitman-top-bar-title')?.textContent?.trim()).toBe('Runs')
  })
})
