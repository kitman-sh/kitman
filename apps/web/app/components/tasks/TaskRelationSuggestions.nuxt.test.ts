import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { SimilarMaxTextLength } from '@kitman/core/browser'
import type { RelationSuggestionList, SimilarResult } from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import TaskCreateModal from '~/components/tasks/TaskCreateModal.vue'
import TaskRelationSuggestions from '~/components/tasks/TaskRelationSuggestions.vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { buildCreateTaskSimilarText } from '~/utils/relation-suggestions'

const { toasts } = vi.hoisted(() => ({
  toasts: new Array<{ readonly title?: string; readonly description?: string }>()
}))

mockNuxtImport('useToast', () => () => ({ add: (toast: (typeof toasts)[number]) => void toasts.push(toast) }))

afterEach(() => {
  toasts.length = 0
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 12, minute)).toISOString()

const baseTask = {
  id: 'task-1',
  key: 'ENG-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'ENG', name: 'Engineering' },
  number: 1,
  title: 'Webhook retry storm',
  description: 'Fix retries on 502',
  acceptanceCriteria: [],
  state: { id: 's1', name: 'Backlog', category: 'backlog' as const, position: 0, color: '#94a3b8', agentPickup: false },
  projectedStatus: shownTaskStatus({ name: 'Backlog', category: 'backlog' }),
  priority: 'none' as const,
  creator: { type: 'human' as const, id: 'user-1' },
  origin: { kind: 'manual' as const },
  labels: [],
  type: { id: 'type-1', name: 'Bug', color: '#ef4444', outcome: 'bug' as const },
  sortKey: '0000000001',
  createdAt: at(0),
  updatedAt: at(0),
  revision: 1
}

const makeEnv = (handler: (method: string, url: URL) => Response | undefined) => {
  const calls: Array<{ readonly method: string; readonly path: string; readonly body: JsonValue | undefined }> = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    const body = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined

    calls.push({ method, path: url.pathname, body })

    return (
      handler(method, url) ??
      new Response(encodeJsonStringSync({ items: [] }), {
        headers: { 'content-type': 'application/json' }
      })
    )
  }

  vi.stubGlobal('fetch', fetchFake)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { calls, provide: { [registryKey as symbol]: registry } }
}

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 40))
  await flushPromises()
}

describe('buildCreateTaskSimilarText', () => {
  test('joins title and description and respects SimilarMaxTextLength', () => {
    expect(buildCreateTaskSimilarText('  Title  ', '  Body  ')).toBe('Title\n\nBody')
    expect(buildCreateTaskSimilarText('Only title', '   ')).toBe('Only title')

    const huge = buildCreateTaskSimilarText('A'.repeat(240), 'B'.repeat(SimilarMaxTextLength))

    expect(huge.length).toBe(SimilarMaxTextLength)
  })
})

