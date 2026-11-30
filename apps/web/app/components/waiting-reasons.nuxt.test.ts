import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import type { Component } from 'vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import InboxProposal from './inbox/InboxProposal.vue'
import InitiativeCreateModal from './initiatives/InitiativeCreateModal.vue'
import ProjectCreateModal from './projects/ProjectCreateModal.vue'
import ProjectUpdateModal from './projects/ProjectUpdateModal.vue'
import NewRunDialog from './runs/NewRunDialog.vue'
import MyTasks from './tasks/MyTasks.vue'
import SavedViewTasks from './tasks/SavedViewTasks.vue'
import TaskMoveModal from './tasks/TaskMoveModal.vue'
import TeamCreateModal from './teams/TeamCreateModal.vue'
import TeamTriageRules from './teams/TeamTriageRules.vue'

const team = {
  id: 'team-1',
  key: 'KIT',
  name: 'Kitman',
  visibility: 'workspace' as const,
  memberCount: 1,
  isMember: true
}

type Answer = { readonly status?: number; readonly body: unknown } | 'hold'

/**
 * An API that answers each request with `answer`'s reply, or an empty list. A request it answers 'hold' stays unanswered
 * until `release` is called, which answers it with a refusal.
 */
const fakeApi = (answer: (method: string, path: string) => Answer | undefined = () => undefined) => {
  const held: (() => void)[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const reply = answer(request.method, new URL(request.url).pathname) ?? { body: { items: [] } }

    if (reply === 'hold')
      return new Promise<Response>(resolve =>
        held.push(() => resolve(Response.json({ error: { code: 'Conflict', message: 'Refused' } }, { status: 409 })))
      )

    return Promise.resolve(
      new Response(encodeJsonStringSync(RuntimeType.toJsonValue(reply.body)), { status: reply.status ?? 200 })
    )
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  return {
    release: () => held.splice(0).forEach(resolve => resolve()),
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  }
}

/** The props of the dialogs mounted here, besides `open`. */
type DialogProps = {
  readonly workspaceId: string
  readonly teamId?: string
  readonly loop?: string
  readonly projectId?: string
  readonly draft?: typeof projectDraft
  readonly task?: typeof teamTask
}

let mounted: { unmount: () => void } | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  document.body.innerHTML = ''
})

const mountOpen = async (component: Component, props: DialogProps, api = fakeApi()) => {
  mounted = await mountSuspended(component, {
    props: { open: true, ...props },
    attachTo: document.body,
    global: api.global
  })
  await flushPromises()

  return api
}

/** A button in the document, where a modal teleports its footer. */
const button = (label: string) => {
  const found = [...document.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === label)

  if (found === undefined) throw new Error(`No "${label}" button`)

  return found
}

/** What a button says on hover while it is disabled, or undefined while it can be pressed. */
const reason = (label: string) => (button(label).disabled ? (button(label).getAttribute('title') ?? '') : undefined)

const spins = (label: string) => button(label).querySelector('.animate-spin') !== null

const type = async (selector: string, text: string) => {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)

  if (field === null) throw new Error(`No ${selector}`)

  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
}

const submit = async (form: string) => {
  document.querySelector(`form#${form}`)?.dispatchEvent(new Event('submit', { cancelable: true }))
  await flushPromises()
}

/** Holds every write, so a dialog stays in the state its request puts it in. */
const holdWrites = () =>
  fakeApi((method, path) =>
    method !== 'GET' ? 'hold' : path.endsWith('/teams') ? { body: { items: [team] } } : undefined
  )

/** Names a new item in `modal` and sends it: what Cancel shows before, while and after the item is created. */
const cancelWhileCreating = async (modal: Component, field: string, form: string, create: string) => {
  const api = await mountOpen(modal, { workspaceId: 'ws-1' }, holdWrites())
  const before = reason('Cancel')

  await type(`input[name="${field}"]`, 'Grow self-serve revenue')
  await submit(form)

  const sending = {
    createSpins: spins(create),
    cancelSpins: spins('Cancel'),
    reason: reason('Cancel'),
    neutral: button('Cancel').classList.contains('disabled:text-dimmed')
  }

  api.release()
  await flushPromises()

  return { before, sending, after: reason('Cancel') }
}

/** What Cancel shows when it waits for the creation with `waiting`. */
const waitsWith = (waiting: string) => ({
  before: undefined,
  sending: { createSpins: true, cancelSpins: false, reason: waiting, neutral: true },
  after: undefined
})

