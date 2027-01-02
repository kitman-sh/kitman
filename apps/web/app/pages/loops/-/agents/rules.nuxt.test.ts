import { AtomRegistry, registryKey } from '@effect/atom-vue'
import {
  AgentRuleCreate,
  AgentRuleReorder,
  AgentRuleRestore,
  AgentRuleUpdate,
  type AgentRule,
  type AgentRuleHistory,
  type AgentRuleRevision,
  type ModelProfile,
  type ProgramAgentList,
  type ProgramLoopList,
  type ResolvedProgramAgent
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { DOMWrapper, flushPromises } from '@vue/test-utils'
import * as Schema from 'effect/Schema'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import AgentPage from './[agentId].vue'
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

const team = {
  id: 'team-1',
  key: 'KIT',
  name: 'Kitman',
  visibility: 'workspace' as const,
  memberCount: 1,
  isMember: true,
  openTaskCount: 0
}

const opusProfile: ModelProfile = {
  id: 'prof-opus',
  owner: { workspaceId: 'ws-1' },
  name: 'opus',
  harness: 'claude',
  model: 'claude-opus-4-6',
  effort: 'high',
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2026-12-30T12:00:00.000Z'
}

const sonnetProfile: ModelProfile = {
  id: 'prof-sonnet',
  owner: { workspaceId: 'ws-1' },
  name: 'sonnet',
  harness: 'claude',
  model: 'claude-sonnet-4',
  effort: 'medium',
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2026-12-30T12:00:00.000Z'
}

const makeRule = (overrides: Partial<AgentRule> = {}): AgentRule => ({
  id: 'rule-1',
  owner: { workspaceId: 'ws-1' },
  match: { agent: 'reviewer' },
  set: { candidates: ['opus'] },
  position: 0,
  revision: 1,
  flags: [],
  createdBy: 'user-ada',
  createdAt: '2026-12-31T10:00:00.000Z',
  ...overrides
})

const programAgents: ProgramAgentList = {
  items: [
    {
      id: 'reviewer',
      layer: 'workspace',
      kit: 'software',
      harness: 'claude',
      model: 'claude-sonnet-4',
      effort: 'medium'
    },
    { id: 'coder', layer: 'workspace', kit: 'software', harness: 'codex', model: 'gpt-5', effort: 'medium' }
  ]
}

const programLoops: ProgramLoopList = {
  items: [
    {
      id: 'build',
      title: 'Build',
      layer: 'workspace',
      digest: 'digest-build',
      offers: [],
      schedules: [],
      publishedAt: '2026-11-01T00:00:00.000Z',
      kit: 'software',
      agents: { reviewer: 'reviewer', coder: 'coder' }
    }
  ]
}

type RecordedRequest = {
  readonly method: string
  readonly url: URL
  readonly body: unknown
}

const decodeCreate = Schema.decodeUnknownSync(AgentRuleCreate)

const decodeUpdate = Schema.decodeUnknownSync(AgentRuleUpdate)

const decodeReorder = Schema.decodeUnknownSync(AgentRuleReorder)

const decodeRestore = Schema.decodeUnknownSync(AgentRuleRestore)

afterEach(() => {
  authRole.value = 'admin'
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 60))
  await flushPromises()
}

const makeRegistry = () => {
  const teamsFetch = async () => Response.json({ items: [team] })

  return AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', teamsFetch))]]
  })
}

