import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import MissionReleases from './MissionReleases.vue'

const repositories = [
  {
    repoBindingId: 'repo-1',
    repository: 'acme/platform',
    defaultBranch: 'main',
    targetBranch: 'release/0.15',
    branch: 'release/0.15',
    delivering: {
      id: 'cr-9',
      provider: 'gitlab',
      number: '9',
      title: 'Deliver 0.15.0',
      url: 'https://gitlab.com/acme/platform/-/merge_requests/9',
      sourceBranch: 'release/0.15',
      targetBranch: 'main',
      draft: false,
      state: 'conflicted'
    },
    integrationBranches: [
      {
        branch: 'kitman/KIT-3/integration',
        baseBranch: 'release/0.15',
        baseRevision: 'abcdef1234567890',
        runId: 'run-3',
        taskKey: 'KIT-3'
      }
    ],
    branchSyncs: [
      { branch: 'flows', baseBranch: 'release/0.15', state: 'level', syncedAt: '2026-11-27T10:00:00.000Z' },
      { branch: 'release/0.15', baseBranch: 'main', state: 'asks', runId: 'run-9' }
    ],
    unreleased: [
      {
        id: 'task-2',
        key: 'KIT-2',
        title: 'Faster totals',
        changeRequests: [{ id: 'cr-2', provider: 'gitlab', number: '42', title: 'Faster totals', url: 'u' }]
      }
    ],
    releases: [
      {
        id: 'release-1',
        workspaceId: 'ws-1',
        repoBindingId: 'repo-1',
        repository: 'acme/platform',
        tag: '0.15.0-rc.1',
        version: '0.15.0-rc.1',
        prerelease: true,
        notes: '',
        source: 'run',
        state: 'read',
        publishedAt: '2026-11-27T10:00:00.000Z',
        createdAt: '2026-11-27T10:00:00.000Z'
      }
    ],
    releasesTruncated: false,
    latestRun: {
      runId: 'run-7',
      status: 'completed',
      outcome: 'deploy_failed',
      failed: true,
      kind: 'mission',
      published: { runId: 'run-7', tag: '0.15.0', revision: 'abc' },
      createdAt: '2026-11-27T11:00:00.000Z'
    },
    teamId: 'team-1',
    inputDefaults: [
      {
        when: 'release-due',
        defaults: [{ field: 'deployTarget', value: 'staging', layer: 'mission', when: 'release-due' }]
      }
    ]
  },
  {
    repoBindingId: 'repo-2',
    repository: 'acme/docs',
    defaultBranch: 'main',
    targetBranch: null,
    branch: 'main',
    unreleased: [],
    releases: [],
    releasesTruncated: false,
    inputDefaults: []
  }
] as const

const project = { milestones: [{ id: 'milestone-1', name: 'Flows', position: 0 }], repositories }

const plan = {
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  teamId: 'team-1',
  kind: 'milestone',
  milestoneId: 'milestone-1',
  milestoneName: 'Flows',
  when: 'release-due',
  whenClauses: ['release-due'],
  branch: 'release/0.15',
  base: 'main',
  version: '0.15.0',
  candidate: true,
  tasks: [{ id: 'task-2', key: 'KIT-2', title: 'Faster totals' }],
  deployTarget: 'staging',
  input: { deployTarget: 'staging' },
  inputSources: [{ field: 'deployTarget', layer: 'mission', when: 'release-due' }]
}

const docsPlan = { ...plan, repoBindingId: 'repo-2', repository: 'acme/docs' }

const sent = new Array<unknown>()

/** What a start answers for acme/docs, which Kitman refused to admit. */
let docsStart: { readonly blocked: string } | undefined

/** Holds a preview's answer until it is released. */
let previewHeld: Promise<undefined> | undefined

const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const path = new URL(request.url).pathname

  if (request.method === 'POST' && path.endsWith('/missions/project-1/release')) {
    const text = await request.text()

    sent.push(JSON.parse(text))

    const preview = text.includes('"preview":true')

    if (preview && previewHeld !== undefined) await previewHeld

    return Response.json({
      preview,
      plan: 'plan-1',
      repositories: preview
        ? [plan, ...(docsStart === undefined ? [] : [docsPlan])]
        : [{ ...plan, runId: 'run-8' }, ...(docsStart === undefined ? [] : [{ ...docsPlan, ...docsStart }])]
    })
  }

  if (path.endsWith('/missions/project-1')) return Response.json({ id: 'project-1', ...project })

  return Response.json({ items: [] })
}