describe('a dialog’s Cancel while its request is sent', () => {
  test('Cancel on New initiative says it waits for the creation, in the neutral disabled style', async () => {
    expect(
      await cancelWhileCreating(InitiativeCreateModal, 'initiative-name', 'create-initiative-form', 'Create initiative')
    ).toEqual(waitsWith('Wait until the initiative is created'))
  })

  test('Cancel on New project says it waits for the creation, in the neutral disabled style', async () => {
    expect(
      await cancelWhileCreating(ProjectCreateModal, 'project-name', 'create-project-form', 'Create project')
    ).toEqual(waitsWith('Wait until the Project is created'))
  })

  test('Cancel on Create Team says it waits for the creation, in the neutral disabled style', async () => {
    expect(await cancelWhileCreating(TeamCreateModal, 'team-name', 'create-team-form', 'Create Team')).toEqual(
      waitsWith('Wait until the Team is created')
    )
  })

  test('Cancel on New run says it waits for the Run to start', async () => {
    const api = await mountOpen(NewRunDialog, { workspaceId: 'ws-1', teamId: 'team-1', loop: 'build' }, holdWrites())

    expect(reason('Cancel')).toBeUndefined()

    await type('textarea[name="run-words"]', 'Fix the flaky test')
    await submit('new-run-form')

    expect(spins('Start run')).toBe(true)
    expect(reason('Cancel')).toBe('Wait until the Run starts')
    expect(button('Cancel').className).toContain('disabled:text-dimmed')

    api.release()
    await flushPromises()

    expect(reason('Cancel')).toBeUndefined()
  })
})

const projectDraft = {
  id: 'draft-1',
  health: 'at_risk',
  note: 'The release slipped a week',
  createdAt: '2026-11-01T12:00:00.000Z'
}

describe('Write update’s buttons while one request is sent', () => {
  test('Post asks for the update first', async () => {
    await mountOpen(ProjectUpdateModal, { workspaceId: 'ws-1', projectId: 'project-1' })

    expect(reason('Post update')).toBe('Write the update first')

    await type('textarea', 'Shipped the importer')

    expect(reason('Post update')).toBeUndefined()
  })

  test('while a draft is posted, Discard and Cancel say they wait for the post, in the neutral disabled style', async () => {
    await mountOpen(
      ProjectUpdateModal,
      { workspaceId: 'ws-1', projectId: 'project-1', draft: projectDraft },
      holdWrites()
    )

    expect(reason('Discard draft')).toBeUndefined()

    await submit('project-update-form')

    expect(spins('Post update')).toBe(true)
    expect(spins('Discard draft')).toBe(false)
    expect(reason('Discard draft')).toBe('Wait until the update is posted')
    expect(reason('Cancel')).toBe('Wait until the update is posted')

    const discard = button('Discard draft').className

    expect(discard).toContain('disabled:text-dimmed')
  })

  test('while a draft is discarded, Post and Cancel say they wait for the discard', async () => {
    await mountOpen(
      ProjectUpdateModal,
      { workspaceId: 'ws-1', projectId: 'project-1', draft: projectDraft },
      holdWrites()
    )

    button('Discard draft').click()
    await flushPromises()

    expect(spins('Discard draft')).toBe(true)
    expect(spins('Post update')).toBe(false)
    expect(reason('Post update')).toBe('Wait until the draft is discarded')
    expect(reason('Cancel')).toBe('Wait until the draft is discarded')
    expect(button('Post update').className).toContain('disabled:bg-muted')
  })
})

const taskState = {
  id: 'state-1',
  name: 'Todo',
  category: 'unstarted',
  position: 0,
  color: '#888888',
  agentPickup: false
}

const teamTask = {
  id: 'task-1',
  key: 'KIT-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'KIT', name: 'Kitman' },
  number: 1,
  title: 'Move me',
  acceptanceCriteria: [],
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2' },
  state: taskState,
  priority: 'none',
  creator: { type: 'human', id: 'ada' },
  origin: { kind: 'manual' },
  sortKey: 'a',
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  revision: 1
}

const otherTeam = { ...team, id: 'team-2', key: 'OPS', name: 'Operations' }

/** Chooses a Team in the open move dialog's Team menu. */
const chooseTeam = async (name: string) => {
  document.querySelector<HTMLElement>('[role="combobox"], button[aria-haspopup="listbox"]')?.click()
  await flushPromises()

  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(candidate =>
    candidate.textContent?.includes(name)
  )

  if (option === undefined) throw new Error(`No "${name}" option`)

  option.click()
  await flushPromises()
}

