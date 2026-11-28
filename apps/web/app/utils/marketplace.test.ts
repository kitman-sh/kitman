import { AtomRegistry, type AsyncResult, type Atom } from '@effect/atom-vue'
import { describe, expect, it } from '@effect/vitest'
import type { KitPreview, MarketplaceItem } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'
import {
  addedAnnouncement,
  addStep,
  addToMarketplaceAtom,
  kitControlAtom,
  kitPreviewAtom,
  kitPreviewSections,
  kitRemovalConsequence,
  marketplaceAction,
  marketplaceSettingsRows,
  visibleItems
} from './marketplace'

const item = (overrides: Partial<MarketplaceItem> = {}): MarketplaceItem => ({
  id: 'sentry-triage',
  kind: 'kit',
  name: 'Sentry triage',
  publisher: 'Acme',
  description: 'Turns new Sentry issues into triaged Tasks.',
  category: 'Operations',
  source: 'https://github.com/acme/sentry-triage',
  reference: { type: 'git' },
  status: { state: 'add' },
  ...overrides
})

const research = item({
  id: 'research-kit',
  name: 'Research',
  category: 'Engineering',
  source: 'npm @acme/research',
  reference: { type: 'npm', name: '@acme/research' }
})

const open = item({
  status: {
    state: 'merge_request_open',
    forge: 'GitLab',
    number: '41',
    url: 'https://gitlab.com/acme/kitman-config/-/merge_requests/41'
  }
})

const installed = item({
  ...research,
  status: { state: 'installed', version: '1.1.0', problem: '@acme/research@1.2.0 declares schedules', actsFor: 'ada' }
})

const preview: KitPreview = {
  name: '@acme/research',
  version: '1.1.0',
  loops: [{ id: 'triage', title: 'Triage', when: [{ event: 'tracker.issue.labelled', input: {} }] }],
  agents: [{ id: 'triager' }],
  skills: [{ kit: '@acme/research', name: 'research' }],
  plugins: [
    { kit: '@acme/research', name: 'guard', hooks: ['PreToolUse', 'Stop'] },
    { kit: '@acme/research', name: 'tools', hooks: [] }
  ],
  mcpServers: [
    { kit: '@acme/research', name: 'tracker', host: 'mcp.tracker.example' },
    { kit: '@acme/research', name: 'files', command: 'files-mcp' }
  ],
  secrets: ['TRACKER_TOKEN', 'FILES_ROOT']
}

/** A registry whose atoms reach a fake Kitman API that records each request. */
const registryWithApi = () => {
  const requests: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'

    requests.push(`${method} ${url.pathname}${url.search}${RuntimeType.isString(init?.body) ? ` ${init.body}` : ''}`)

    const body = url.pathname.endsWith('/preview')
      ? preview
      : url.pathname.endsWith('/marketplace/add')
        ? { ...research, status: { state: 'installed', version: '1.1.0' } }
        : { name: '@acme/research', owner: 'team', version: '1.1.0' }

    return Promise.resolve(new Response(encodeJsonStringSync(RuntimeType.toJsonValue(body))))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  return { registry, requests }
}

const settle = <A, E>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true })

