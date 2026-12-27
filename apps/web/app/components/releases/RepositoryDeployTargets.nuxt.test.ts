import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { Deploy, DeployStatus, DeployTargetsView, Release } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import RepositoryDeployTargets from './RepositoryDeployTargets.vue'

mockNuxtImport('useRunScopeLive', () => () => ref(false))

mockNuxtImport('useActorName', () => () => (id: string) => (id === 'user-ada' ? 'Ada' : 'someone'))

const release = (tag: string, publishedAt: string): Release => ({
  id: `release-${tag}`,
  workspaceId: 'ws-1',
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  tag,
  version: tag.slice(1),
  prerelease: tag.includes('-'),
  revision: 'abcdef1234567890',
  notes: '',
  source: 'run',
  state: 'read',
  publishedAt,
  createdAt: publishedAt,
  projectedStatus: {
    entity: 'release',
    kind: 'latest',
    role: 'success',
    word: 'Latest',
    since: publishedAt,
    facts: { failedDeploys: 0 }
  }
})

const deploy = (tag: string, status: DeployStatus, deployedAt: string, extra: Partial<Deploy> = {}): Deploy => ({
  id: `deploy-${tag}-${status}`,
  workspaceId: 'ws-1',
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  target: 'production',
  tag,
  status,
  source: 'run',
  deployedAt,
  ...extra
})

const view: DeployTargetsView = {
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  teamId: 'team-1',
  targets: [
    {
      target: 'staging',
      listed: true,
      running: { tag: 'v1.3.0', since: '2026-11-21T12:00:00.000Z' },
      runningRelease: release('v1.3.0', '2026-11-21T10:00:00.000Z'),
      waiting: [],
      waitingTruncated: false,
      history: [deploy('v1.3.0', 'deployed', '2026-11-21T12:00:00.000Z', { target: 'staging' })],
      historyTruncated: false
    },
    {
      target: 'production',
      listed: true,
      runners: [
        { id: 'runner-eu', name: 'fleet-eu', role: 'deploy', accepts: ['NPM_TOKEN'] },
        { id: 'runner-us', name: 'fleet-us' }
      ],
      consent: { repository: 'gitlab.com/acme/platform', variables: ['NPM_TOKEN'] },
      approval: {
        tag: 'v1.2.0',
        approvedByUserId: 'user-ada',
        approvedAt: '2026-11-20T10:30:00.000Z',
        files: [
          {
            path: '.kitman/deploy',
            version: {
              tag: 'v1.2.0',
              status: 'read',
              hash: 'a'.repeat(40),
              url: 'https://gitlab.com/acme/platform/-/blob/abc/.kitman/deploy'
            }
          },
          { path: 'infra/charts', version: { tag: 'v1.2.0', status: 'unread', reason: 'the forge cut its list short' } }
        ]
      },
      running: { tag: 'v1.2.0', since: '2026-11-20T11:00:00.000Z' },
      runningRelease: release('v1.2.0', '2026-11-20T10:00:00.000Z'),
      waiting: [
        {
          ...release('v1.3.0', '2026-11-21T10:00:00.000Z'),
          changeRequests: [
            {
              id: 'cr-42',
              provider: 'gitlab',
              number: '42',
              title: 'Faster totals',
              url: 'https://gitlab.com/acme/platform/-/merge_requests/42',
              sourceBranch: 'KIT-7',
              targetBranch: 'main',
              mergeRevision: '1234567890abcdef',
              tasks: [{ id: 'task-7', key: 'KIT-7', title: 'Faster totals' }]
            }
          ],
          latestDeploy: deploy('v1.3.0', 'failed', '2026-11-21T11:00:00.000Z', { runId: 'run-9' })
        },
        { ...release('v1.3.0-rc.1', '2026-11-20T20:00:00.000Z'), changeRequests: [] }
      ],
      waitingTruncated: true,
      history: [
        deploy('v1.3.0', 'failed', '2026-11-21T11:00:00.000Z', { runId: 'run-9', detail: 'Health check failed' }),
        deploy('v1.1.0', 'rolled_back', '2026-11-20T15:00:00.000Z', { runId: 'run-8', scriptTag: 'v1.2.0' }),
        deploy('v1.2.0', 'deployed', '2026-11-20T11:00:00.000Z', { scriptTag: 'v1.2.0' })
      ],
      historyTruncated: false
    },
    {
      target: 'eu',
      listed: false,
      waiting: [],
      waitingTruncated: false,
      history: [],
      historyTruncated: false
    }
  ]
}

