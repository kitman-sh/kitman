import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import LoopPage from './LoopPage.vue'

const { shown } = vi.hoisted(() => ({ shown: new Array<{ readonly statusCode?: number }>() }))

mockNuxtImport('showError', () => (error: { readonly statusCode?: number }) => void shown.push(error))

afterEach(() => {
  vi.unstubAllGlobals()
  shown.length = 0
})

describe('a Loop page', () => {
  test('shows the not-found page for a Loop no deployed Kit declares', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ id: 'agents', items: [] })))

    await mountSuspended(LoopPage, { props: { workspaceId: 'ws-1', teamId: 'team-1', loopId: 'agents' } })
    await flushPromises()

    expect(shown).toEqual([expect.objectContaining({ statusCode: 404 })])
  })

  test('shows no not-found page while the Loop cannot be read', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ message: 'unavailable' }, { status: 503 })))

    await mountSuspended(LoopPage, { props: { workspaceId: 'ws-1', teamId: 'team-1', loopId: 'unreadable' } })
    await flushPromises()

    expect(shown).toEqual([])
  })
})
