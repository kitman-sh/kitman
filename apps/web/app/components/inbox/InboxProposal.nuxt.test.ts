import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import InboxProposal from './InboxProposal.vue'

const at = '2026-12-01T00:00:00.000Z'

/** The API with one open Proposal, which refuses to apply it while `refusing`. */
const proposalApi = (target: 'mission' | 'memory') => {
  const sent: { readonly path: string; readonly body: unknown }[] = []
  const api = { sent, refusing: false }
  let status = 'in_review'

  const proposal = () => ({
    id: 'proposal-1',
    workspaceId: 'ws-1',
    target: { type: target, id: 'target-1' },
    title: 'Launch the beta',
    summary: 'Anyone can sign up',
    status,
    riskLevel: 'medium',
    createdAt: at,
    updatedAt: at
  })

  const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname

    if (request.method === 'POST') {
      sent.push({ path, body: await request.json() })

      if (path.endsWith('/approve')) {
        status = 'approved'

        return Response.json(proposal())
      }

      if (api.refusing) return Response.json({ message: 'Try later' }, { status: 409 })
      status = 'applied'

      return Response.json({ id: 'application-1', proposalId: 'proposal-1', missionId: 'mission-1' })
    }

    if (path === '/v1/proposals/proposal-1')
      return Response.json({
        proposal: proposal(),
        revisions: [
          {
            id: 'revision-1',
            proposalId: 'proposal-1',
            revisionNumber: 1,
            payload: {},
            renderedDiff: { format: 'summary', title: 'Launch', summary: 'Launch', sections: [], refs: [] },
            createdAt: at
          }
        ],
        comments: [],
        checks: []
      })

    return Response.json({ items: [] })
  }

  return Object.assign(api, { respond })
}

const mount = async (api: ReturnType<typeof proposalApi>) => {
  const wrapper = await mountSuspended(InboxProposal, {
    props: { workspaceId: 'ws-1', userId: 'user-1', proposalId: 'proposal-1' },
    attachTo: document.body,
    global: {
      provide: {
        // SAFETY: an InjectionKey is the symbol Vue provides the value under.
        [registryKey as symbol]: AtomRegistry.make({
          initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', api.respond))]]
        })
      }
    }
  })

  await flushPromises()

  const button = (label: string) => wrapper.findAll('button').find(item => item.text() === label)

  const approve = async () => {
    await button('Approve')?.trigger('click')
    await flushPromises()
  }

  return { wrapper, button, approve }
}

const body = { revisionId: 'revision-1' }

afterEach(() => {
  document.body.innerHTML = ''
})

enableAutoUnmount(afterEach)

describe('a Proposal in the Inbox', () => {
  test('approving a mission Proposal also applies it, which creates its Mission', async () => {
    const api = proposalApi('mission')
    const { wrapper, approve } = await mount(api)

    await approve()

    expect(api.sent).toEqual([
      { path: '/v1/proposals/proposal-1/approve', body },
      { path: '/v1/proposals/proposal-1/apply', body }
    ])
    expect(wrapper.text()).toContain('This Proposal is decided.')
  })

  test('says a mission Proposal has no Mission yet when applying it fails, and finishes it when approved again', async () => {
    const api = proposalApi('mission')
    api.refusing = true
    const { wrapper, button, approve } = await mount(api)

    await approve()

    expect(wrapper.get('[role="alert"]').text()).toContain('Approved, but it has no Mission yet')
    expect(button('Reject')).toBeUndefined()

    api.refusing = false
    api.sent.length = 0
    await approve()

    expect(api.sent).toEqual([{ path: '/v1/proposals/proposal-1/apply', body }])
    expect(wrapper.text()).toContain('This Proposal is decided.')
  })

  test('approving a Proposal of another kind only approves it', async () => {
    const api = proposalApi('memory')
    const { approve } = await mount(api)

    await approve()

    expect(api.sent).toEqual([{ path: '/v1/proposals/proposal-1/approve', body }])
  })
})
