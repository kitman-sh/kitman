import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { DeployStatus, ReleaseComparison, ReleaseListItem, UnreleasedBranches } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import RepositoryReleases from './RepositoryReleases.vue'

const changeRequest = (number: string, task?: string) => ({
  id: `cr-${number}`,
  provider: 'gitlab' as const,
  number,
  title: `Change ${number}`,
  url: `https://gitlab.com/acme/platform/-/merge_requests/${number}`,
  sourceBranch: `branch-${number}`,
  targetBranch: 'main',
  mergeRevision: `${number}abcdef1234567`,
  tasks: task === undefined ? [] : [{ id: task, key: task, title: `Task ${task}` }]
})

const release = (tag: string, prerelease: boolean, extra: Partial<ReleaseListItem> = {}): ReleaseListItem => ({
  id: `release-${tag}`,
  workspaceId: 'ws-1',
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  tag,
  version: tag.slice(1),
  prerelease,
  revision: 'abcdef1234567890',
  branch: 'main',
  notes: '',
  source: 'run',
  state: 'read',
  publishedAt: '2026-11-20T10:00:00.000Z',
  createdAt: '2026-11-20T10:00:00.000Z',
  changeRequests: [],
  deployTargets: [],
  projectedStatus: {
    entity: 'release',
    kind: 'latest',
    role: 'success',
    word: 'Latest',
    since: '2026-11-20T10:00:00.000Z',
    facts: { failedDeploys: 0 }
  },
  ...extra
})

declare const Bun: { readonly gc: (force: boolean) => void }

setFlagsFromString('--expose-gc')

// The root run is under Bun, which has no `gc` global, and the workspace's own under Node.
const collectGarbage: () => void = 'Bun' in globalThis ? () => Bun.gc(true) : runInNewContext('gc')

/** Collects what nothing holds, in a later task: a WeakRef keeps its value until the task that made or read it ends. */
const forgetUnheld = async () => {
  await new Promise(resolve => setTimeout(resolve))
  collectGarbage()
  await new Promise(resolve => setTimeout(resolve))
}

const deploy = (target: string, status: DeployStatus) => ({
  id: `deploy-${target}`,
  workspaceId: 'ws-1',
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  target,
  tag: 'v1.1.0',
  status,
  source: 'run' as const,
  deployedAt: '2026-11-20T11:00:00.000Z'
})

const releases = [
  release('v1.1.0', false, {
    previousTag: 'v1.0.0',
    runId: 'run-9',
    url: 'https://gitlab.com/acme/platform/-/releases/v1.1.0',
    changeRequests: [changeRequest('41', 'KIT-1'), changeRequest('42', 'KIT-2')],
    deployTargets: [
      { target: 'staging', since: '2026-11-20T11:00:00.000Z', latest: deploy('staging', 'deployed') },
      { target: 'production', latest: deploy('production', 'rollback_failed') },
      { target: 'eu', since: '2026-11-18T11:00:00.000Z', latest: deploy('eu', 'failed') },
      { target: 'us', latest: deploy('us', 'deployed') }
    ]
  }),
  release('v1.1.0-rc.1', true, { previousTag: 'v1.0.0' }),
  release('v1.0.0', false)
]

const unreleased: UnreleasedBranches = {
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  branches: [
    {
      branch: 'main',
      default: true,
      since: 'v1.1.0',
      sinceHidden: false,
      changeRequests: [changeRequest('43', 'KIT-3')],
      truncated: false,
      mayBeReleased: true
    },
    { branch: 'hotfix', default: false, sinceHidden: true, changeRequests: [], truncated: false, mayBeReleased: false },
    {
      branch: 'release/1.x',
      default: false,
      sinceHidden: false,
      changeRequests: [],
      truncated: false,
      mayBeReleased: false
    }
  ]
}

const comparison: ReleaseComparison = {
  from: releases[2] ?? release('v1.0.0', false),
  to: releases[0] ?? release('v1.1.0', false),
  changeRequests: [changeRequest('41', 'KIT-1')],
  incomplete: false
}

let readable = true

const respond = async (input: RequestInfo | URL) => {
  const url = new URL(new Request(input).url)
  const path = url.pathname

  if (!readable) return Response.json({ error: 'not_found', message: 'Repository not found' }, { status: 404 })

  if (path.endsWith('/repo-bindings/repo-1/unreleased')) return Response.json(unreleased)

  if (path.endsWith('/releases/release-v1.1.0/since/release-v1.0.0')) return Response.json(comparison)

  if (path.endsWith('/releases/release-v1.1.0/since/release-v0.9.0'))
    return Response.json({ ...comparison, from: release('v0.9.0', false) })

  if (path.endsWith('/workspaces/ws-1/releases')) {
    const listed =
      url.searchParams.get('prereleases') === 'false' ? releases.filter(item => !item.prerelease) : releases

    return Response.json(
      url.searchParams.get('cursor') === 'older'
        ? { items: [release('v0.9.0', false)] }
        : { items: listed, nextCursor: 'older' }
    )
  }

  return Response.json({}, { status: 404 })
}

