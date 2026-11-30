import type { ChangeRequestReadiness } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import ChangeRequestApproval from './ChangeRequestApproval.vue'

mockNuxtImport('useSignedInPersonId', () => () => computed(() => 'user-1'))

const head = '562e173be03b8ff2efb05345d12df18815438a4b'

const changeRequest = {
  id: 'cr-1',
  workspaceId: 'ws-1',
  taskIds: [],
  repoBindingId: 'repo-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme/kitman',
  repositoryName: 'platform',
  providerRepositoryId: '1',
  url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/591',
  externalId: '591',
  title: 'Add Approve',
  sourceBranch: 'kitman/KIT-1',
  targetBranch: 'master',
  status: 'open',
  draft: false,
  providerMetadata: { headCommitSha: head },
  lastObservedAt: '2026-11-11T12:00:00.000Z',
  createdByActorType: 'agent',
  createdByActorId: 'run:build-1',
  createdAt: '2026-11-11T12:00:00.000Z',
  updatedAt: '2026-11-11T12:00:00.000Z'
}

const ready = { ready: true }

type Approval = NonNullable<ChangeRequestReadiness['approval']>

const readiness = (approval: Approval) => ({
  state: 'blocked',
  headCommitSha: head,
  observedAt: '2026-11-11T12:00:00.000Z',
  refreshDueAt: '2026-11-11T12:15:00.000Z',
  freshness: 'current',
  permissionState: 'ready',
  providerUrl: changeRequest.url,
  gates: {
    providerProtection: ready,
    providerChecks: ready,
    providerReview: ready,
    taskAcceptance: ready,
    verification: ready,
    independence: { ready: false, reason: 'An independent Kitman approval of the current head is required.' },
    authority: ready,
    capability: ready
  },
  reasons: [],
  delivery: 'gated',
  approval
})

const aiReview = {
  id: 'review-1',
  workspaceId: 'ws-1',
  changeRequestId: 'cr-1',
  reviewerActorType: 'agent',
  reviewerActorId: 'run:review-1',
  outcome: 'approved',
  headCommitSha: head,
  summary: 'Nothing blocks.',
  providerActionRefs: [],
  createdAt: '2026-11-11T12:00:00.000Z',
  updatedAt: '2026-11-11T12:00:00.000Z'
}

// Each test reads its own ChangeRequest, so none answers from another's cached queries.
const mountApproval = async (
  approval: Approval,
  changeRequestId = 'cr-1',
  awaited: {
    readonly head?: string
    readonly forgeHead?: string
    readonly readinessHead?: string
    /** Reviews stay unanswered until `answerHeld` is called. */
    readonly holdReviews?: boolean
  } = {}
) => {
  const posted: unknown[] = []
  const waiting: (() => void)[] = []
  let seenHead = head

  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString()

    if (init?.method === 'POST' && url.endsWith('/refresh')) {
      seenHead = awaited.forgeHead ?? seenHead

      return Response.json({ ...changeRequest, providerMetadata: { headCommitSha: seenHead } })
    }

    if (init?.method === 'POST') {
      posted.push({ url, body: await new Response(init.body).json() })

      if (awaited.holdReviews === true) await new Promise<void>(resolve => waiting.push(resolve))

      return Response.json({ ...aiReview, id: 'review-2', reviewerActorType: 'human', reviewerActorId: 'user-1' })
    }

    if (url.endsWith('/readiness'))
      return Response.json({ ...readiness(approval), headCommitSha: awaited.readinessHead ?? seenHead })

    if (url.includes('/reviews')) return Response.json({ items: [aiReview] })

    return Response.json({ ...changeRequest, providerMetadata: { headCommitSha: seenHead } })
  })

  const awaitedHead = ref(awaited.head)
  const exposed = ref<{ readonly requestChanges: () => Promise<void> }>()

  const wrapper = await mountSuspended(
    defineComponent(
      () => () =>
        h(ChangeRequestApproval, {
          ref: exposed,
          changeRequestId,
          workspaceId: 'ws-1',
          ...(awaitedHead.value === undefined ? undefined : { awaitedHead: awaitedHead.value })
        })
    )
  )

  await flushPromises()

  return { wrapper, posted, awaitedHead, exposed, answerHeld: () => waiting.splice(0).forEach(answer => answer()) }
}

const approveButton = (wrapper: Awaited<ReturnType<typeof mountApproval>>['wrapper']) =>
  wrapper.findAll('button').find(button => button.text().startsWith('Approve'))

const readForge = async (wrapper: Awaited<ReturnType<typeof mountApproval>>['wrapper']) => {
  await wrapper
    .findAll('button')
    .find(button => button.text() === 'Read the head from the forge')
    ?.trigger('click')
  await flushPromises()
}

afterEach(() => vi.unstubAllGlobals())

