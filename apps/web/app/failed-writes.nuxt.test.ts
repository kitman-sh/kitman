import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import type * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import type { MarketplaceItem, SimilarResult } from '@kitman/core'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ProgramRunView from '~/components/runs/ProgramRunView.vue'
import TaskPage from '~/components/tasks/TaskPage.vue'
import MarketplacePage from '~/pages/marketplace/index.vue'
import SettingsPage from '~/pages/settings/[[section]].vue'

const { toasts } = vi.hoisted(() => ({
  toasts: new Array<{ readonly title?: string; readonly description?: string }>()
}))

mockNuxtImport('useToast', () => () => ({ add: (toast: (typeof toasts)[number]) => void toasts.push(toast) }))

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ id: 'user-1', name: 'Ada', email: 'ada@example.test', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

afterEach(() => {
  toasts.length = 0
  vi.unstubAllGlobals()
})

/** The API: reads (including `POST .../similar`) answer with `read`, and every write fails as a request the browser blocked does. */
const blockedWrites = (read: (path: string) => RuntimeType.JsonObject | Promise<Response> | undefined) => {
  const writes: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    const isSimilarRead = method === 'POST' && url.pathname.endsWith('/similar')

    if (method !== 'GET' && !isSimilarRead) {
      writes.push(`${method} ${url.pathname}`)

      return Promise.reject(new TypeError('Failed to fetch'))
    }

    const answer = read(url.pathname)

    if (answer instanceof Promise) return answer

    const fallback: RuntimeType.JsonObject = isSimilarRead
      ? ({ items: [], mode: 'hybrid', pageInfo: { limit: 24, hasNextPage: false } } satisfies SimilarResult)
      : { items: [], files: [] }

    return Promise.resolve(
      new Response(encodeJsonStringSync(answer ?? fallback), {
        headers: { 'content-type': 'application/json' }
      })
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

const unreachable = 'Couldn’t reach Kitman'

const toastText = () => toasts.map(toast => `${toast.title ?? ''} ${toast.description ?? ''}`).join('\n')

/** The failure is shown inside `near`, beside the control, or as a toast. */
const shownNear = (near: { text: () => string }) =>
  near.text().includes(unreachable) || toastText().includes(unreachable)

const marketplaceKit = (
  status: MarketplaceItem['status'],
  reference: NonNullable<MarketplaceItem['reference']>
): MarketplaceItem => ({
  id: 'research-kit',
  kind: 'kit',
  name: 'Research',
  publisher: 'Acme',
  description: 'Researches.',
  category: 'Engineering',
  source: 'npm @acme/research',
  reference,
  status
})

const researchPreview = {
  name: '@acme/research',
  version: '1.1.0',
  loops: [{ id: 'triage', title: 'Triage', when: 'tracker.issue.labelled' }],
  agents: [],
  skills: [],
  plugins: [],
  mcpServers: [],
  secrets: []
}

const mountMarketplace = async (
  kit: MarketplaceItem,
  preview: () => RuntimeType.JsonObject | Promise<Response> = () => researchPreview
) => {
  const api = blockedWrites(path =>
    path.endsWith('/marketplace') ? { items: [kit] } : path.endsWith('/kit-installs/preview') ? preview() : undefined
  )

  const wrapper = await mountSuspended(MarketplacePage, {
    route: '/marketplace?item=research-kit',
    global: { provide: api.provide }
  })

  await settle()

  return { wrapper, writes: api.writes }
}

const at = (minute: number) => new Date(Date.UTC(2026, 10, 14, 14, minute)).toISOString()

const failedRun = {
  run: {
    id: 'run-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'failed',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at(2), metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    startedAt: at(2),
    createdAt: at(2),
    updatedAt: at(9)
  },
  header: { loopTitle: 'Build', startedBy: { kind: 'person', name: 'Ada' } },
  display: { state: 'failed', retried: false },
  graph: {
    columns: [
      [
        {
          id: 'agent_work/fix',
          name: 'fix',
          kind: 'agent',
          status: 'failed',
          startedAt: at(2),
          endedAt: at(9),
          attempts: []
        }
      ]
    ],
    needs: []
  },
  steps: [],
  questions: [],
  children: [],
  activities: [],
  artifacts: [],
  findings: [],
  events: [],
  evidence: [],
  steers: [],
  waiting: [],
  closures: []
}

const forgeConnection = {
  id: 'fc-1',
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  authKind: 'access_token',
  status: 'connected',
  credentialConfigured: true,
  capabilities: ['repository_read'],
  tls: {},
  supportEvidence: [],
  webhookActive: true,
  eventIngress: 'webhooks',
  createdAt: at(0),
  updatedAt: at(0)
}

const taskWithCriteria = {
  id: 'task-1',
  key: 'PLA-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: 'Ship it',
  description: 'All of it',
  acceptanceCriteria: ['First', 'Second'],
  state: { id: 's2', name: 'Backlog', category: 'backlog', position: 1, color: '#94a3b8', agentPickup: false },
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: at(0),
  updatedAt: at(0),
  revision: 4
}

describe('Add on a Marketplace Kit says why it waits', () => {
  const addKit = marketplaceKit({ state: 'add' }, { type: 'npm', name: '@acme/research' })

  const reason = (wrapper: Awaited<ReturnType<typeof mountMarketplace>>['wrapper']) => {
    const add = wrapper.get('aside[aria-label="Research"] [aria-label="Add Research to Acme"]')

    return add.attributes('disabled') === undefined ? undefined : add.attributes('title')
  }

  test('while what it brings is read, it waits for that', async () => {
    const { wrapper } = await mountMarketplace(addKit, () => new Promise<Response>(() => undefined))

    expect(reason(wrapper)).toBe('Wait until it shows what it adds')
  })

  test('once reading what it brings failed, it says it cannot be added rather than to wait', async () => {
    const { wrapper } = await mountMarketplace(addKit, () =>
      Promise.resolve(Response.json({ error: { code: 'Internal', message: 'npm did not answer' } }, { status: 502 }))
    )

    expect(reason(wrapper)).toBe('What it brings could not be read, so it cannot be added')
  })

  test('once what it brings is shown, it can be pressed', async () => {
    const { wrapper } = await mountMarketplace(addKit, () => ({
      ...researchPreview,
      loops: [{ id: 'triage', title: 'Triage', when: [] }]
    }))

    expect(reason(wrapper)).toBeUndefined()
  })
})

describe('a write that fails', () => {
  test('shows its error in the Marketplace Kit panel when Add fails', async () => {
    const { wrapper, writes } = await mountMarketplace(marketplaceKit({ state: 'add' }, { type: 'git' }))

    await wrapper.get('aside[aria-label="Research"] [aria-label="Add Research to Acme"]').trigger('click')
    await settle()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/marketplace/add'])
    expect(shownNear(wrapper.get('aside[aria-label="Research"]'))).toBe(true)
  })

  test('shows its error in the Marketplace Kit panel when Remove fails', async () => {
    const { wrapper, writes } = await mountMarketplace(
      marketplaceKit({ state: 'installed', version: '1.1.0' }, { type: 'npm', name: '@acme/research' })
    )

    const panel = wrapper.get('aside[aria-label="Research"]')

    await panel.get('button[aria-label="Actions for Research"]').trigger('keydown', { key: 'Enter' })
    await settle()
    ;[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find(item => item.textContent?.trim() === 'Remove')
      ?.click()
    await settle()
    await panel
      .findAll('button')
      .find(button => button.text() === 'Remove Research from Acme, with its 1 Loop')
      ?.trigger('click')
    await settle()

    expect(writes).toEqual(['DELETE /v1/workspaces/ws-1/kit-installs/%40acme%2Fresearch'])
    expect(shownNear(wrapper.get('aside[aria-label="Research"]'))).toBe(true)
  })

  test("shows its error in the Step view when the Run's Retry fails", async () => {
    const api = blockedWrites(path =>
      path.endsWith('/overview')
        ? failedRun
        : path.endsWith('/run-1/actions')
          ? { items: [{ id: 'resume', title: 'Retry', kind: 'resume' }] }
          : undefined
    )

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId: 'run-1' },
      route: '/runs/run-1?step=agent_work%2Ffix',
      global: { provide: api.provide }
    })

    await settle()

    const stepView = wrapper.get('.kitman-step-view')
    const retry = stepView.findAll('button').find(button => button.text() === 'Retry')

    expect(retry).toBeDefined()
    await retry?.trigger('click')
    await settle()

    expect(api.writes).toEqual(['POST /v1/runs/run-1/resume'])
    expect(shownNear(wrapper.get('.kitman-step-view'))).toBe(true)
  })

  test('shows its error beside the Forge when Disconnect fails', async () => {
    const api = blockedWrites(path => (path.endsWith('/forge-connections') ? { items: [forgeConnection] } : undefined))

    const wrapper = await mountSuspended(SettingsPage, { route: '/settings/forges', global: { provide: api.provide } })

    await settle()

    const forges = wrapper.get('ul[aria-label="Forges"]')
    const disconnect = forges.findAll('button').find(button => button.text() === 'Disconnect')

    expect(disconnect).toBeDefined()
    await disconnect?.trigger('click')
    await forges
      .findAll('button')
      .find(button => button.text().startsWith('Disconnect ') && button.text().endsWith(', deleting its credentials'))
      ?.trigger('click')
    await settle()

    expect(api.writes).toEqual(['DELETE /v1/workspaces/ws-1/forge-connections/fc-1'])
    expect(shownNear(wrapper.get('ul[aria-label="Forges"]'))).toBe(true)
  })

  // Mounting the Task page takes over 5 s on a loaded Runner.
  test('says a removed acceptance criterion was put back when removing it fails', async () => {
    const api = blockedWrites(path => (path.endsWith('/tasks/PLA-1') ? taskWithCriteria : undefined))

    const wrapper = await mountSuspended(TaskPage, {
      props: { workspaceId: 'ws-1', routeKey: 'PLA-1' },
      global: { provide: api.provide }
    })

    await settle()
    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await settle()

    const criteria = wrapper.get('section[aria-labelledby="task-acceptance-criteria"]')

    expect(api.writes).toEqual(['PATCH /v1/workspaces/ws-1/tasks/task-1'])
    expect(
      criteria.findAll<HTMLTextAreaElement>('textarea[aria-label^="Criterion "]').map(input => input.element.value)
    ).toEqual(['First', 'Second'])
    expect(`${criteria.text()}\n${toastText()}`).toMatch(/put back|restored|undone|undid|rolled back|reverted/i)
  }, 30_000)
})