const mountPage = async (route = '/releases/repo-1') => {
  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(RepositoryReleases, {
    props: { workspaceId: 'ws-1', repoBindingId: 'repo-1' },
    route,
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await vi.waitFor(() => expect(wrapper.find('[aria-busy]').exists()).toBe(false))
  await flushPromises()

  return wrapper
}

afterEach(() => {
  readable = true
  document.body.innerHTML = ''
})

enableAutoUnmount(afterEach)

describe("a repository's Releases page", () => {
  test('lists its Releases with their contents, and links each to its Run and its forge release', async () => {
    const wrapper = await mountPage()
    const text = wrapper.text()

    expect(wrapper.find('h1').text()).toBe('acme/platform')
    expect(text).toContain('v1.1.0-rc.1')
    expect(text).toContain('Prerelease')
    expect(text).toContain('2 ChangeRequests · 2 Tasks')
    expect(wrapper.find('a[href="/runs/run-9"]').exists()).toBe(true)
    expect(wrapper.find('a[href="https://gitlab.com/acme/platform/-/releases/v1.1.0"]').exists()).toBe(true)
    expect(wrapper.find('a[href="/work/tasks/KIT-2"]').exists()).toBe(true)
  })

  test('shows where each Release is deployed', async () => {
    const wrapper = await mountPage()

    const targets = wrapper
      .findAll('ul[aria-label="Where v1.1.0 is deployed"] > li')
      .map(row => row.text().replaceAll(/\s+/gu, ' '))

    const began = formatKitmanDate('2026-11-18T11:00:00.000Z')
    const latest = formatKitmanDate('2026-11-20T11:00:00.000Z')

    expect(targets).toEqual([
      `staging runs it since ${latest}`,
      `production rollback failed, latest deploy ${latest}`,
      `eu runs it since ${began}, latest deploy failed`,
      `us no longer runs it, latest deploy ${latest}`
    ])
    expect(wrapper.find('ul[aria-label="Where v1.0.0 is deployed"]').exists()).toBe(false)
  })

  test('shows per branch what is merged and in no Release', async () => {
    const wrapper = await mountPage()
    const branches = wrapper.findAll('ol[aria-label="Branches"] > li').map(row => row.text())

    expect(branches[0]).toContain('main')
    expect(branches[0]).toContain('Since v1.1.0, the last Release cut from it')
    expect(branches[0]).toContain('!43')
    expect(branches[0]).toContain('Change 43')
    expect(branches[0]).toContain('KIT-3')
    expect(branches[0]).toContain('Some may already be released')
    expect(branches[2]).not.toContain('Some may already be released')
    expect(branches[1]).toContain('Since a Release you may not see')
    expect(branches[2]).toContain('No Release cut from it yet')
    expect(branches[2]).toContain('Nothing merged waits for a Release.')
  })

  test('leaves prereleases out with Full versions only', async () => {
    const wrapper = await mountPage('/releases/repo-1?full=1')

    expect(wrapper.text()).not.toContain('v1.1.0-rc.1')
    expect(wrapper.text()).toContain('v1.0.0')
  })

  test('shows older Releases on asking', async () => {
    const wrapper = await mountPage()

    expect(wrapper.text()).not.toContain('v0.9.0')

    await forgetUnheld()

    const older = wrapper.findAll('button').find(button => button.text() === 'Show older Releases')

    await older?.trigger('click')

    await vi.waitFor(() => expect(wrapper.text()).toContain('v0.9.0'))
    expect(wrapper.findAll('button').some(button => button.text() === 'Show older Releases')).toBe(false)
  })

  test('compares the newest Release with its previous full version', async () => {
    const wrapper = await mountPage()

    await vi.waitFor(() => expect(wrapper.text()).toContain('v1.1.0 since v1.0.0: 1 ChangeRequest · 1 Task'))
  })

  test('compares a pair a link names beyond the Releases listed', async () => {
    const wrapper = await mountPage('/releases/repo-1?from=release-v0.9.0&to=release-v1.1.0')

    await vi.waitFor(() => expect(wrapper.text()).toContain('v1.1.0 since v0.9.0: 1 ChangeRequest · 1 Task'))
    expect(wrapper.find('[aria-label="From Release"]').text()).toBe('v0.9.0')
  })

  test('shows nothing of a repository the person may not read', async () => {
    readable = false
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('Releases could not be read')
    expect(wrapper.text()).not.toContain('acme/platform')
    expect(wrapper.find('ol').exists()).toBe(false)
  })

  test('reads its Releases again with Try again', async () => {
    readable = false
    const wrapper = await mountPage()

    await forgetUnheld()
    readable = true

    const retry = wrapper.findAll('button').find(button => button.text() === 'Try again')

    await retry?.trigger('click')

    await vi.waitFor(() => expect(wrapper.find('h1').text()).toBe('acme/platform'))
    expect(wrapper.text()).toContain('v1.1.0-rc.1')
    expect(wrapper.text()).toContain('Change 43')
  })
})