describe('marketplaceAction', () => {
  test('Add names the item and where it goes, and says how it takes effect', () => {
    expect(marketplaceAction(item(), 'Acme')).toEqual({
      state: 'add',
      label: 'Add to Acme',
      name: 'Add Sentry triage to Acme',
      note: 'Kitman opens a merge request that adds it to the Kit you deploy. It is added once a deploy holds it.'
    })
    expect(marketplaceAction(research, 'kitman/platform')).toEqual({
      state: 'add',
      label: 'Add to kitman/platform',
      name: 'Add Research to kitman/platform',
      note: 'Installs it from npm now and follows its latest version. Its Loops act for you.',
      preview: '@acme/research'
    })
    expect(
      marketplaceAction(item({ name: 'Frontend', source: 'Kit Registry frontend', reference: undefined }), 'Acme')
    ).toMatchObject({ name: 'Add Frontend to Acme', note: 'Takes effect now.' })
  })

  test('Merge request open links the merge request and says the link opens the forge', () => {
    expect(marketplaceAction(open, 'Acme')).toEqual({
      state: 'merge_request_open',
      label: 'Merge request open',
      link: {
        href: 'https://gitlab.com/acme/kitman-config/-/merge_requests/41',
        label: 'Merge request !41',
        name: 'Merge request !41 adding Sentry triage, opens GitLab'
      }
    })
    expect(marketplaceAction(item({ status: { state: 'merge_request_open', forge: 'GitLab' } }), 'Acme')).toEqual({
      state: 'merge_request_open',
      label: 'Merge request open'
    })
  })

  test('Added says so', () => {
    expect(marketplaceAction(item({ status: { state: 'added' } }), 'Acme')).toEqual({
      state: 'added',
      label: 'Added'
    })
  })

  test('Installed shows the version, the problem its last check recorded, Check while it follows latest, and Pin or Unpin with Remove', () => {
    expect(marketplaceAction(installed, 'Acme')).toEqual({
      state: 'installed',
      label: 'installed@1.1.0',
      problem: '@acme/research@1.2.0 declares schedules',
      controls: [
        { action: 'check', label: 'Check for updates', name: 'Check npm for a newer Research now' },
        { action: 'pin', label: 'Pin 1.1.0', name: 'Pin Research at 1.1.0' },
        { action: 'remove', label: 'Remove', name: 'Remove Research from Acme' }
      ]
    })
    expect(
      marketplaceAction(
        item({ ...research, status: { state: 'installed', version: '1.0.0', pinnedVersion: '1.0.0', actsFor: 'ada' } }),
        'Acme'
      )
    ).toEqual({
      state: 'installed',
      label: 'installed@1.0.0',
      controls: [
        { action: 'unpin', label: 'Unpin', name: "Let Research follow npm's latest" },
        { action: 'remove', label: 'Remove', name: 'Remove Research from Acme' }
      ]
    })
  })

  test('a Kit carried over acting for nobody says its Loops wait for an Add, and offers no Pin before it has a version', () => {
    expect(marketplaceAction(item({ ...research, status: { state: 'installed' } }), 'Acme')).toEqual({
      state: 'installed',
      label: 'installed',
      note: 'It acts for nobody, so its Loops start only once someone Adds it again.',
      controls: [
        { action: 'check', label: 'Check for updates', name: 'Check npm for a newer Research now' },
        { action: 'remove', label: 'Remove', name: 'Remove Research from Acme' }
      ]
    })
  })
})

describe('addStep', () => {
  test('an npm Kit shows its preview first, and adds only once the preview has loaded', () => {
    const npm = marketplaceAction(research, 'Acme')
    const loaded = { state: 'ready', value: preview, refreshing: false } as const

    expect(addStep(npm, false, loaded)).toBe('preview')
    expect(addStep(npm, true, { state: 'loading' })).toBe('wait')
    expect(addStep(npm, true, { state: 'failed', message: 'npm did not answer' })).toBe('wait')
    expect(addStep(npm, true, { state: 'stale', value: preview, message: 'npm did not answer' })).toBe('wait')
    expect(addStep(npm, true, loaded)).toBe('add')
    expect(addStep(marketplaceAction(item(), 'Acme'), false, { state: 'loading' })).toBe('add')
  })
})

describe('an npm Kit not installed', () => {
  it.effect('previews its Loops with When Clauses, hooks, MCP hosts and Secrets, then Add installs it', () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const read = kitPreviewAtom('ws-1')('@acme/research')('')

      registry.mount(read)

      expect(kitPreviewSections(yield* settle(registry, read))).toEqual([
        { heading: 'Loops', lines: ['Triage, when tracker.issue.labelled'] },
        { heading: 'Agents', lines: ['triager'] },
        { heading: 'Skills', lines: ['research'] },
        { heading: 'Plugins', lines: ['guard, hooks PreToolUse, Stop', 'tools'] },
        { heading: 'MCP servers', lines: ['tracker at mcp.tracker.example', 'files runs files-mcp'] },
        { heading: 'Secrets', lines: ['TRACKER_TOKEN', 'FILES_ROOT'] }
      ])
      expect(requests).toEqual(['GET /v1/workspaces/ws-1/kit-installs/preview?name=%40acme%2Fresearch'])

      registry.set(addToMarketplaceAtom, { workspaceId: 'ws-1', kind: 'kit', id: research.id, teamId: 'p-1' })

      expect(addedAnnouncement(yield* settle(registry, addToMarketplaceAtom), 'Platform')).toBe(
        'Research installed@1.1.0 on Platform.'
      )
      expect(requests[1]).toBe(
        'POST /v1/workspaces/ws-1/marketplace/add {"kind":"kit","id":"research-kit","teamId":"p-1"}'
      )
    })
  )
})

