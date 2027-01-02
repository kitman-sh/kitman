import { AtomRegistry, registryKey } from '@effect/atom-vue'
import {
  ModelPriceOverrideInput,
  type ModelPriceHistory,
  type ModelPriceList,
  type ModelPriceOverride,
  type ModelPriceOverrideRevision,
  type ModelPriceShow,
  type ModelProfile,
  type ModelProfileList
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { DOMWrapper, flushPromises } from '@vue/test-utils'
import * as Schema from 'effect/Schema'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import AgentsPage from './index.vue'

const authRole = ref<'owner' | 'admin' | 'member'>('admin')

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: computed(() => ({
    actorType: 'human',
    userId: 'user-1',
    displayName: 'Ada',
    workspaceRole: authRole.value
  })),
  isPending: ref(false),
  isError: ref(false)
}))

const team = (id: string, key: string, name: string) => ({
  id,
  key,
  name,
  visibility: 'workspace' as const,
  memberCount: 1,
  isMember: true,
  openTaskCount: 0
})

const profileOpus: ModelProfile = {
  id: 'prof-opus',
  owner: { workspaceId: 'ws-1' },
  name: 'opus-main',
  harness: 'claude',
  model: 'opus',
  effort: 'high',
  contextWindow: 200_000,
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2027-01-01T12:00:00.000Z'
}

const baseCatalogueList: ModelPriceList = {
  workspaceId: 'ws-1',
  catalogueVersion: '2027-01-02.1',
  items: [
    {
      id: 'claude/opus',
      harness: 'claude',
      model: 'opus',
      aliases: ['claude-opus-5-5'],
      contextWindow: 200_000,
      asOf: '2027-01-02',
      source: 'https://www.anthropic.com/pricing',
      catalogueVersion: '2027-01-02.1',
      effective: {
        input: { usdPerMillion: 4.0, layer: 'workspace_model', overrideRevisionId: 'rev-ws-1' },
        output: { usdPerMillion: 25.0, layer: 'catalogue', catalogueVersion: '2027-01-02.1' },
        cache: { usdPerMillion: 0.5, layer: 'catalogue', catalogueVersion: '2027-01-02.1' }
      },
      hasOverrides: true
    },
    {
      id: 'codex/gpt-6.3-astra',
      harness: 'codex',
      model: 'gpt-6.3-astra',
      aliases: [],
      contextWindow: 200_000,
      asOf: '2027-01-02',
      source: 'https://openai.com/api/pricing/',
      catalogueVersion: '2027-01-02.1',
      effective: {
        input: { usdPerMillion: 2.5, layer: 'catalogue', catalogueVersion: '2027-01-02.1' },
        output: { usdPerMillion: 10.0, layer: 'catalogue', catalogueVersion: '2027-01-02.1' },
        cache: { usdPerMillion: 0.25, layer: 'catalogue', catalogueVersion: '2027-01-02.1' }
      },
      hasOverrides: false
    }
  ]
}

const existingWorkspaceModelOverride: ModelPriceOverride = {
  id: 'ov-ws-opus',
  owner: { workspaceId: 'ws-1' },
  harness: 'claude',
  model: 'opus',
  prices: { input: 4.0 },
  revision: 1,
  currentRevisionId: 'rev-ws-1',
  createdBy: 'user-1',
  createdAt: '2027-01-02T08:00:00.000Z',
  updatedAt: '2027-01-02T08:00:00.000Z'
}

type RecordedRequest = {
  readonly method: string
  readonly url: URL
  readonly headers: Headers
  readonly body: unknown
}

const unmounts: (() => void)[] = []

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount()
  authRole.value = 'admin'
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 80))
  await flushPromises()
}

const openDialog = () => {
  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')

  if (dialog === null) throw new Error('Expected an open dialog')

  return new DOMWrapper(dialog)
}

const findButton = (root: Pick<DOMWrapper<Element>, 'findAll'>, label: string) => {
  const button = root.findAll('button').find(candidate => candidate.text().includes(label))

  if (button === undefined) throw new Error(`Expected button containing "${label}"`)

  return button
}