const buildBackend = (initialRules: AgentRule[], profiles: ModelProfile[] = [opusProfile, sonnetProfile]) => {
  let rules = [...initialRules]
  const requests: RecordedRequest[] = []
  const histories = new Map<string, AgentRuleRevision[]>()

  for (const rule of rules) {
    histories.set(rule.id, [
      {
        id: `rev-${rule.id}-1`,
        ruleId: rule.id,
        owner: rule.owner,
        revision: 1,
        action: 'created',
        match: rule.match,
        set: rule.set,
        position: rule.position,
        createdBy: rule.createdBy,
        createdAt: rule.createdAt
      }
    ])
  }

  const resolveReviewer = (): ResolvedProgramAgent => {
    const matching = rules.filter(rule => {
      const target = rule.match.agent

      if (target === undefined) return true

      return Array.isArray(target) ? target.includes('reviewer') : target === 'reviewer'
    })

    const lastCandidateRule = matching.filter(rule => rule.set.candidates && rule.set.candidates.length > 0).at(-1)

    if (!lastCandidateRule) {
      return {
        id: 'reviewer',
        layer: 'workspace',
        kit: 'software',
        harness: 'claude',
        model: 'claude-sonnet-4',
        effort: 'medium',
        sources: {
          harness: { kind: 'layer', layer: 'workspace' },
          model: { kind: 'layer', layer: 'workspace' },
          effort: { kind: 'layer', layer: 'workspace' }
        }
      }
    }

    const first = lastCandidateRule.set.candidates?.[0]
    const profile = RuntimeType.isString(first) ? profiles.find(item => item.name === first) : undefined
    const inline = first !== undefined && !RuntimeType.isString(first) ? first : undefined

    const source = profile
      ? {
          kind: 'profile' as const,
          name: profile.name,
          profileId: profile.id,
          revision: profile.revision,
          owner: profile.owner,
          ruleId: lastCandidateRule.id,
          ruleRevision: lastCandidateRule.revision,
          ruleOwner: lastCandidateRule.owner
        }
      : {
          kind: 'agent_rule' as const,
          ruleId: lastCandidateRule.id,
          revision: lastCandidateRule.revision,
          owner: lastCandidateRule.owner
        }

    return {
      id: 'reviewer',
      layer: 'workspace',
      kit: 'software',
      harness: profile?.harness ?? inline?.harness ?? 'claude',
      model: profile?.model ?? inline?.model,
      effort: profile?.effort ?? inline?.effort ?? 'medium',
      rules: [
        {
          ruleId: lastCandidateRule.id,
          revision: lastCandidateRule.revision,
          owner: lastCandidateRule.owner,
          fields: ['candidates']
        }
      ],
      sources: {
        harness: source,
        model: source,
        effort: source
      }
    }
  }

  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = input instanceof Request ? input.url : String(input)
    const url = new URL(rawUrl, 'http://api.test')
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()

    const bodyText = RuntimeType.isString(init?.body)
      ? init.body
      : input instanceof Request && method !== 'GET' && method !== 'HEAD'
        ? await input.clone().text()
        : ''

    const body = bodyText ? JSON.parse(bodyText) : undefined

    requests.push({ method, url, body })

    if (url.pathname === '/v1/workspaces/ws-1/agent-rules' && method === 'GET')
      return Response.json({ workspaceId: 'ws-1', items: rules })

    if (url.pathname === '/v1/workspaces/ws-1/agent-rules' && method === 'POST') {
      const payload = decodeCreate(body)

      const candidates = payload.set.candidates?.map(candidate =>
        RuntimeType.isString(candidate)
          ? candidate
          : {
              harness: 'claude' as const,
              ...(candidate.model === undefined ? undefined : { model: candidate.model }),
              ...(candidate.effort === undefined ? undefined : { effort: candidate.effort })
            }
      )

      const created: AgentRule = makeRule({
        id: 'rule-created',
        match: payload.match,
        set: {
          ...(candidates === undefined ? undefined : { candidates }),
          ...(payload.set.effort === undefined ? undefined : { effort: payload.set.effort }),
          ...(payload.set.skills === undefined ? undefined : { skills: payload.set.skills }),
          ...(payload.set.instructions === undefined ? undefined : { instructions: payload.set.instructions })
        },
        position: rules.length,
        revision: 1
      })

      rules = [...rules, created]
      histories.set(created.id, [
        {
          id: `rev-${created.id}-1`,
          ruleId: created.id,
          owner: created.owner,
          revision: 1,
          action: 'created',
          match: created.match,
          set: created.set,
          position: created.position,
          createdBy: created.createdBy,
          createdAt: created.createdAt
        }
      ])

      return Response.json(created)
    }

    const patchMatch = /^\/v1\/workspaces\/ws-1\/agent-rules\/([^/]+)$/.exec(url.pathname)

    if (patchMatch && method === 'PATCH') {
      const ruleId = decodeURIComponent(patchMatch[1] ?? '')
      const payload = decodeUpdate(body)
      const current = rules.find(rule => rule.id === ruleId)

      if (!current) return Response.json({ error: { message: 'Rule missing' } }, { status: 404 })

      const patchSet = payload.set

      const nextSet: AgentRule['set'] =
        patchSet === undefined
          ? current.set
          : {
              ...(patchSet.candidates === null || patchSet.candidates === undefined
                ? undefined
                : {
                    candidates: patchSet.candidates.map(candidate =>
                      RuntimeType.isString(candidate)
                        ? candidate
                        : {
                            harness: 'claude' as const,
                            ...(candidate.model === undefined ? undefined : { model: candidate.model }),
                            ...(candidate.effort === undefined ? undefined : { effort: candidate.effort })
                          }
                    )
                  }),
              ...(patchSet.effort === null || patchSet.effort === undefined ? undefined : { effort: patchSet.effort }),
              ...(patchSet.skills === null || patchSet.skills === undefined ? undefined : { skills: patchSet.skills }),
              ...(patchSet.instructions === null || patchSet.instructions === undefined
                ? undefined
                : { instructions: patchSet.instructions })
            }

      const updated: AgentRule = {
        ...current,
        match: payload.match ?? current.match,
        set: nextSet,
        revision: current.revision + 1
      }

      rules = rules.map(rule => (rule.id === ruleId ? updated : rule))

      return Response.json(updated)
    }

    if (url.pathname === '/v1/workspaces/ws-1/agent-rules/reorder' && method === 'POST') {
      const payload = decodeReorder(body)
      const byId = new Map(rules.map(rule => [rule.id, rule]))

      rules = payload.ruleIds.flatMap((id, position) => {
        const found = byId.get(id)

        return found ? [{ ...found, position, revision: found.revision + 1 }] : []
      })

      return Response.json({ workspaceId: 'ws-1', items: rules })
    }

    const historyMatch = /^\/v1\/workspaces\/ws-1\/agent-rules\/([^/]+)\/history$/.exec(url.pathname)

    if (historyMatch && method === 'GET') {
      const ruleId = decodeURIComponent(historyMatch[1] ?? '')

      const history: AgentRuleHistory = {
        ruleId,
        owner: { workspaceId: 'ws-1' },
        deleted: !rules.some(rule => rule.id === ruleId),
        items: histories.get(ruleId) ?? []
      }

      return Response.json(history)
    }

    const restoreMatch = /^\/v1\/workspaces\/ws-1\/agent-rules\/([^/]+)\/restore$/.exec(url.pathname)

    if (restoreMatch && method === 'POST') {
      const ruleId = decodeURIComponent(restoreMatch[1] ?? '')
      const payload = decodeRestore(body)
      const rev = (histories.get(ruleId) ?? []).find(item => item.revision === payload.revision)
      const current = rules.find(rule => rule.id === ruleId)

      if (!rev) return Response.json({ error: { message: 'Revision missing' } }, { status: 404 })

      const restored: AgentRule = makeRule({
        id: ruleId,
        match: rev.match,
        set: rev.set,
        position: rev.position,
        revision: (current?.revision ?? rev.revision) + 1
      })

      rules = current ? rules.map(rule => (rule.id === ruleId ? restored : rule)) : [...rules, restored]

      return Response.json(restored)
    }

    const deleteMatch = /^\/v1\/workspaces\/ws-1\/agent-rules\/([^/]+)$/.exec(url.pathname)

    if (deleteMatch && method === 'DELETE') {
      const ruleId = decodeURIComponent(deleteMatch[1] ?? '')
      rules = rules.filter(rule => rule.id !== ruleId)

      return Response.json({
        id: ruleId,
        owner: { workspaceId: 'ws-1' },
        revision: 2,
        deleted: true,
        createdBy: 'user-ada',
        createdAt: '2026-12-31T12:00:00.000Z'
      })
    }

    if (url.pathname === '/v1/workspaces/ws-1/model-profiles' && method === 'GET')
      return Response.json({ workspaceId: 'ws-1', items: profiles })

    if (url.pathname === '/v1/workspaces/ws-1/classifiers' && method === 'GET')
      return Response.json({ workspaceId: 'ws-1', items: [] })

    if (url.pathname === '/v1/workspaces/ws-1/program-agents' && method === 'GET') return Response.json(programAgents)

    if (url.pathname === '/v1/workspaces/ws-1/program-loops' && method === 'GET') return Response.json(programLoops)

    if (url.pathname === '/v1/workspaces/ws-1/agents/resolved' && method === 'GET')
      return Response.json(resolveReviewer())

    return Response.json({ error: { message: `Unhandled ${method} ${url.pathname}` } }, { status: 404 })
  })

  return { requests, getRules: () => rules, histories }
}