describe('Move says why it cannot be made yet', () => {
  const moveApi = (preview: Answer) =>
    fakeApi((method, path) =>
      path.endsWith('/teams')
        ? { body: { items: [team, otherTeam] } }
        : path.endsWith('/team-move')
          ? preview
          : undefined
    )

  test('it asks for a Team, then waits while the move is previewed', async () => {
    await mountOpen(TaskMoveModal, { workspaceId: 'ws-1', task: teamTask }, moveApi('hold'))

    expect(reason('Move')).toBe('Choose a Team first')

    await chooseTeam('Operations')

    expect(reason('Move')).toBe('Checking what the move changes')
  })

  test('once the preview failed it says the move cannot be made, not that it is checking', async () => {
    await mountOpen(
      TaskMoveModal,
      { workspaceId: 'ws-1', task: teamTask },
      moveApi({ status: 500, body: { error: { code: 'Internal', message: 'The preview failed' } } })
    )

    await chooseTeam('Operations')

    expect(reason('Move')).toBe('The move could not be previewed, so it cannot be made')
  })

  test('once the preview shows what changes, Move can be pressed', async () => {
    await mountOpen(
      TaskMoveModal,
      { workspaceId: 'ws-1', task: teamTask },
      moveApi({ body: { key: 'OPS-7', state: taskState, triage: false } })
    )

    await chooseTeam('Operations')

    expect(reason('Move')).toBeUndefined()
  })
})

type Global = ReturnType<typeof fakeApi>['global']

const screensWithNewTask: readonly (readonly [string, (global: Global) => Promise<{ unmount: () => void }>])[] = [
  [
    'My work',
    global =>
      mountSuspended(MyTasks, {
        props: { workspaceId: 'ws-1', userId: 'ada' },
        route: '/work',
        attachTo: document.body,
        global
      })
  ],
  [
    'a saved view',
    global =>
      mountSuspended(SavedViewTasks, {
        props: { workspaceId: 'ws-1', viewId: 'view-1' },
        route: '/work/views/view-1',
        attachTo: document.body,
        global
      })
  ]
]

describe.each(screensWithNewTask)('New task on %s says why it cannot open yet', (_, mountScreen) => {
  const mountMyTasks = async (teams: Answer) => {
    mounted = await mountScreen(fakeApi((method, path) => (path.endsWith('/teams') ? teams : undefined)).global)
    await flushPromises()
  }

  test('while the Teams are read it says so, rather than to join a Team', async () => {
    await mountMyTasks('hold')

    expect(reason('New task')).toBe('Kitman is still reading your Teams')
  })

  test('when the Teams could not be read it says so', async () => {
    await mountMyTasks({ status: 500, body: { error: { code: 'Internal', message: 'The database is down' } } })

    expect(reason('New task')).toMatch(/^Your Teams could not be read: /)
  })

  test('with no Team it says there is none to file in', async () => {
    await mountMyTasks({ body: { items: [] } })

    expect(reason('New task')).toBe('There is no Team to file a Task in yet')
  })

  test('with a Team it can be pressed', async () => {
    await mountMyTasks({ body: { items: [team] } })

    expect(reason('New task')).toBeUndefined()
  })
})

const proposalDetail = (revisions: readonly unknown[]) => ({
  proposal: {
    id: 'proposal-1',
    workspaceId: 'ws-1',
    target: { type: 'decision', id: 'decision-1', scopeType: 'team', scopeId: 'team-1' },
    title: 'Create Loop terminology Decision',
    summary: 'Capture Loop as the canonical automation term.',
    status: 'proposed',
    riskLevel: 'low',
    approvalPolicy: {
      mode: 'require_workspace_owner_or_admin',
      requireDifferentApprover: true,
      autonomousAgentApprovalAllowed: false,
      deniedViolationCodes: []
    },
    proposedByActorType: 'delegated_agent',
    proposedByActorId: 'agent-1',
    createdAt: '2026-11-01T12:00:00.000Z',
    updatedAt: '2026-11-01T12:00:00.000Z'
  },
  revisions,
  comments: [],
  checks: []
})

const revision = {
  id: 'revision-1',
  proposalId: 'proposal-1',
  revisionNumber: 1,
  payload: { decision: { title: 'Use Loop', status: 'active' } },
  renderedDiff: { format: 'summary', title: 'Create Decision', summary: 'Adds a Decision.', sections: [], refs: [] },
  riskSummary: { level: 'low', summary: 'Terminology only.', reasons: [] },
  createdByActorType: 'delegated_agent',
  createdByActorId: 'agent-1',
  createdAt: '2026-11-01T12:00:00.000Z'
}