let readable = true

let loops = ['build', 'deploy']

const started: unknown[] = []

const loop = (id: string) => ({
  id,
  title: id,
  layer: 'workspace',
  digest: `digest-${id}`,
  offers: [],
  publishedAt: '2026-11-01T00:00:00.000Z',
  kit: '@kitman-sh/software-engineering'
})

const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const url = new URL(request.url)

  if (url.pathname.endsWith('/workspaces/ws-1/program-loops'))
    return Response.json({ items: url.searchParams.get('teamId') === 'team-1' ? loops.map(loop) : [] })

  if (url.pathname.endsWith('/runs/start')) {
    started.push(await request.json())

    return Response.json({ error: 'not_now', message: 'Not in this test' }, { status: 409 })
  }

  if (!readable) return Response.json({ error: 'not_found', message: 'Repository not found' }, { status: 404 })

  if (url.pathname.endsWith('/repo-bindings/repo-1/deploy-targets/view')) return Response.json(view)

  return Response.json({}, { status: 404 })
}

const mountPage = async () => {
  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(RepositoryDeployTargets, {
    props: { workspaceId: 'ws-1', repoBindingId: 'repo-1' },
    route: '/deploy-targets/repo-1',
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await vi.waitFor(() => expect(wrapper.find('[aria-busy]').exists()).toBe(false))
  await flushPromises()

  return wrapper
}

const time = (iso: string) => formatKitmanDate(iso, 'dateTime')

afterEach(() => {
  readable = true
  loops = ['build', 'deploy']
  started.length = 0
  document.body.innerHTML = ''
})

enableAutoUnmount(afterEach)

describe("a repository's Deploy Targets view", () => {
  test('shows each target in its order with the Release it runs and since when', async () => {
    const wrapper = await mountPage()
    const targets = wrapper.findAll('[aria-labelledby="deploy-targets-heading"] > ol > li')

    expect(wrapper.find('h1').text()).toBe('acme/platform')
    expect(targets.map(target => target.attributes('data-target'))).toEqual(['staging', 'production', 'eu'])
    expect(targets[1]?.find('[data-running]').text()).toContain(`Runs v1.2.0 since ${time('2026-11-20T11:00:00.000Z')}`)
    expect(targets[2]?.find('[data-running]').text()).toContain('Runs nothing Kitman knows of yet')
    expect(targets[2]?.text()).toContain('Not listed')
  })

  test('shows who deploys to a target, what their machines accept, and the deploy files a person approved', async () => {
    const wrapper = await mountPage()
    const production = wrapper.get('[data-target="production"]')

    expect(production.get('[data-runner="runner-eu"]').text()).toContain('It may set NPM_TOKEN')
    expect(production.get('[data-runner="runner-us"] [data-command]').text()).toBe(
      'kitman runner deploys accept gitlab.com/acme/platform production --allow NPM_TOKEN'
    )
    expect(production.get('[data-approved-by]').text()).toBe(
      `Approved by Ada on ${time('2026-11-20T10:30:00.000Z')}, at v1.2.0`
    )

    const files = production.findAll('[data-approved-file]')

    expect(files[0]?.get('a').attributes('href')).toBe('https://gitlab.com/acme/platform/-/blob/abc/.kitman/deploy')
    expect(files[1]?.text()).toContain('could not be read, the forge cut its list short')
    expect(wrapper.get('[data-target="staging"]').text()).toContain('from the personal Runner of whoever starts it')
    expect(wrapper.get('[data-target="staging"]').find('[data-approved-by]').exists()).toBe(false)
  })

  test('lists the Releases that have not reached a target, with their ChangeRequests and Tasks', async () => {
    const wrapper = await mountPage()
    const production = wrapper.find('[data-target="production"]')
    const waiting = production.findAll('[data-waiting]')

    expect(production.text()).toContain('2+ Releases waiting')
    expect(waiting.map(row => row.attributes('data-waiting'))).toEqual(['v1.3.0', 'v1.3.0-rc.1'])
    expect(waiting[0]?.find('[data-latest-deploy]').text()).toBe(`Failed ${time('2026-11-21T11:00:00.000Z')}`)
    expect(waiting[0]?.text()).toContain('1 ChangeRequest · 1 Task')
    expect(waiting[0]?.text()).toContain('Faster totals')
    expect(waiting[0]?.find('a[href="/work/tasks/KIT-7"]').exists()).toBe(true)
    expect(waiting[1]?.text()).toContain('Prerelease')
    expect(production.text()).toContain('Older Releases wait too.')
    expect(wrapper.find('[data-target="staging"]').text()).toContain('Nothing cut since waits to reach it.')
  })

  test('shows its deploys, failures and rollbacks with their Runs', async () => {
    const wrapper = await mountPage()

    const history = wrapper
      .findAll('[aria-label="Deploys to production"] li')
      .map(row => [...row.element.children].map(part => part.textContent?.trim()).join(' '))

    expect(history).toEqual([
      `Failed v1.3.0 ${time('2026-11-21T11:00:00.000Z')} Run Health check failed`,
      `Rolled back v1.1.0 ${time('2026-11-20T15:00:00.000Z')} with the script of v1.2.0 Run`,
      `Deployed v1.2.0 ${time('2026-11-20T11:00:00.000Z')}`
    ])
    expect(wrapper.find('[aria-label="Deploys to production"] a[href="/runs/run-9"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Deploys to production"] a[href="/runs/run-8"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Deploys to eu"]').text()).toContain('No deploys recorded yet.')
  })

  test('starts the Deploy Loop for a waiting Release and only its target once confirmed', async () => {
    const wrapper = await mountPage()
    const waiting = wrapper.find('[data-target="production"] [data-waiting="v1.3.0"]')

    await vi.waitFor(() => expect(waiting.find('[data-deploy-release]').exists()).toBe(true))
    expect(waiting.find('[data-deploy-release]').attributes('aria-label')).toBe('Deploy v1.3.0 to production')
    await waiting.find('[data-deploy-release]').trigger('click')
    expect(started).toHaveLength(0)

    await waiting.find('[data-deploy-start]').trigger('click')
    await vi.waitFor(() => expect(started).toHaveLength(1))

    expect(started[0]).toEqual({
      workspaceId: 'ws-1',
      loop: 'deploy',
      teamId: 'team-1',
      input: { tag: 'v1.3.0', target: 'production', promote: false, repoBindingId: 'repo-1' },
      context: { repoBindingId: 'repo-1' }
    })
  })

  test('offers no Deploy where the Team has no Deploy Loop', async () => {
    loops = ['build']
    const wrapper = await mountPage()

    await flushPromises()
    expect(wrapper.find('[data-waiting]').exists()).toBe(true)
    expect(wrapper.find('[data-deploy-release]').exists()).toBe(false)
  })

  test('shows nothing of a repository the person may not read', async () => {
    readable = false
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('Deploy Targets could not be read')
    expect(wrapper.text()).not.toContain('acme/platform')
    expect(wrapper.find('ol').exists()).toBe(false)
  })

  test('reads at phone width: every row wraps and long names break', async () => {
    const wrapper = await mountPage()
    const production = wrapper.find('[data-target="production"]')

    expect(production.classes()).toContain('kitman-resource-row')
    expect(production.find('.kitman-resource-copy').classes()).toContain('grid')

    for (const row of production.findAll('[data-waiting] > div, [aria-label="Deploys to production"] li'))
      expect(row.classes()).toContain('flex-wrap')

    expect(production.find('h3').classes()).toContain('[overflow-wrap:anywhere]')
  })
})