const findBodyButton = (label: string) =>
  Array.from(document.body.querySelectorAll('button')).find(button => button.textContent?.trim() === label)

describe('Agent Rules tab on the Agents pages', () => {
  test('AC1: creating an unconditional rule for reviewer with a Profile updates the reviewer overview source', async () => {
    const { requests } = buildBackend([])
    const registry = makeRegistry()

    const listWrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    const newRuleBtn = listWrapper.findAll('button').find(button => button.text().includes('New rule'))
    expect(newRuleBtn).toBeDefined()
    await newRuleBtn?.trigger('click')
    await settle()

    const body = new DOMWrapper(document.body)
    await body.get('input[aria-label="Agents"]').setValue('reviewer')

    const addProfileBtn = findBodyButton('Add profile')
    expect(addProfileBtn).toBeDefined()
    addProfileBtn?.click()
    await settle()

    const profileSelect = body.get<HTMLSelectElement>('select[aria-label="Candidate 1 profile"]')
    expect(profileSelect.findAll('option').map(option => option.attributes('value'))).toContain('opus')
    await profileSelect.setValue('opus')

    const createBtn = findBodyButton('Create rule')
    expect(createBtn).toBeDefined()
    createBtn?.click()
    await settle()

    const created = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/agent-rules'
    )

    expect(created?.body).toEqual({
      match: { agent: 'reviewer' },
      set: { candidates: ['opus'] }
    })

    // Opening reviewer overview now resolves through the newly created rule.
    const detailWrapper = await mountSuspended(AgentPage, {
      route: '/loops/-/agents/reviewer',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    const facts = detailWrapper.get('dl.kitman-loop-facts').text()
    expect(facts).toContain('claude-opus-4-6')
    expect(facts).toContain('profile opus@r1 (rule rule-created)')
  })

  test('AC2: dragging to reorder two rules calls agentRules.reorder, and restoring from history calls agentRules.restore', async () => {
    const r1 = makeRule({
      id: 'rule-a',
      match: { agent: 'reviewer' },
      set: { candidates: ['opus'] },
      position: 0,
      revision: 2
    })

    const r2 = makeRule({ id: 'rule-b', match: { agent: 'coder' }, set: { effort: 'high' }, position: 1, revision: 1 })
    const { requests, histories } = buildBackend([r1, r2])

    histories.set('rule-a', [
      {
        id: 'rev-a-1',
        ruleId: 'rule-a',
        owner: { workspaceId: 'ws-1' },
        revision: 1,
        action: 'created',
        match: { agent: 'reviewer' },
        set: { candidates: ['sonnet'] },
        position: 0,
        createdBy: 'ada',
        createdAt: '2026-12-30T10:00:00.000Z'
      },
      {
        id: 'rev-a-2',
        ruleId: 'rule-a',
        owner: { workspaceId: 'ws-1' },
        revision: 2,
        action: 'updated',
        match: { agent: 'reviewer' },
        set: { candidates: ['opus'] },
        position: 0,
        createdBy: 'grace',
        createdAt: '2026-12-31T10:00:00.000Z'
      }
    ])

    const registry = makeRegistry()

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    const rows = wrapper.findAll('article[data-rule-id]')
    expect(rows.map(row => row.attributes('data-rule-id'))).toEqual(['rule-a', 'rule-b'])

    // Drag rule-b onto rule-a.
    await rows[1]?.trigger('dragstart')
    await rows[0]?.trigger('dragover')
    await rows[0]?.trigger('drop')
    await settle()

    expect(wrapper.findAll('article[data-rule-id]').map(row => row.attributes('data-rule-id'))).toEqual([
      'rule-b',
      'rule-a'
    ])

    const saveOrderBtn = wrapper.findAll('button').find(button => button.text().includes('Save order'))
    expect(saveOrderBtn).toBeDefined()
    await saveOrderBtn?.trigger('click')
    await settle()

    const reorderReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/agent-rules/reorder'
    )

    expect(reorderReq?.body).toEqual({ ruleIds: ['rule-b', 'rule-a'] })

    // Open history dialog for rule-a and restore revision 1.
    const ruleARow = wrapper.get('article[data-rule-id="rule-a"]')
    const historyBtn = ruleARow.findAll('button').find(button => button.text().includes('History'))
    expect(historyBtn).toBeDefined()
    await historyBtn?.trigger('click')
    await settle()

    const bodyText = document.body.textContent ?? ''
    expect(bodyText).toContain('by ada')
    expect(bodyText).toContain('by grace')
    expect(bodyText).toContain('profile:sonnet')
    expect(bodyText).toContain('profile:opus')

    const restoreBtn = findBodyButton('Restore r1')
    expect(restoreBtn).toBeDefined()
    restoreBtn?.click()
    await settle()

    const restoreReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/agent-rules/rule-a/restore'
    )

    expect(restoreReq?.body).toEqual({ revision: 1 })
  })

  test('AC3: flagged rule displays its reason and a reader without edit permission sees no edit controls', async () => {
    authRole.value = 'member'

    const flagged = makeRule({
      id: 'rule-flagged',
      match: { agent: 'retired-agent' },
      set: { skills: { add: ['removed-skill'] } },
      position: 0,
      flags: [
        { kind: 'agent_missing', name: 'retired-agent', since: '2026-12-31T08:00:00.000Z' },
        { kind: 'skill_missing', name: 'removed-skill', since: '2026-12-31T08:00:00.000Z' }
      ]
    })

    const second = makeRule({
      id: 'rule-second',
      match: { agent: 'coder' },
      set: { effort: 'high' },
      position: 1,
      revision: 2
    })

    const { histories } = buildBackend([flagged, second])

    histories.set('rule-second', [
      {
        id: 'rev-second-1',
        ruleId: 'rule-second',
        owner: { workspaceId: 'ws-1' },
        revision: 1,
        action: 'created',
        match: { agent: 'coder' },
        set: { effort: 'low' },
        position: 1,
        createdBy: 'ada',
        createdAt: '2026-12-30T10:00:00.000Z'
      },
      {
        id: 'rev-second-2',
        ruleId: 'rule-second',
        owner: { workspaceId: 'ws-1' },
        revision: 2,
        action: 'updated',
        match: { agent: 'coder' },
        set: { effort: 'high' },
        position: 1,
        createdBy: 'grace',
        createdAt: '2026-12-31T10:00:00.000Z'
      }
    ])

    const registry = makeRegistry()

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    const text = wrapper.text()
    expect(text).toContain('agent_missing: retired-agent')
    expect(text).toContain('Agent "retired-agent" is not provided by any Kit in this scope.')
    expect(text).toContain('skill_missing: removed-skill')
    expect(text).toContain('Skill "removed-skill" is not provided by any Kit in this scope.')

    // Reader without permission sees no edit or reorder controls anywhere on the page.
    const buttonLabels = wrapper.findAll('button').map(button => button.text().trim())
    expect(buttonLabels).not.toContain('New rule')
    expect(buttonLabels).not.toContain('Edit')
    expect(buttonLabels).not.toContain('Delete')
    expect(buttonLabels).not.toContain('Save order')
    expect(wrapper.find('button[aria-label="Move rule rule-flagged down"]').exists()).toBe(false)
    expect(wrapper.find('button[aria-label="Move rule rule-second up"]').exists()).toBe(false)
    expect(wrapper.find('[data-drag-handle]').exists()).toBe(false)
    expect(wrapper.get('article[data-rule-id="rule-flagged"]').attributes('draggable')).toBe('false')
    expect(wrapper.get('article[data-rule-id="rule-second"]').attributes('draggable')).toBe('false')

    // History modal hides Restore for read-only users even when older revisions exist.
    const secondRow = wrapper.get('article[data-rule-id="rule-second"]')
    const historyBtn = secondRow.findAll('button').find(button => button.text().includes('History'))
    expect(historyBtn).toBeDefined()
    await historyBtn?.trigger('click')
    await settle()

    expect(document.body.textContent ?? '').toContain('by ada')
    expect(findBodyButton('Restore r1')).toBeUndefined()
  })

  test('read-only empty state does not instruct creating a rule', async () => {
    authRole.value = 'member'
    buildBackend([])
    const registry = makeRegistry()

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    expect(wrapper.text()).toContain('No Agent Rules yet')
    expect(wrapper.text()).not.toContain('Create a rule')
    expect(wrapper.text()).toContain('No rules apply at this scope.')
  })

  test('edits and updates an existing rule via PATCH', async () => {
    const existing = makeRule({ id: 'rule-edit', match: { agent: 'reviewer' }, set: { candidates: ['opus'] } })
    const { requests } = buildBackend([existing])
    const registry = makeRegistry()

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    const row = wrapper.get('article[data-rule-id="rule-edit"]')
    const editBtn = row.findAll('button').find(button => button.text().trim() === 'Edit')
    expect(editBtn).toBeDefined()
    await editBtn?.trigger('click')
    await settle()

    const body = new DOMWrapper(document.body)
    await body.get('select[aria-label="Effort"]').setValue('low')

    const saveBtn = findBodyButton('Save rule')
    expect(saveBtn).toBeDefined()
    saveBtn?.click()
    await settle()

    const patchReq = requests.find(
      req => req.method === 'PATCH' && req.url.pathname === '/v1/workspaces/ws-1/agent-rules/rule-edit'
    )

    expect(patchReq?.body).toEqual({
      match: { agent: 'reviewer' },
      set: {
        candidates: ['opus'],
        effort: 'low',
        skills: null,
        instructions: null
      }
    })
    expect(wrapper.text()).toContain('Updated rule rule-edit (r2).')
  })

  test('preserves unsaved rule order across background refetches and disables move controls while saving order', async () => {
    const r1 = makeRule({ id: 'rule-a', match: { agent: 'reviewer' }, position: 0, revision: 1 })
    const r2 = makeRule({ id: 'rule-b', match: { agent: 'coder' }, position: 1, revision: 1 })
    let rules = [r1, r2]
    let resolveReorder: ((response: Response) => void) | undefined

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = input instanceof Request ? input.url : String(input)
      const url = new URL(rawUrl, 'http://api.test')
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()

      if (url.pathname === '/v1/workspaces/ws-1/agent-rules' && method === 'GET')
        return Response.json({ workspaceId: 'ws-1', items: rules })

      if (url.pathname === '/v1/workspaces/ws-1/agent-rules/reorder' && method === 'POST') {
        return new Promise<Response>(resolve => {
          resolveReorder = resolve
        })
      }

      if (url.pathname === '/v1/workspaces/ws-1/model-profiles')
        return Response.json({ workspaceId: 'ws-1', items: [opusProfile] })

      if (url.pathname === '/v1/workspaces/ws-1/program-agents') return Response.json(programAgents)

      if (url.pathname === '/v1/workspaces/ws-1/program-loops') return Response.json(programLoops)

      return Response.json({ error: { message: `Unhandled ${method} ${url.pathname}` } }, { status: 404 })
    })

    const registry = makeRegistry()

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    // Reorder locally so rule-b is first.
    await wrapper.get('button[aria-label="Move rule rule-a down"]').trigger('click')
    await settle()

    expect(wrapper.findAll('article[data-rule-id]').map(row => row.attributes('data-rule-id'))).toEqual([
      'rule-b',
      'rule-a'
    ])

    // Background refetch returns a fresh array still in server order ([rule-a, rule-b]).
    rules = [{ ...r1, revision: 2 }, { ...r2 }]
    await useNuxtApp().vueApp.runWithContext(() =>
      useQueryClient().invalidateQueries({ queryKey: ['kitman', 'agent-rules', 'ws-1'] })
    )
    await settle()

    // Unsaved draft order must be preserved.
    expect(wrapper.findAll('article[data-rule-id]').map(row => row.attributes('data-rule-id'))).toEqual([
      'rule-b',
      'rule-a'
    ])

    // Start saving order: move buttons and drag must be disabled while in flight.
    const saveOrderBtn = wrapper.findAll('button').find(button => button.text().includes('Save order'))
    await saveOrderBtn?.trigger('click')
    await flushPromises()

    expect(wrapper.get('button[aria-label="Move rule rule-b down"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('button[aria-label="Move rule rule-a up"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('article[data-rule-id="rule-b"]').attributes('draggable')).toBe('false')

    rules = [
      { ...r2, position: 0, revision: 2 },
      { ...r1, position: 1, revision: 3 }
    ]
    resolveReorder?.(Response.json({ workspaceId: 'ws-1', items: rules }))
    await settle()

    expect(wrapper.text()).toContain('Saved rule order.')
  })

  test('ignores stale editor save when modal is closed and reopened for another rule', async () => {
    const r1 = makeRule({ id: 'rule-a', match: { agent: 'reviewer' }, set: { candidates: ['opus'] }, position: 0 })
    const r2 = makeRule({ id: 'rule-b', match: { agent: 'coder' }, set: { effort: 'high' }, position: 1 })
    let resolvePatchA: ((response: Response) => void) | undefined
    let listFetches = 0

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = input instanceof Request ? input.url : String(input)
      const url = new URL(rawUrl, 'http://api.test')
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()

      if (url.pathname === '/v1/workspaces/ws-1/agent-rules' && method === 'GET') {
        listFetches += 1

        return Response.json({ workspaceId: 'ws-1', items: [r1, r2] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agent-rules/rule-a' && method === 'PATCH') {
        return new Promise<Response>(resolve => {
          resolvePatchA = resolve
        })
      }

      if (url.pathname === '/v1/workspaces/ws-1/model-profiles')
        return Response.json({ workspaceId: 'ws-1', items: [opusProfile] })

      if (url.pathname === '/v1/workspaces/ws-1/program-agents') return Response.json(programAgents)

      if (url.pathname === '/v1/workspaces/ws-1/program-loops') return Response.json(programLoops)

      return Response.json({ error: { message: `Unhandled ${method} ${url.pathname}` } }, { status: 404 })
    })

    const registry = makeRegistry()

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    // Open rule-a and start saving.
    const rowA = wrapper.get('article[data-rule-id="rule-a"]')
    await rowA
      .findAll('button')
      .find(button => button.text().trim() === 'Edit')
      ?.trigger('click')
    await settle()

    findBodyButton('Save rule')?.click()
    await flushPromises()

    // Switch to closing modal and reopening rule-b while rule-a's PATCH is still pending.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await settle()

    const rowB = wrapper.get('article[data-rule-id="rule-b"]')
    await rowB
      .findAll('button')
      .find(button => button.text().trim() === 'Edit')
      ?.trigger('click')
    await settle()

    const fetchesBeforeResolve = listFetches
    resolvePatchA?.(Response.json({ ...r1, revision: 2 }))
    await settle()

    // Modal for rule-b stays open and Save rule is NOT in saving/disabled state,
    // while the submitted target's cache was invalidated in the background.
    expect(document.body.textContent ?? '').toContain('Edit Agent Rule')
    const body = new DOMWrapper(document.body)
    expect(body.get<HTMLInputElement>('input[aria-label="Agents"]').element.value).toBe('coder')
    expect(findBodyButton('Save rule')?.disabled).toBe(false)
    expect(listFetches).toBeGreaterThan(fetchesBeforeResolve)
  })

  test('confirms before deleting a rule via CommonConfirmAction', async () => {
    const r1 = makeRule({ id: 'rule-del' })
    const { requests } = buildBackend([r1])
    const registry = makeRegistry()

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    const row = wrapper.get('article[data-rule-id="rule-del"]')
    const deleteTrigger = row.findAll('button').find(button => button.text().includes('Delete'))
    await deleteTrigger?.trigger('click')
    await settle()

    // Not deleted yet until confirmed.
    expect(requests.filter(req => req.method === 'DELETE')).toHaveLength(0)

    const confirmBtn = row.findAll('button').find(button => button.text().trim() === 'Delete')
    await confirmBtn?.trigger('click')
    await settle()

    const deleteReq = requests.find(
      req => req.method === 'DELETE' && req.url.pathname === '/v1/workspaces/ws-1/agent-rules/rule-del'
    )

    expect(deleteReq).toBeDefined()
    expect(wrapper.text()).toContain('Deleted rule rule-del')
  })
})