describe('TaskRelationSuggestions', () => {
  test('lists candidates with verdict and reason and calls accept/dismiss endpoints', async () => {
    const suggestionList: RelationSuggestionList = {
      mode: 'lexical_only',
      lexicalReason: 'no_embedder',
      impressionId: 'imp-sug-1',
      items: [
        {
          candidateTaskId: 'task-2',
          candidate: {
            id: 'task-2',
            key: 'ENG-2',
            title: 'Retry loop on gateway 502',
            team: { id: 'team-1', key: 'ENG', name: 'Engineering' },
            stateCategory: 'backlog',
            stateName: 'Backlog',
            link: '/work/tasks/ENG-2'
          },
          source: 'run',
          runId: 'run-1',
          step: 'judge',
          verdict: 'duplicate_of',
          reason: 'Both describe unbounded 502 retries.',
          state: 'open',
          rank: 1
        }
      ]
    }

    const env = makeEnv((method, url) => {
      if (method === 'GET' && url.pathname.endsWith('/suggestions')) return Response.json(suggestionList)

      if (method === 'POST' && url.pathname.endsWith('/accept')) {
        return Response.json({
          suggestion: {
            id: 'rs-1',
            workspaceId: 'ws-1',
            taskId: 'task-1',
            candidateTaskId: 'task-2',
            source: 'run',
            runId: 'run-1',
            step: 'judge',
            verdict: 'duplicate_of',
            reason: 'Both describe unbounded 502 retries.',
            state: 'accepted',
            decidedBy: 'user-1',
            decidedAt: at(5),
            impressionId: 'imp-sug-1',
            createdAt: at(1),
            updatedAt: at(5)
          },
          relation: { id: 'rel-1', kind: 'duplicate', taskId: 'task-1', relatedTaskId: 'task-2' }
        })
      }

      if (method === 'POST' && url.pathname.endsWith('/dismiss')) {
        return Response.json({
          id: 'rs-1',
          workspaceId: 'ws-1',
          taskId: 'task-1',
          candidateTaskId: 'task-2',
          source: 'run',
          runId: 'run-1',
          step: 'judge',
          verdict: 'duplicate_of',
          reason: 'Both describe unbounded 502 retries.',
          state: 'dismissed',
          decidedBy: 'user-1',
          decidedAt: at(5),
          impressionId: 'imp-sug-1',
          createdAt: at(1),
          updatedAt: at(5)
        })
      }

      return undefined
    })

    const wrapper = await mountSuspended(TaskRelationSuggestions, {
      props: { workspaceId: 'ws-1', task: baseTask },
      global: { provide: env.provide }
    })

    await settle()

    expect(wrapper.text()).toContain('Possibly the same work')
    expect(wrapper.text()).toContain('ENG-2')
    expect(wrapper.text()).toContain('Retry loop on gateway 502')
    expect(wrapper.text()).toContain('Possible duplicate')
    expect(wrapper.text()).toContain('Both describe unbounded 502 retries.')

    const buttons = wrapper.findAll('button')
    const dupButton = buttons.find(btn => btn.text().includes('Mark duplicate of'))
    const relatedButton = buttons.find(btn => btn.text().includes('Mark related'))
    const dismissButton = buttons.find(btn => btn.text().includes('Not the same'))

    expect(dupButton).toBeDefined()
    expect(relatedButton).toBeDefined()
    expect(dismissButton).toBeDefined()

    await dupButton?.trigger('click')
    await settle()

    const acceptCall = env.calls.find(call => call.path.endsWith('/accept'))

    expect(acceptCall?.method).toBe('POST')
    expect(acceptCall?.body).toEqual({ kind: 'duplicate', impressionId: 'imp-sug-1' })

    await dismissButton?.trigger('click')
    await settle()

    const dismissCall = env.calls.find(call => call.path.endsWith('/dismiss'))

    expect(dismissCall?.method).toBe('POST')
    expect(dismissCall?.body).toEqual({ impressionId: 'imp-sug-1' })
  })
})

describe('TaskCreateModal duplicate candidates', () => {
  test('queries similar tasks in the selected Team scope before saving and displays matches', async () => {
    const similarResult: SimilarResult = {
      mode: 'lexical_only',
      lexicalReason: 'no_embedder',
      pageInfo: { limit: 5, hasNextPage: false },
      items: [
        {
          kind: 'task',
          id: 'task-9',
          title: 'Existing webhook retry fix',
          owner: { kind: 'team', teamId: 'team-1' },
          link: '/work/tasks/ENG-9',
          matchedBy: 'lexical',
          rank: 1
        }
      ]
    }

    const env = makeEnv((method, url) => {
      if (method === 'GET' && url.pathname.endsWith('/teams')) {
        return Response.json({
          items: [{ id: 'team-1', key: 'ENG', name: 'Engineering', isMember: true, triageEnabled: false }]
        })
      }

      if (method === 'GET' && url.pathname.endsWith('/teams/team-1')) {
        return Response.json({
          id: 'team-1',
          key: 'ENG',
          name: 'Engineering',
          states: [baseTask.state],
          members: [],
          nonMembers: []
        })
      }

      if (method === 'POST' && url.pathname.endsWith('/similar')) return Response.json(similarResult)

      return Response.json({ items: [] })
    })

    await mountSuspended(TaskCreateModal, {
      props: { workspaceId: 'ws-1', teamId: 'team-1', open: true },
      global: { provide: env.provide }
    })

    await settle()

    const titleInput = document.body.querySelector<HTMLInputElement>('input[name="task-title"]')
    const descInput = document.body.querySelector<HTMLTextAreaElement>('textarea[name="task-description"]')

    expect(titleInput).not.toBeNull()
    expect(descInput).not.toBeNull()

    if (titleInput !== null) {
      titleInput.value = 'Fix webhook retry'
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    }

    if (descInput !== null) {
      descInput.value = 'Gateway returns 502'
      descInput.dispatchEvent(new Event('input', { bubbles: true }))
    }

    // Wait past the 250ms debounce.
    await new Promise(resolve => setTimeout(resolve, 350))
    await settle()

    const similarCall = env.calls.find(call => call.path.endsWith('/similar'))

    expect(similarCall).toBeDefined()
    expect(similarCall?.body).toEqual({
      scope: { teamId: 'team-1' },
      to: { text: 'Fix webhook retry\n\nGateway returns 502' },
      kinds: ['task'],
      limit: 5,
      callSite: 'create_dialog'
    })
    expect(document.body.textContent).toContain('Possibly the same work')
    expect(document.body.textContent).toContain('Existing webhook retry fix')
  })
})