describe('an installed npm Kit', () => {
  it.effect('pins, unpins and removes it through the API, on the Team the Marketplace adds to', () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const install = { workspaceId: 'ws-1', teamId: 'p-1', name: '@acme/research' }

      for (const control of [
        { ...install, action: 'pin', version: '1.1.0' },
        { ...install, action: 'unpin' },
        { ...install, action: 'remove' },
        { workspaceId: 'ws-1', teamId: '', name: '@acme/research', action: 'remove' }
      ] as const) {
        registry.set(kitControlAtom, control)
        yield* settle(registry, kitControlAtom)
      }

      expect(requests).toEqual([
        'PUT /v1/workspaces/ws-1/kit-installs/%40acme%2Fresearch/pin?teamId=p-1 {"version":"1.1.0"}',
        'DELETE /v1/workspaces/ws-1/kit-installs/%40acme%2Fresearch/pin?teamId=p-1',
        'DELETE /v1/workspaces/ws-1/kit-installs/%40acme%2Fresearch?teamId=p-1',
        'DELETE /v1/workspaces/ws-1/kit-installs/%40acme%2Fresearch'
      ])
    })
  )
})

describe('marketplaceSettingsRows', () => {
  test('lists what is added, installed or on its way, with the state the Marketplace shows for the same item', () => {
    const added = item({
      id: 'frontend',
      name: 'Frontend',
      source: 'Kit Registry frontend',
      status: { state: 'added' }
    })

    const rows = marketplaceSettingsRows([research, open, added, installed], 'Acme')

    expect(rows.map(row => [row.id, row.kind, row.action.label])).toEqual([
      ['sentry-triage', 'Kit', 'Merge request open'],
      ['frontend', 'Kit', 'Added'],
      ['research-kit', 'Kit', 'installed@1.1.0']
    ])
  })
})

describe('visibleItems', () => {
  const items = [
    item({
      id: 'a',
      name: 'Software Engineering',
      source: 'npm @kitman-sh/software-engineering',
      status: { state: 'added' }
    }),
    item({ id: 'b', name: 'Frontend', category: 'Guidance', description: 'Vue and Nuxt conventions' }),
    { ...installed, id: 'c' }
  ]

  const ids = (filter: Parameters<typeof visibleItems>[1]) => visibleItems(items, filter).map(entry => entry.id)

  test('filters by Added, category and a search over name, description, publisher and source', () => {
    expect(ids({ kind: 'all', category: '', q: '' })).toEqual(['a', 'b', 'c'])
    expect(ids({ kind: 'added', category: '', q: '' })).toEqual(['a', 'c'])
    expect(ids({ kind: 'all', category: 'Guidance', q: '' })).toEqual(['b'])
    expect(ids({ kind: 'all', category: '', q: 'NUXT' })).toEqual(['b'])
    expect(ids({ kind: 'all', category: '', q: '@kitman-sh' })).toEqual(['a'])
  })
})

describe('addedAnnouncement', () => {
  test('says what the add did', () => {
    expect(addedAnnouncement(item({ name: 'Frontend', status: { state: 'added' } }), 'Acme')).toBe(
      'Frontend added to Acme.'
    )
    expect(addedAnnouncement(open, 'Acme')).toBe('Opened merge request !41 on GitLab to add Sentry triage to Acme.')
  })
})

describe('kitRemovalConsequence', () => {
  test('names the Loops a Kit takes with it, by count when known', () => {
    expect(kitRemovalConsequence('Remove Research from Acme', 14)).toBe('Remove Research from Acme, with its 14 Loops')
    expect(kitRemovalConsequence('Remove Research from Acme', 1)).toBe('Remove Research from Acme, with its 1 Loop')
    expect(kitRemovalConsequence('Remove Research from Acme', 0)).toBe('Remove Research from Acme')
    expect(kitRemovalConsequence('Remove Research from Acme')).toBe(
      'Remove Research from Acme, with every Loop it supplies'
    )
  })
})