describe('a Proposal’s decision buttons', () => {
  const mountProposal = async (revisions: readonly unknown[]) => {
    const api = fakeApi((method, path) =>
      method !== 'GET'
        ? 'hold'
        : path.endsWith('/proposals/proposal-1')
          ? { body: proposalDetail(revisions) }
          : undefined
    )

    mounted = await mountSuspended(InboxProposal, {
      props: { workspaceId: 'ws-1', userId: 'user-1', proposalId: 'proposal-1' },
      attachTo: document.body,
      global: api.global
    })
    await flushPromises()
  }

  test('with no revision, each says there is nothing to decide on', async () => {
    await mountProposal([])

    expect(reason('Approve')).toBe('This Proposal has no revision to approve')
    expect(reason('Reject')).toBe('The Proposal has no revision to reject')
  })

  test('while an approval is recorded, Reject says it waits for the approval', async () => {
    await mountProposal([revision])

    expect(reason('Reject')).toBeUndefined()

    button('Approve').click()
    await flushPromises()

    expect(spins('Approve')).toBe(true)
    expect(spins('Reject')).toBe(false)
    expect(reason('Reject')).toBe('Wait for the approval to be recorded')
    expect(button('Reject').className).toContain('disabled:bg-muted')
  })

  test('while a rejection is recorded, Approve says it waits for the rejection', async () => {
    await mountProposal([revision])

    button('Reject').click()
    await flushPromises()

    expect(spins('Reject')).toBe(true)
    expect(spins('Approve')).toBe(false)
    expect(reason('Approve')).toBe('Wait for the rejection to be recorded')
    expect(button('Approve').className).toContain('disabled:bg-muted')
  })
})

const teamDetail = {
  ...team,
  states: [],
  defaultStateId: 'state-1',
  milestoneMapping: {},
  members: [],
  nonMembers: [],
  triageRotation: { memberIds: [] }
}

const triageRule = (id: string, name: string, position: number) => ({
  id,
  teamId: 'team-1',
  position,
  name,
  enabled: true,
  match: 'all',
  conditions: [{ field: 'creatorIsMember', negate: true }],
  actions: [{ kind: 'setTeam', teamId: 'team-2' }]
})

describe('Triage Rules while one change is saved', () => {
  const mountRules = async (rules: Answer) => {
    mounted = await mountSuspended(TeamTriageRules, {
      props: { workspaceId: 'ws-1', team: teamDetail },
      attachTo: document.body,
      global: fakeApi((method, path) =>
        method !== 'GET' ? 'hold' : path.endsWith('/triage/rules') ? rules : undefined
      ).global
    })
    await flushPromises()
  }

  const switchOf = (name: string) => {
    const found = document.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${name} runs"]`)

    if (found === null) throw new Error(`No switch for ${name}`)

    return found
  }

  test('New rule says it waits for the rules to be read', async () => {
    await mountRules('hold')

    expect(reason('New rule')).toBe('Loading the rules')
  })

  test('while one rule is turned off, its switch spins and every other change says why it waits', async () => {
    await mountRules({ body: { items: [triageRule('rule-1', 'Security', 0), triageRule('rule-2', 'Billing', 1)] } })

    document
      .querySelector<HTMLElement>('button[aria-label="Actions for Security"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    ;[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find(item => item.textContent?.trim() === 'Delete')
      ?.click()
    await flushPromises()

    const remove = 'Delete Security, so it no longer sorts incoming Tasks'

    expect(reason(remove)).toBeUndefined()
    expect(switchOf('Security').getAttribute('title')).toBeNull()

    switchOf('Billing').click()
    await flushPromises()

    expect(switchOf('Billing').querySelector('.animate-spin')).not.toBeNull()
    expect(reason(remove)).toBe('Wait for the other change to be saved')
    expect(spins(remove)).toBe(false)
    expect(switchOf('Security').disabled).toBe(true)
    expect(switchOf('Security').getAttribute('title')).toBe('Wait for the other change to be saved')
  })

  test('while one rule is turned off, another rule’s menu says why it cannot be moved or deleted', async () => {
    await mountRules({ body: { items: [triageRule('rule-1', 'Security', 0), triageRule('rule-2', 'Billing', 1)] } })

    const menuItems = async () => {
      document
        .querySelector<HTMLElement>('button[aria-label="Actions for Security"]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await flushPromises()

      return Object.fromEntries(
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(item => [
          item.textContent?.trim().replace(/^(Edit|Move up|Move down|Delete).*$/, '$1') ?? '',
          {
            disabled: item.hasAttribute('data-disabled'),
            text: item.textContent?.trim() ?? ''
          }
        ])
      )
    }

    const idle = await menuItems()

    expect(idle['Move up']).toEqual({ disabled: true, text: 'Move upAlready the first rule' })
    expect(idle['Move down']).toEqual({ disabled: false, text: 'Move down' })
    expect(idle['Delete']).toEqual({ disabled: false, text: 'Delete' })
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()

    switchOf('Billing').click()
    await flushPromises()

    const saving = await menuItems()
    const waiting = 'Wait for the other change to be saved'

    expect(saving['Edit']).toEqual({ disabled: false, text: 'Edit' })
    expect(saving['Move up']).toEqual({ disabled: true, text: 'Move upAlready the first rule' })
    expect(saving['Move down']).toEqual({ disabled: true, text: `Move down${waiting}` })
    expect(saving['Delete']).toEqual({ disabled: true, text: `Delete${waiting}` })
  })
})