const mountPrices = async (options: {
  readonly route?: string
  readonly role?: 'owner' | 'admin' | 'member'
  readonly profiles?: ModelProfile[]
  readonly priceList?: ModelPriceList
  readonly initialRevisions?: ModelPriceOverrideRevision[]
  readonly initialOverrides?: ModelPriceOverride[]
  readonly profileShow?: ModelPriceShow
  readonly failModelShow?: boolean
  readonly putError?: { readonly status: number; readonly message: string }
}) => {
  authRole.value = options.role ?? 'admin'
  const teams = [team('team-1', 'KIT', 'Kitman')]
  const profiles = options.profiles ?? [profileOpus]
  const revisions: ModelPriceOverrideRevision[] = [...(options.initialRevisions ?? [])]
  const activeOverrides: ModelPriceOverride[] = [...(options.initialOverrides ?? [existingWorkspaceModelOverride])]

  let currentProfileShow: ModelPriceShow = options.profileShow ?? {
    workspaceId: 'ws-1',
    harness: 'claude',
    model: 'opus',
    canonicalModel: 'opus',
    profileId: 'prof-opus',
    profileName: 'opus-main',
    catalogueVersion: '2027-01-02.1',
    catalogue: {
      id: 'claude/opus',
      harness: 'claude',
      model: 'opus',
      aliases: ['claude-opus-5-5'],
      prices: { input: 5.0, output: 25.0, cache: 0.5 },
      contextWindow: 200_000,
      asOf: '2027-01-02',
      source: 'https://www.anthropic.com/pricing'
    },
    effective: {
      input: { usdPerMillion: 4.0, layer: 'workspace_model', overrideRevisionId: 'rev-ws-1' },
      output: { usdPerMillion: 0, layer: 'team_profile', overrideRevisionId: 'rev-tp-1' },
      cache: { usdPerMillion: 0.5, layer: 'catalogue', catalogueVersion: '2027-01-02.1' }
    },
    overrides: activeOverrides
  }

  const requests: RecordedRequest[] = []

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const rawUrl = input instanceof Request ? input.url : String(input)
    const url = new URL(rawUrl, 'http://localhost:3001')
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const rawBody = RuntimeType.isString(init?.body) ? init.body : undefined
    // SAFETY: test fetch records JSON payloads encoded by Kitman's SDK client.
    const body: unknown = rawBody ? JSON.parse(rawBody) : undefined

    requests.push({ method, url, headers, body })

    if (url.pathname.endsWith('/teams')) return Response.json({ items: teams })

    if (url.pathname === '/v1/workspaces/ws-1/model-profiles' && method === 'GET') {
      const teamId = url.searchParams.get('teamId')

      return Response.json({
        workspaceId: 'ws-1',
        ...(teamId ? { teamId } : undefined),
        items: profiles
      } satisfies ModelProfileList)
    }

    if (url.pathname === '/v1/workspaces/ws-1/prices' && method === 'GET') {
      const teamId = url.searchParams.get('teamId')

      return Response.json({
        ...(options.priceList ?? baseCatalogueList),
        ...(teamId ? { teamId } : undefined)
      } satisfies ModelPriceList)
    }

    if (url.pathname.match(/^\/v1\/workspaces\/ws-1\/prices\/[^/]+\/history$/) && method === 'GET') {
      const model = decodeURIComponent(url.pathname.split('/')[5] ?? '')
      const teamId = url.searchParams.get('teamId')
      const harness = url.searchParams.get('harness')
      const profile = url.searchParams.get('profile')

      return Response.json({
        workspaceId: 'ws-1',
        ...(teamId ? { teamId } : undefined),
        model,
        canonicalModel: model,
        ...(harness ? { harness } : undefined),
        ...(profile ? { profileName: profile } : undefined),
        items: revisions
      } satisfies ModelPriceHistory)
    }

    if (url.pathname.match(/^\/v1\/workspaces\/ws-1\/prices\/[^/]+$/) && method === 'GET') {
      const model = decodeURIComponent(url.pathname.split('/')[5] ?? '')
      const teamId = url.searchParams.get('teamId')

      if (url.searchParams.get('profile') === 'opus-main') return Response.json(currentProfileShow)

      if (options.failModelShow) {
        return Response.json({ message: 'Price lookup unavailable' }, { status: 500 })
      }

      return Response.json({
        workspaceId: 'ws-1',
        ...(teamId ? { teamId } : undefined),
        model,
        canonicalModel: model,
        catalogueVersion: '2027-01-02.1',
        effective: {
          input: { usdPerMillion: 4.0, layer: 'workspace_model', overrideRevisionId: 'rev-ws-1' },
          output: { usdPerMillion: 25.0, layer: 'catalogue', catalogueVersion: '2027-01-02.1' },
          cache: { usdPerMillion: 0.5, layer: 'catalogue', catalogueVersion: '2027-01-02.1' }
        },
        overrides: activeOverrides
      } satisfies ModelPriceShow)
    }

    if (url.pathname.match(/^\/v1\/workspaces\/ws-1\/prices\/[^/]+$/) && method === 'PUT') {
      if (options.putError) {
        return Response.json({ message: options.putError.message }, { status: options.putError.status })
      }

      const decoded = Schema.decodeUnknownSync(ModelPriceOverrideInput)(body)
      const model = decodeURIComponent(url.pathname.split('/')[5] ?? '')
      const revNum = revisions.length + 1
      const revId = `rev-saved-${revNum}`

      const newRevision: ModelPriceOverrideRevision = {
        id: revId,
        overrideId: 'ov-saved-1',
        owner: { workspaceId: 'ws-1', ...(decoded.teamId ? { teamId: decoded.teamId } : undefined) },
        ...(decoded.profile ? { profileId: 'prof-opus', profileName: decoded.profile } : undefined),
        ...(decoded.harness ? { harness: decoded.harness } : undefined),
        model,
        prices: {
          ...(decoded.input !== undefined ? { input: decoded.input } : undefined),
          ...(decoded.output !== undefined ? { output: decoded.output } : undefined),
          ...(decoded.cache !== undefined ? { cache: decoded.cache } : undefined)
        },
        revision: revNum,
        createdBy: 'user-1',
        createdAt: '2027-01-02T12:30:00.000Z'
      }

      revisions.push(newRevision)

      const updatedOverride: ModelPriceOverride = {
        ...newRevision,
        id: newRevision.overrideId,
        currentRevisionId: revId,
        updatedAt: newRevision.createdAt
      }

      activeOverrides.splice(0, activeOverrides.length, existingWorkspaceModelOverride, updatedOverride)

      currentProfileShow = {
        ...currentProfileShow,
        effective: {
          input:
            decoded.input !== undefined
              ? {
                  usdPerMillion: decoded.input,
                  layer: decoded.teamId ? 'team_profile' : 'workspace_profile',
                  overrideRevisionId: revId
                }
              : currentProfileShow.effective.input,
          output:
            decoded.output !== undefined
              ? {
                  usdPerMillion: decoded.output,
                  layer: decoded.teamId ? 'team_profile' : 'workspace_profile',
                  overrideRevisionId: revId
                }
              : { usdPerMillion: 25.0, layer: 'catalogue', catalogueVersion: '2027-01-02.1' },
          cache:
            decoded.cache !== undefined
              ? {
                  usdPerMillion: decoded.cache,
                  layer: decoded.teamId ? 'team_profile' : 'workspace_profile',
                  overrideRevisionId: revId
                }
              : { usdPerMillion: 0.5, layer: 'catalogue', catalogueVersion: '2027-01-02.1' }
        },
        overrides: activeOverrides
      }

      return Response.json(currentProfileShow)
    }

    return Response.json({ items: [] })
  }

  vi.stubGlobal('fetch', fetchImpl)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://localhost:3001', fetchImpl))]]
  })

  const wrapper = await mountSuspended(AgentsPage, {
    route: options.route ?? '/loops/-/agents?tab=prices',
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  unmounts.push(() => wrapper.unmount())
  await settle()

  return { wrapper, requests }
}

describe('the Agents Prices tab', () => {
  test('lists catalogue prices with as-of date and effective Profile prices with each field layer', async () => {
    const { wrapper } = await mountPrices({ route: '/loops/-/agents?tab=prices' })

    const catalogueSection = wrapper.get('section[aria-label="Model price catalogue"]')

    expect(catalogueSection.text()).toContain('2027-01-02.1')
    expect(catalogueSection.text()).toContain('As of 2027-01-02')
    expect(catalogueSection.text()).toContain('www.anthropic.com')
    expect(catalogueSection.text()).toContain('openai.com')
    expect(catalogueSection.text()).toContain('$2.50')
    expect(catalogueSection.text()).toContain('$10.00')
    expect(catalogueSection.text()).toContain('$0.25')

    const profileRow = wrapper.get('article[data-price-profile="opus-main"]')

    expect(profileRow.get('[data-price-field="input"]').text()).toContain('$4.00')
    expect(profileRow.get('[data-price-field="input"]').text()).toContain('Workspace model')
    expect(profileRow.get('[data-price-field="output"]').text()).toContain('$0.00')
    expect(profileRow.get('[data-price-field="output"]').text()).toContain('Team Profile')
    expect(profileRow.get('[data-price-field="cache"]').text()).toContain('$0.50')
    expect(profileRow.get('[data-price-field="cache"]').text()).toContain('Catalogue')
  })

  test('saving an override calls prices.override with JSON content-type and history lists it', async () => {
    const { wrapper, requests } = await mountPrices({
      route: '/loops/-/agents?tab=prices',
      role: 'admin'
    })

    const profileRow = wrapper.get('article[data-price-profile="opus-main"]')

    await findButton(profileRow, 'Override').trigger('click')
    await settle()

    const dialog = openDialog()

    await dialog.get('#model-price-input').setValue('0')
    await dialog.get('#model-price-cache').setValue('0.15')
    await dialog.get('form#model-price-override-form').trigger('submit')
    await settle()

    const overrideCall = requests.find(
      req => req.method === 'PUT' && req.url.pathname === '/v1/workspaces/ws-1/prices/opus'
    )

    expect(overrideCall).toBeDefined()
    expect(overrideCall?.headers.get('content-type')).toContain('application/json')
    expect(overrideCall?.body).toEqual({
      harness: 'claude',
      profile: 'opus-main',
      input: 0,
      cache: 0.15
    })

    expect(wrapper.text()).toContain('Saved price override for Profile opus-main')

    const refreshedProfileRow = wrapper.get('article[data-price-profile="opus-main"]')

    await findButton(refreshedProfileRow, 'History').trigger('click')
    await settle()

    const historyDialog = openDialog()

    const historyCall = requests.find(
      req => req.method === 'GET' && req.url.pathname === '/v1/workspaces/ws-1/prices/opus/history'
    )

    expect(historyCall).toBeDefined()
    expect(historyCall?.url.searchParams.get('profile')).toBe('opus-main')
    expect(historyDialog.text()).toContain('r1')
    expect(historyDialog.text()).toContain('$0.00 / 1M')
    expect(historyDialog.text()).toContain('$0.15 / 1M')
    expect(historyDialog.text()).toContain('Inherits')
  })

  test('prevents non-admin members from editing Workspace overrides but allows Team overrides', async () => {
    const workspaceView = await mountPrices({
      route: '/loops/-/agents?tab=prices',
      role: 'member'
    })

    expect(workspaceView.wrapper.findAll('button').some(button => button.text().includes('New override'))).toBe(false)
    expect(
      workspaceView.wrapper
        .get('article[data-price-profile="opus-main"]')
        .findAll('button')
        .some(button => button.text().includes('Override'))
    ).toBe(false)

    const teamView = await mountPrices({
      route: '/loops/-/agents?tab=prices&team=KIT',
      role: 'member'
    })

    expect(teamView.wrapper.findAll('button').some(button => button.text().includes('New override'))).toBe(true)

    const profileRow = teamView.wrapper.get('article[data-price-profile="opus-main"]')

    await findButton(profileRow, 'Override').trigger('click')
    await settle()

    const dialog = openDialog()

    await dialog.get('#model-price-input').setValue('2.25')
    await dialog.get('form#model-price-override-form').trigger('submit')
    await settle()

    const putCall = teamView.requests.find(
      req => req.method === 'PUT' && req.url.pathname === '/v1/workspaces/ws-1/prices/opus'
    )

    expect(putCall?.body).toMatchObject({ teamId: 'team-1', input: 2.25 })
  })

  test('Team view with a Workspace-only override labels catalogue button Override and inherits from Workspace price', async () => {
    const { wrapper } = await mountPrices({
      route: '/loops/-/agents?tab=prices&team=KIT',
      role: 'member'
    })

    const catalogueRow = wrapper.get('article[data-price-catalogue="claude/opus"]')
    const buttons = catalogueRow.findAll('button').map(button => button.text())

    expect(buttons.some(text => text.includes('Edit override'))).toBe(false)
    expect(buttons.some(text => text.includes('Override'))).toBe(true)

    await findButton(catalogueRow, 'Override').trigger('click')
    await settle()

    const dialog = openDialog()

    expect(dialog.text()).toContain('Leave empty to inherit ($4.00 / 1M).')
    expect(dialog.text()).toContain('Leave empty to inherit ($25.00 / 1M).')
    expect(dialog.text()).toContain('Leave empty to inherit ($0.50 / 1M).')
    expect(dialog.text()).not.toContain('Leave empty to inherit ($5.00 / 1M).')
  })

  test('clearing one existing override field while keeping another omits the cleared field in PUT', async () => {
    const wsOverrideWithTwoFields: ModelPriceOverride = {
      ...existingWorkspaceModelOverride,
      prices: { input: 4.0, cache: 0.4 }
    }

    const { wrapper, requests } = await mountPrices({
      route: '/loops/-/agents?tab=prices',
      role: 'admin',
      initialOverrides: [wsOverrideWithTwoFields]
    })

    const catalogueRow = wrapper.get('article[data-price-catalogue="claude/opus"]')

    await findButton(catalogueRow, 'Edit override').trigger('click')
    await settle()

    const dialog = openDialog()

    await dialog.get('button[aria-label="Clear Input override"]').trigger('click')
    await dialog.get('form#model-price-override-form').trigger('submit')
    await settle()

    const putCall = requests.find(req => req.method === 'PUT' && req.url.pathname === '/v1/workspaces/ws-1/prices/opus')

    expect(putCall).toBeDefined()
    expect(putCall?.body).toEqual({
      harness: 'claude',
      cache: 0.4
    })
  })

  test('shows an error alert instead of empty state when overridden model showModelPrice fails', async () => {
    const { wrapper } = await mountPrices({
      route: '/loops/-/agents?tab=prices',
      role: 'admin',
      profiles: [],
      failModelShow: true
    })

    const overridesSection = wrapper.get('section[aria-label="Active price overrides"]')

    expect(overridesSection.text()).toContain('Some active overrides failed to load')
    expect(overridesSection.text()).toContain('opus')
    expect(overridesSection.text()).toContain('Kitman is having trouble right now')
    expect(overridesSection.text()).not.toContain('No active overrides')
  })

  test('shows an error alert in the modal when saving an override returns 403', async () => {
    const { wrapper } = await mountPrices({
      route: '/loops/-/agents?tab=prices',
      role: 'admin',
      putError: { status: 403, message: 'Workspace admin required' }
    })

    const profileRow = wrapper.get('article[data-price-profile="opus-main"]')

    await findButton(profileRow, 'Override').trigger('click')
    await settle()

    const dialog = openDialog()

    await dialog.get('#model-price-input').setValue('3.25')
    await dialog.get('form#model-price-override-form').trigger('submit')
    await settle()

    expect(dialog.get('[role="alert"]').text()).toContain('Price override could not be saved')
    expect(dialog.text()).toContain('Workspace admin required')
  })
})
