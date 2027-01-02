import type { TeamTask } from '@kitman-sh/sdk/effect'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import type { ChangeDelivery } from '~/utils/task-delivery'
import TaskDelivery from './TaskDelivery.vue'

const change = (overrides: Partial<ChangeDelivery> = {}): ChangeDelivery => ({
  changeRequestId: 'cr-1',
  number: '12',
  title: 'Totals',
  url: 'https://gitlab.com/acme/platform/-/merge_requests/12',
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  branch: 'main',
  status: 'merged',
  prereleases: [],
  deployTargets: [],
  ...overrides
})

// SAFETY: the section reads only `delivery`.
const task = (delivery: TeamTask['delivery']) => ({ delivery }) as TeamTask

const mount = (delivery: TeamTask['delivery']) => mountSuspended(TaskDelivery, { props: { task: task(delivery) } })

describe('where a Task’s changes are', () => {
  test('says a change no Release contains is merged to its branch and not released', async () => {
    const wrapper = await mount({ status: 'unreleased', changeRequests: [change({ branch: 'feature/KIT-493' })] })

    expect(wrapper.text()).toContain('merged to feature/KIT-493, not released')
  })

  test('names and links the version that contains it, and its prereleases as prereleases', async () => {
    const wrapper = await mount({
      status: 'released',
      changeRequests: [
        change({
          status: 'released',
          prereleases: [{ id: 'rc', tag: 'v1.0.0-rc.1', version: '1.0.0-rc.1', url: 'https://forge.test/rc' }],
          release: { id: 'full', tag: 'v1.0.0', version: '1.0.0', url: 'https://forge.test/full' }
        })
      ]
    })

    expect(wrapper.text()).toContain('merged to main, released in')
    expect(wrapper.find('a[href="https://forge.test/full"]').text()).toBe('1.0.0')
    expect(wrapper.text()).toContain('Prereleases:')
    expect(wrapper.find('a[href="https://forge.test/rc"]').text()).toBe('1.0.0-rc.1')
  })

  test('names the Deploy Targets that run it with the tag each runs, and that a reverted one still runs', async () => {
    const deployTargets = [{ target: 'production', tag: 'v1.0.1', since: '2026-11-01T00:00:00.000Z' }]

    const wrapper = await mount({
      status: 'unreleased',
      changeRequests: [
        change({ deployTargets }),
        change({ changeRequestId: 'cr-2', status: 'reverted', deployTargets }),
        change({ changeRequestId: 'cr-3', status: 'unknown' })
      ]
    })

    const shown = (status: string) =>
      wrapper.findAll(`[data-change-delivery="${status}"] [data-deploy-targets] span`).map(span => span.text())

    expect(shown('merged')).toEqual(['runs on:', 'production v1.0.1'])
    expect(shown('reverted')).toEqual(['still runs on:', 'production v1.0.1'])
    expect(shown('unknown')).toEqual([])
  })

  test('shows each repository’s change, and a reverted one as taken out', async () => {
    const wrapper = await mount({
      status: 'unreleased',
      changeRequests: [
        change(),
        change({
          changeRequestId: 'cr-2',
          repository: 'acme/web',
          status: 'reverted',
          prereleases: [{ id: 'rc', tag: 'v2.0.0-rc.1', version: '2.0.0-rc.1' }],
          release: { id: 'full', tag: 'v2.0.0', version: '2.0.0' }
        })
      ]
    })

    expect(wrapper.text()).toContain('acme/platform')
    expect(wrapper.text()).toContain('acme/web')
    expect(wrapper.find('[data-change-delivery="reverted"]').text()).toContain('taken out by a revert')
    expect(wrapper.find('[data-change-delivery="reverted"]').text()).not.toContain('2.0.0')
  })

  test('shows nothing for a Task with no merged change', async () => {
    const wrapper = await mount(undefined)

    expect(wrapper.find('section').exists()).toBe(false)
  })

  test('says not released yet and links the failed latest Release Run when a repository has Releases', async () => {
    const wrapper = await mount({
      status: 'unreleased',
      changeRequests: [
        change({
          hasReleases: true,
          latestFailedRelease: { runId: 'run/1', status: 'completed', outcome: 'deploy_failed', tag: 'v1.2.0' }
        })
      ]
    })

    expect(wrapper.text()).toContain('Merged, not released yet')
    expect(wrapper.text()).toContain('merged to main, not released yet')
    const link = wrapper.find('a[data-failed-release]')

    expect(link.attributes('href')).toBe('/runs/run%2F1')
    expect(link.text()).toBe('v1.2.0')
    expect(wrapper.text()).toContain('failed (deploy failed)')
  })

  test('hides unreleased wording and failed Release link for a repository without Releases', async () => {
    const wrapper = await mount({
      status: 'unreleased',
      changeRequests: [
        change({
          hasReleases: false,
          latestFailedRelease: { runId: 'run-1', status: 'failed' }
        })
      ]
    })

    expect(wrapper.text()).not.toContain('not released')
    expect(wrapper.text()).not.toContain('latest release')
    expect(wrapper.find('a[data-failed-release]').exists()).toBe(false)
    expect(wrapper.text()).toContain('merged to main')
  })

  test('hides the note and failed Release link once a full Release holds the change', async () => {
    const wrapper = await mount({
      status: 'released',
      changeRequests: [
        change({
          status: 'released',
          hasReleases: true,
          release: { id: 'full', tag: 'v1.0.0', version: '1.0.0', url: 'https://forge.test/full' },
          latestFailedRelease: { runId: 'run-1', status: 'failed' }
        })
      ]
    })

    expect(wrapper.find('a[href="https://forge.test/full"]').text()).toBe('1.0.0')
    expect(wrapper.text()).not.toContain('not released')
    expect(wrapper.find('a[data-failed-release]').exists()).toBe(false)
  })
})