const mount = async () => {
  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(MissionReleases, {
    // SAFETY: the fixture is a ProjectDetail's milestones and repositories, typed by their literals.
    props: { workspaceId: 'ws-1', projectId: 'project-1', project: project as never },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

afterEach(() => {
  sent.length = 0
  docsStart = undefined
  previewHeld = undefined
  document.body.innerHTML = ''
})

enableAutoUnmount(afterEach)

describe('a Mission page’s repositories', () => {
  test('say where its work is, what waits, what it released and the Input its Releases take', async () => {
    const wrapper = await mount()
    const [platform, docs] = wrapper.findAll('[data-project-repository]')

    expect(platform?.find('[data-target-branch]').text()).toContain(
      'Its work merges into release/0.15, delivered into main by'
    )
    expect(platform?.find('[data-target-branch]').text()).toContain('!9 Deliver 0.15.0')
    expect(platform?.find('[data-delivery-state]').text()).toBe('in conflict with main')
    expect(platform?.find('[data-unreleased]').text()).toContain('KIT-2')
    expect(platform?.find('[data-unreleased]').text()).toContain('!42')
    expect(platform?.find('[data-releases]').text()).toContain('0.15.0-rc.1')
    expect(platform?.find('[data-latest-run]').text()).toContain(
      'deploy failed; Release now deploys 0.15.0 again, cutting nothing'
    )
    expect(platform?.find('[data-release-defaults]').text()).toContain('deployTarget = "staging"')
    expect(platform?.find('[data-release-defaults]').text()).toContain('from its Mission, for release-due')
    expect(platform?.find('[data-integration-branches]').text()).toBe(
      "KIT-3's plan builds on kitman/KIT-3/integration, made from release/0.15 at abcdef123, not yet delivered into it."
    )
    expect(platform?.find('[data-integration-branches] a').attributes('href')).toBe('/runs/run-3')
    expect(docs?.find('[data-integration-branches]').exists()).toBe(false)

    const syncs = platform?.findAll('[data-branch-syncs] li')

    expect(syncs?.[0]?.text()).toContain('flows has the recent work of release/0.15, last level')
    expect(syncs?.[1]?.text().replaceAll(/\s+/gu, ' ')).toBe(
      'release/0.15 could not take main in, and asks a person; work that starts from it waits'
    )
    expect(syncs?.[1]?.find('a').attributes('href')).toBe('/runs/run-9')
    expect(docs?.find('[data-branch-syncs]').exists()).toBe(false)
    expect(docs?.find('[data-target-branch]').text()).toBe(
      'Its work merges into main, the default branch, so nothing needs to deliver it.'
    )
    expect(docs?.text()).toContain('No Releases yet.')
  })

  test('Release now shows what it tags, ships and deploys, then starts exactly that plan', async () => {
    const wrapper = await mount()

    await wrapper.find('[data-release-now]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([{ preview: true }])

    const shown = wrapper.find('[data-release-plan]').text()

    expect(shown).toContain('Tags the next release candidate of 0.15.0 on release/0.15, which delivers into main')
    expect(shown).toContain('Merges nothing; ships KIT-2, already merged into release/0.15')
    expect(shown).toContain('Deploys to staging')

    await wrapper.find('[data-release-start]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([{ preview: true }, { confirm: 'plan-1' }])
    expect(wrapper.find('[data-release-plan]').exists()).toBe(false)
    expect(wrapper.find('[data-release-outcome]').text()).toContain('acme/platform: Run run-8')
  })

  test('keeps a repository Kitman refused to start beside the one it started', async () => {
    docsStart = { blocked: 'Loop "release" is not published' }

    const wrapper = await mount()

    await wrapper.find('[data-release-now]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-release-start]').trigger('click')
    await flushPromises()

    const outcome = wrapper.find('[data-release-outcome]').text()

    expect(outcome).toContain('acme/platform: Run run-8')
    expect(outcome).toContain('acme/docs: started nothing: Loop "release" is not published')
  })

  test('holds the scope while a preview is read, so the plan shown is the scope chosen', async () => {
    const held = Promise.withResolvers<undefined>()

    previewHeld = held.promise

    const wrapper = await mount()

    await wrapper.find('[data-release-now]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[aria-label="Release as"]').attributes('disabled')).toBeDefined()

    held.resolve(undefined)
    await flushPromises()

    expect(wrapper.find('[aria-label="Release as"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[data-release-plan]').exists()).toBe(true)
  })
})