describe('ChangeRequestApproval', () => {
  test('approves the head it shows, beside the AI Review verdict and the readiness gates', async () => {
    const { wrapper, posted } = await mountApproval({ allowed: true })

    expect(wrapper.text()).toContain('562e173be03b')
    expect(wrapper.text()).toContain('Approved')
    expect(wrapper.text()).toContain('Nothing blocks.')
    expect(wrapper.get('[aria-label="Readiness gates"]').text()).toContain(
      'Independent Kitman approval · An independent Kitman approval of the current head is required.'
    )

    await approveButton(wrapper)?.trigger('click')
    await flushPromises()

    expect(posted).toEqual([
      {
        url: expect.stringMatching(/\/v1\/change-requests\/cr-1\/reviews$/),
        body: { outcome: 'approved', summary: 'Approved 562e173be03b in Kitman.', headCommitSha: head }
      }
    ])
    expect(wrapper.get('[role="status"]').text()).toContain('You approved 562e173be03b')
  })

  test('says a Run resumes only when it waits on the head approved', async () => {
    const { wrapper } = await mountApproval({ allowed: true }, 'cr-3', { head })

    await approveButton(wrapper)?.trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="status"]').text()).toBe(
      'You approved 562e173be03b. The Run waiting on its approval resumes now.'
    )
  })

  test("reads the forge before approving when Kitman's head lags the one the Run waits on", async () => {
    const pushed = 'a'.repeat(40)
    const { wrapper, posted } = await mountApproval({ allowed: true }, 'cr-4', { head: pushed, forgeHead: pushed })

    expect(wrapper.text()).toContain('The Run waits on')
    expect(approveButton(wrapper)?.attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('The Run waits on approval of aaaaaaaaaaaa, not 562e173be03b')

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Read the head from the forge')
      ?.trigger('click')
    await flushPromises()

    expect(approveButton(wrapper)?.text()).toBe('Approve aaaaaaaaaaaa')
    await approveButton(wrapper)?.trigger('click')
    await flushPromises()

    expect(posted).toEqual([expect.objectContaining({ body: expect.objectContaining({ headCommitSha: pushed }) })])
    expect(wrapper.get('[role="status"]').text()).toContain('The Run waiting on its approval resumes now.')
  })

  test('keeps Approve disabled until readiness reads the head the forge reported', async () => {
    const pushed = 'b'.repeat(40)

    const { wrapper, posted } = await mountApproval({ allowed: true }, 'cr-5', {
      head: pushed,
      forgeHead: pushed,
      readinessHead: head
    })

    await readForge(wrapper)

    expect(approveButton(wrapper)?.attributes('disabled')).toBeDefined()
    await approveButton(wrapper)?.trigger('click')
    await flushPromises()
    expect(posted).toEqual([])
  })

  test('checks the lag again when the Run waits on another head', async () => {
    const pushed = 'c'.repeat(40)

    const { wrapper, awaitedHead } = await mountApproval({ allowed: true }, 'cr-6', { head: pushed, forgeHead: pushed })

    await readForge(wrapper)
    expect(approveButton(wrapper)?.attributes('disabled')).toBeUndefined()

    awaitedHead.value = 'd'.repeat(40)
    await flushPromises()

    expect(approveButton(wrapper)?.attributes('disabled')).toBeDefined()
  })

  test('while an approval is recorded, Approve spins and Request changes says it waits for the approval', async () => {
    const { wrapper, answerHeld } = await mountApproval({ allowed: true }, 'cr-8', { holdReviews: true })

    const requestChanges = () => wrapper.findAll('button').find(button => button.text() === 'Request changes')

    expect(requestChanges()?.attributes('title')).toBeUndefined()

    await approveButton(wrapper)?.trigger('click')
    await flushPromises()

    expect(approveButton(wrapper)?.find('.animate-spin').exists()).toBe(true)
    expect(requestChanges()?.attributes('disabled')).toBeDefined()
    expect(requestChanges()?.find('.animate-spin').exists()).toBe(false)
    expect(requestChanges()?.attributes('title')).toBe('Wait for your approval to be recorded')
    expect(requestChanges()?.classes()).toContain('disabled:bg-muted')

    answerHeld()
    await flushPromises()
  })

  test('while a request for changes is recorded, it spins and Approve says it waits for it', async () => {
    const { wrapper, answerHeld } = await mountApproval({ allowed: true }, 'cr-9', { holdReviews: true })

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Request changes')
      ?.trigger('click')
    await flushPromises()

    const send = () => wrapper.get('button[type="submit"]')

    expect(send().attributes('title')).toBe('Say what should change first')

    await wrapper.get('textarea').setValue('Name the head it approves')

    expect(send().attributes('title')).toBeUndefined()

    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(send().find('.animate-spin').exists()).toBe(true)
    expect(approveButton(wrapper)?.attributes('disabled')).toBeDefined()
    expect(approveButton(wrapper)?.find('.animate-spin').exists()).toBe(false)
    expect(approveButton(wrapper)?.attributes('title')).toBe('Wait for your request for changes to be recorded')

    answerHeld()
    await flushPromises()
  })

  test('is disabled for the ChangeRequest’s own author, saying why', async () => {
    const { wrapper, posted } = await mountApproval(
      {
        allowed: false,
        reason: 'You cannot approve a ChangeRequest you opened',
        opened: true
      },
      'cr-2'
    )

    expect(approveButton(wrapper)?.attributes('disabled')).toBeDefined()
    expect(
      wrapper
        .findAll('button')
        .find(button => button.text() === 'Request changes')
        ?.attributes('disabled')
    ).toBeDefined()
    expect(wrapper.text()).toContain('You cannot approve a ChangeRequest you opened')

    await approveButton(wrapper)?.trigger('click')
    expect(posted).toEqual([])
  })

  test('opens no request for changes from the keyboard where its button is disabled', async () => {
    const { wrapper, exposed } = await mountApproval(
      { allowed: false, reason: 'You cannot approve a ChangeRequest you opened', opened: true },
      'cr-7'
    )

    await vi.waitFor(() =>
      expect(
        wrapper
          .findAll('button')
          .find(button => button.text() === 'Request changes')
          ?.attributes('disabled')
      ).toBeDefined()
    )

    await exposed.value?.requestChanges()
    await flushPromises()

    expect(exposed.value).toBeDefined()
    expect(wrapper.find('form').exists()).toBe(false)
  })
})
