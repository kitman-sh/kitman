import { AtomRegistry, registryKey } from '@effect/atom-vue'
import {
  isKnownHarness,
  ModelProfileCreate,
  ModelProfileRestore,
  ModelProfileUpdate,
  type ModelProfile,
  type ModelProfileDeleted,
  type ModelProfileHistory,
  type ModelProfileList,
  type ModelProfileSaved,
  type RunnerModelsList
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { DOMWrapper, flushPromises } from '@vue/test-utils'
import * as Schema from 'effect/Schema'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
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

const team = (id: string, key: string, name: string) => ({
  id,
  key,
  name,
  visibility: 'workspace' as const,
  memberCount: 1,
  isMember: true,
  openTaskCount: 0
})

const makeProfile = (overrides: Partial<ModelProfile> = {}): ModelProfile => ({
  id: 'prof-opus',
  owner: { workspaceId: 'ws-1' },
  name: 'opus',
  harness: 'claude',
  model: 'claude-opus-4-6',
  effort: 'high',
  contextWindow: 200_000,
  revision: 2,
  createdBy: 'user-1',
  createdAt: '2026-12-30T12:00:00.000Z',
  ...overrides
})

const runnerModels: RunnerModelsList = {
  workspaceId: 'ws-1',
  harnesses: [
    {
      harness: 'claude',
      models: [
        {
          id: 'claude-opus-4-6',
          label: 'Claude Opus 4.6',
          contextWindow: 200_000,
          runners: [{ runnerId: 'r-1', name: 'mbp-1' }]
        }
      ],
      unknownOn: []
    },
    {
      harness: 'codex',
      models: [
        {
          id: 'gpt-5',
          runners: [{ runnerId: 'r-1', name: 'mbp-1' }]
        }
      ],
      unknownOn: []
    }
  ]
}

type RecordedRequest = {
  readonly method: string
  readonly url: URL
  readonly body: unknown
}

const unmounts: (() => void)[] = []

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount()
  authRole.value = 'admin'
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 60))
  await flushPromises()
}

const mountProfiles = async (options: {
  readonly route?: string
  readonly role?: 'owner' | 'admin' | 'member'
  readonly teams?: ReturnType<typeof team>[]
  readonly workspaceProfiles?: ModelProfile[]
  readonly teamProfiles?: ModelProfile[]
  readonly onRequest?: (req: RecordedRequest) => Response | undefined
}) => {
  authRole.value = options.role ?? 'admin'
  const teams = options.teams ?? [team('team-1', 'KIT', 'Kitman')]
  const workspaceItems = [...(options.workspaceProfiles ?? [makeProfile()])]
  const teamItems = [...(options.teamProfiles ?? [])]
  const requests: RecordedRequest[] = []

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const rawUrl = input instanceof Request ? input.url : String(input)
    const url = new URL(rawUrl, 'http://localhost:3001')
    const rawBody = RuntimeType.isString(init?.body) ? init.body : undefined
    // SAFETY: test fetch records JSON payloads encoded by Kitman's SDK client.
    const body: unknown = rawBody ? JSON.parse(rawBody) : undefined
    const recorded: RecordedRequest = { method, url, body }

    requests.push(recorded)

    const custom = options.onRequest?.(recorded)

    if (custom) return custom

    if (url.pathname === '/v1/workspaces/ws-1/runners/models') return Response.json(runnerModels)

    if (url.pathname === '/v1/workspaces/ws-1/model-profiles' && method === 'GET') {
      const teamId = url.searchParams.get('teamId')

      return Response.json({
        workspaceId: 'ws-1',
        ...(teamId ? { teamId } : undefined),
        items: teamId ? teamItems : workspaceItems
      } satisfies ModelProfileList)
    }

    if (url.pathname.endsWith('/teams')) return Response.json({ items: teams })

    return Response.json({ items: [] })
  }

  vi.stubGlobal('fetch', fetchImpl)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://localhost:3001', fetchImpl))]]
  })

  const wrapper = await mountSuspended(AgentsPage, {
    route: options.route ?? '/loops/-/agents?tab=profiles',
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  unmounts.push(() => wrapper.unmount())
  await settle()

  return { wrapper, requests, workspaceItems, teamItems }
}

const openDialog = () => {
  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')

  if (dialog === null) throw new Error('Expected an open dialog')

  return new DOMWrapper(dialog)
}

describe('Agents page Model Profiles tab', () => {
  test('creating a Profile with a model no Runner lists shows the warning and saves it', async () => {
    const warningMessage = 'No counted Runner offers "claude-unlisted-9" for Harness "claude".'

    const { wrapper, requests, workspaceItems } = await mountProfiles({
      workspaceProfiles: [],
      onRequest: ({ method, url, body }) => {
        if (method === 'POST' && url.pathname === '/v1/workspaces/ws-1/model-profiles') {
          const input = Schema.decodeUnknownSync(ModelProfileCreate)(body)

          const created = makeProfile({
            id: 'prof-custom',
            name: input.name,
            harness: isKnownHarness(input.harness) ? input.harness : 'claude',
            model: input.model,
            effort: undefined,
            contextWindow: input.contextWindow,
            revision: 1
          })

          workspaceItems.push(created)

          return Response.json({
            profile: created,
            warnings: [
              {
                code: 'model_not_offered',
                launchModel: input.model,
                message: warningMessage
              }
            ]
          } satisfies ModelProfileSaved)
        }

        return undefined
      }
    })

    const newButton = wrapper.findAll('button').find(button => button.text().includes('New profile'))

    expect(newButton).toBeDefined()
    await newButton?.trigger('click')
    await settle()

    const dialog = openDialog()

    await dialog.get('#model-profile-name').setValue('experimental')
    await dialog.get('#model-profile-model').setValue('claude-unlisted-9')
    await dialog.get('#model-profile-context-window').setValue('150000')
    await settle()

    await dialog.get('form#model-profile-form').trigger('submit')
    await settle()

    const post = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/model-profiles'
    )

    expect(post?.body).toEqual({
      name: 'experimental',
      harness: 'claude',
      model: 'claude-unlisted-9',
      contextWindow: 150000
    })

    expect(openDialog().text()).toContain('Profile saved with a warning')
    expect(openDialog().text()).toContain(warningMessage)

    const doneButton = openDialog()
      .findAll('button')
      .find(button => button.text().trim() === 'Done')

    expect(doneButton).toBeDefined()
    await doneButton?.trigger('click')
    await settle()

    const row = wrapper.get('article[data-profile="experimental"]')

    expect(row.text()).toContain('claude-unlisted-9')
    expect(row.text()).toContain('150,000')
    expect(row.text()).toContain(warningMessage)
  })

  test('history dialog lists revisions and restoring one calls profiles.restore with that revision', async () => {
    const historyItems: ModelProfileHistory['items'][number][] = [
      {
        id: 'rev-1',
        profileId: 'prof-opus',
        owner: { workspaceId: 'ws-1' },
        name: 'opus',
        revision: 1,
        action: 'created',
        harness: 'claude',
        model: 'claude-opus-4-5',
        effort: 'medium',
        createdBy: 'user-1',
        createdAt: '2026-12-28T10:00:00.000Z'
      },
      {
        id: 'rev-2',
        profileId: 'prof-opus',
        owner: { workspaceId: 'ws-1' },
        name: 'opus',
        revision: 2,
        action: 'updated',
        harness: 'claude',
        model: 'claude-opus-4-6',
        effort: 'high',
        createdBy: 'user-1',
        createdAt: '2026-12-30T12:00:00.000Z'
      }
    ]

    const historyState = (): ModelProfileHistory => ({
      profileId: 'prof-opus',
      owner: { workspaceId: 'ws-1' },
      name: 'opus',
      deleted: false,
      items: historyItems
    })

    const { wrapper, requests, workspaceItems } = await mountProfiles({
      onRequest: ({ method, url, body }) => {
        if (method === 'GET' && url.pathname === '/v1/workspaces/ws-1/model-profiles/opus/history')
          return Response.json(historyState())

        if (method === 'POST' && url.pathname === '/v1/workspaces/ws-1/model-profiles/opus/restore') {
          const input = Schema.decodeUnknownSync(ModelProfileRestore)(body)

          const restored = makeProfile({
            model: 'claude-opus-4-5',
            effort: 'medium',
            revision: 3
          })

          workspaceItems[0] = restored
          historyItems.push({
            id: 'rev-3',
            profileId: 'prof-opus',
            owner: { workspaceId: 'ws-1' },
            name: 'opus',
            revision: 3,
            action: 'restored',
            harness: 'claude',
            model: 'claude-opus-4-5',
            effort: 'medium',
            restoredFromRevision: input.revision,
            createdBy: 'user-1',
            createdAt: '2026-12-31T10:00:00.000Z'
          })

          return Response.json({ profile: restored, warnings: [] } satisfies ModelProfileSaved)
        }

        return undefined
      }
    })

    const historyButton = wrapper
      .get('article[data-profile="opus"]')
      .findAll('button')
      .find(button => button.text().includes('History'))

    expect(historyButton).toBeDefined()
    await historyButton?.trigger('click')
    await settle()

    const dialog = openDialog()

    expect(dialog.text()).toContain('r1')
    expect(dialog.text()).toContain('r2')
    expect(dialog.text()).toContain('claude-opus-4-5')
    expect(dialog.text()).toContain('claude-opus-4-6')

    const restoreButton = dialog.findAll('button').find(button => button.text().includes('Restore r1'))

    expect(restoreButton).toBeDefined()
    await restoreButton?.trigger('click')
    await settle()

    const restoreReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/model-profiles/opus/restore'
    )

    expect(restoreReq?.body).toEqual({ revision: 1 })
    expect(openDialog().text()).toContain('Restored r1 as r3.')
    expect(openDialog().text()).toContain('from r1')
  })

  test('refused delete names the blocking rules', async () => {
    const refusal =
      'Cannot delete Workspace Model Profile "opus" because it is referenced by: rule rule-abc (workspace, agent=reviewer).'

    const { wrapper } = await mountProfiles({
      onRequest: ({ method, url }) => {
        if (method === 'DELETE' && url.pathname === '/v1/workspaces/ws-1/model-profiles/opus') {
          return Response.json({ error: { code: 'model_profile_in_use', message: refusal } }, { status: 409 })
        }

        return undefined
      }
    })

    const row = wrapper.get('article[data-profile="opus"]')
    const deleteTrigger = row.findAll('button').find(button => button.text().includes('Delete'))

    expect(deleteTrigger).toBeDefined()
    await deleteTrigger?.trigger('click')
    await settle()

    const confirmButton = row.findAll('button').find(button => button.text().trim() === 'Delete')

    expect(confirmButton).toBeDefined()
    await confirmButton?.trigger('click')
    await settle()

    expect(wrapper.text()).toContain('Model Profile could not be deleted')
    expect(wrapper.text()).toContain('rule-abc')
    expect(wrapper.text()).toContain('agent=reviewer')
  })

  test('a reader without edit permission sees no edit controls', async () => {
    const historyState: ModelProfileHistory = {
      profileId: 'prof-opus',
      owner: { workspaceId: 'ws-1' },
      name: 'opus',
      deleted: false,
      items: [
        {
          id: 'rev-1',
          profileId: 'prof-opus',
          owner: { workspaceId: 'ws-1' },
          name: 'opus',
          revision: 1,
          action: 'created',
          harness: 'claude',
          model: 'claude-opus-4-5',
          createdBy: 'user-1',
          createdAt: '2026-12-28T10:00:00.000Z'
        },
        {
          id: 'rev-2',
          profileId: 'prof-opus',
          owner: { workspaceId: 'ws-1' },
          name: 'opus',
          revision: 2,
          action: 'updated',
          harness: 'claude',
          model: 'claude-opus-4-6',
          createdBy: 'user-1',
          createdAt: '2026-12-30T12:00:00.000Z'
        }
      ]
    }

    const { wrapper } = await mountProfiles({
      role: 'member',
      onRequest: ({ method, url }) => {
        if (method === 'GET' && url.pathname === '/v1/workspaces/ws-1/model-profiles/opus/history')
          return Response.json(historyState)

        return undefined
      }
    })

    expect(wrapper.text()).not.toContain('New profile')
    const row = wrapper.get('article[data-profile="opus"]')

    expect(row.text()).not.toContain('Edit')
    expect(row.text()).not.toContain('Delete')
    expect(row.text()).toContain('History')

    const historyButton = row.findAll('button').find(button => button.text().includes('History'))

    await historyButton?.trigger('click')
    await settle()

    expect(openDialog().text()).toContain('r1')
    expect(openDialog().text()).not.toContain('Restore r1')
  })

  test('marks Team shadows and shows rules falling back to Workspace Profile on delete', async () => {
    const wsOpus = makeProfile({ id: 'ws-opus', name: 'opus', owner: { workspaceId: 'ws-1' } })
    const wsSonnet = makeProfile({ id: 'ws-sonnet', name: 'sonnet', owner: { workspaceId: 'ws-1' } })

    const teamOpusShadow = makeProfile({
      id: 'team-opus',
      name: 'opus',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      model: 'claude-opus-4-5'
    })

    const teamLocal = makeProfile({
      id: 'team-local',
      name: 'fast',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      harness: 'codex',
      model: 'gpt-5'
    })

    const { wrapper, teamItems } = await mountProfiles({
      route: '/loops/-/agents?tab=profiles&team=KIT',
      role: 'member',
      workspaceProfiles: [wsOpus, wsSonnet],
      teamProfiles: [teamOpusShadow, wsSonnet, teamLocal],
      onRequest: ({ method, url }) => {
        if (
          method === 'DELETE' &&
          url.pathname === '/v1/workspaces/ws-1/model-profiles/opus' &&
          url.searchParams.get('teamId') === 'team-1'
        ) {
          teamItems.splice(0, 1, wsOpus)

          return Response.json({
            id: 'team-opus',
            owner: { workspaceId: 'ws-1', teamId: 'team-1' },
            name: 'opus',
            revision: 3,
            deleted: true,
            createdBy: 'user-1',
            createdAt: '2026-12-31T10:00:00.000Z',
            shadowedRules: [
              {
                id: 'rule-team-1',
                owner: { workspaceId: 'ws-1', teamId: 'team-1' },
                summary: 'agent=reviewer'
              }
            ]
          } satisfies ModelProfileDeleted)
        }

        return undefined
      }
    })

    const opusRow = wrapper.get('article[data-profile="opus"]')
    const sonnetRow = wrapper.get('article[data-profile="sonnet"]')
    const fastRow = wrapper.get('article[data-profile="fast"]')

    expect(opusRow.text()).toContain('Team shadow')
    expect(sonnetRow.text()).toContain('Workspace')
    expect(sonnetRow.text()).toContain('Override')
    expect(sonnetRow.text()).not.toContain('Delete')
    expect(fastRow.text()).toContain('Team')

    const deleteTrigger = opusRow.findAll('button').find(button => button.text().includes('Delete'))

    await deleteTrigger?.trigger('click')
    await settle()

    const confirmButton = opusRow.findAll('button').find(button => button.text().trim() === 'Delete')

    await confirmButton?.trigger('click')
    await settle()

    expect(wrapper.text()).toContain('Deleted Team shadow opus')
    expect(wrapper.text()).toContain('These Team rules now resolve to the Workspace Profile:')
    expect(wrapper.text()).toContain('rule-team-1')
    expect(wrapper.text()).toContain('agent=reviewer')
  })

  test('keeps an exact prefix/substring unlisted model id on Enter and still lets ArrowDown select a listed model', async () => {
    const { wrapper, requests } = await mountProfiles({
      workspaceProfiles: [],
      onRequest: ({ method, url, body }) => {
        if (method === 'POST' && url.pathname === '/v1/workspaces/ws-1/model-profiles') {
          const input = Schema.decodeUnknownSync(ModelProfileCreate)(body)

          return Response.json({
            profile: makeProfile({
              id: 'prof-prefix',
              name: input.name,
              model: input.model,
              effort: undefined,
              contextWindow: undefined,
              revision: 1
            }),
            warnings: []
          } satisfies ModelProfileSaved)
        }

        return undefined
      }
    })

    const newButton = wrapper.findAll('button').find(button => button.text().includes('New profile'))

    await newButton?.trigger('click')
    await settle()

    const dialog = openDialog()

    await dialog.get('#model-profile-name').setValue('prefix-check')
    const modelInput = dialog.get('#model-profile-model')

    // Type a prefix of the listed model "claude-opus-4-6" and press Enter.
    await modelInput.trigger('focus')
    await modelInput.setValue('claude-opus-4')
    await settle()
    await modelInput.trigger('keydown', { key: 'Enter' })
    await settle()

    // SAFETY: #model-profile-model is rendered as an <input> element by UInputMenu.
    expect((modelInput.element as HTMLInputElement).value).toBe('claude-opus-4')

    await dialog.get('form#model-profile-form').trigger('submit')
    await settle()

    const post = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/model-profiles'
    )

    expect(post?.body).toEqual({
      name: 'prefix-check',
      harness: 'claude',
      model: 'claude-opus-4'
    })

    // Reopen and verify ArrowDown + Enter selects the listed suggestion "claude-opus-4-6".
    await newButton?.trigger('click')
    await settle()

    const secondInput = openDialog().get('#model-profile-model')

    await secondInput.trigger('focus')
    await secondInput.setValue('claude-opus-4')
    await settle()
    await secondInput.trigger('keydown', { key: 'ArrowDown' })
    await settle()
    await secondInput.trigger('keydown', { key: 'Enter' })
    await settle()

    // SAFETY: #model-profile-model is rendered as an <input> element by UInputMenu.
    expect((secondInput.element as HTMLInputElement).value).toBe('claude-opus-4-6')
  })

  test('validates contextWindow with custom errors instead of native HTML5 validation', async () => {
    const { wrapper, requests } = await mountProfiles({ workspaceProfiles: [] })

    const newButton = wrapper.findAll('button').find(button => button.text().includes('New profile'))

    await newButton?.trigger('click')
    await settle()

    const dialog = openDialog()
    const form = dialog.get('form#model-profile-form')

    expect(form.attributes('novalidate')).toBeDefined()

    await dialog.get('#model-profile-name').setValue('bad-ctx')
    await dialog.get('#model-profile-model').setValue('claude-opus-4-6')

    for (const invalid of ['0', '-5', '12.5']) {
      await dialog.get('#model-profile-context-window').setValue(invalid)
      await form.trigger('submit')
      await settle()
      expect(openDialog().text()).toContain('Enter a whole number greater than or equal to 1.')
    }

    expect(requests.filter(req => req.method === 'POST')).toHaveLength(0)
  })

  test('editing a Profile sends PATCH with null to clear effort and contextWindow, and guards dirty close', async () => {
    const { wrapper, requests, workspaceItems } = await mountProfiles({
      onRequest: ({ method, url, body }) => {
        if (method === 'PATCH' && url.pathname === '/v1/workspaces/ws-1/model-profiles/opus') {
          const input = Schema.decodeUnknownSync(ModelProfileUpdate)(body)

          const updated = makeProfile({
            model: input.model ?? 'claude-opus-4-6',
            effort: input.effort === null ? undefined : input.effort,
            contextWindow: input.contextWindow === null ? undefined : input.contextWindow,
            revision: 3
          })

          workspaceItems[0] = updated

          return Response.json({ profile: updated, warnings: [] } satisfies ModelProfileSaved)
        }

        return undefined
      }
    })

    const editButton = wrapper
      .get('article[data-profile="opus"]')
      .findAll('button')
      .find(button => button.text().includes('Edit'))

    await editButton?.trigger('click')
    await settle()

    const dialog = openDialog()

    await dialog.get('#model-profile-context-window').setValue('')
    // First cancel warns about unsaved changes instead of closing.
    const cancelButton = dialog.findAll('button').find(button => button.text().trim() === 'Cancel')

    await cancelButton?.trigger('click')
    await settle()
    expect(openDialog().text()).toContain('Unsaved changes')

    // Clear effort via the select component (choose Default (none)).
    const effortTrigger = dialog.get('#model-profile-effort')

    await effortTrigger.trigger('click')
    await settle()

    const noneOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(el =>
      el.textContent?.includes('Default (none)')
    )

    expect(noneOption).toBeDefined()

    if (noneOption) {
      await new DOMWrapper(noneOption).trigger('keydown', { key: 'Enter' })
      await settle()
    }

    await dialog.get('form#model-profile-form').trigger('submit')
    await settle()

    const patch = requests.find(
      req => req.method === 'PATCH' && req.url.pathname === '/v1/workspaces/ws-1/model-profiles/opus'
    )

    expect(patch?.body).toEqual({
      harness: 'claude',
      model: 'claude-opus-4-6',
      effort: null,
      contextWindow: null
    })
    expect(wrapper.text()).toContain('Updated opus (r3).')
  })

  test('overriding an inherited Workspace Profile sends POST with teamId', async () => {
    const wsOpus = makeProfile({ id: 'ws-opus', name: 'opus', owner: { workspaceId: 'ws-1' } })

    const { wrapper, requests, teamItems } = await mountProfiles({
      route: '/loops/-/agents?tab=profiles&team=KIT',
      role: 'member',
      workspaceProfiles: [wsOpus],
      teamProfiles: [wsOpus],
      onRequest: ({ method, url, body }) => {
        if (method === 'POST' && url.pathname === '/v1/workspaces/ws-1/model-profiles') {
          const input = Schema.decodeUnknownSync(ModelProfileCreate)(body)

          const shadow = makeProfile({
            id: 'team-opus',
            owner: { workspaceId: 'ws-1', teamId: input.teamId },
            name: input.name,
            model: input.model,
            effort: input.effort,
            contextWindow: input.contextWindow,
            revision: 1
          })

          teamItems.splice(0, 1, shadow)

          return Response.json({ profile: shadow, warnings: [] } satisfies ModelProfileSaved)
        }

        return undefined
      }
    })

    const overrideButton = wrapper
      .get('article[data-profile="opus"]')
      .findAll('button')
      .find(button => button.text().includes('Override'))

    expect(overrideButton).toBeDefined()
    await overrideButton?.trigger('click')
    await settle()

    const dialog = openDialog()

    await dialog.get('#model-profile-model').setValue('claude-sonnet-4-6')
    await dialog.get('form#model-profile-form').trigger('submit')
    await settle()

    const post = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/model-profiles'
    )

    expect(post?.body).toEqual({
      teamId: 'team-1',
      name: 'opus',
      harness: 'claude',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      contextWindow: 200_000
    })
    expect(wrapper.text()).toContain('Created Team shadow opus (r1).')
  })

  test('Team-scope member sees no Restore button on inherited Workspace Profile history', async () => {
    const wsOpus = makeProfile({ id: 'ws-opus', name: 'opus', owner: { workspaceId: 'ws-1' } })

    const { wrapper } = await mountProfiles({
      route: '/loops/-/agents?tab=profiles&team=KIT',
      role: 'member',
      workspaceProfiles: [wsOpus],
      teamProfiles: [wsOpus],
      onRequest: ({ method, url }) => {
        if (
          method === 'GET' &&
          url.pathname === '/v1/workspaces/ws-1/model-profiles/opus/history' &&
          !url.searchParams.get('teamId')
        ) {
          return Response.json({
            profileId: 'ws-opus',
            owner: { workspaceId: 'ws-1' },
            name: 'opus',
            deleted: false,
            items: [
              {
                id: 'rev-1',
                profileId: 'ws-opus',
                owner: { workspaceId: 'ws-1' },
                name: 'opus',
                revision: 1,
                action: 'created',
                harness: 'claude',
                model: 'claude-opus-4-5',
                createdBy: 'user-1',
                createdAt: '2026-12-28T10:00:00.000Z'
              },
              {
                id: 'rev-2',
                profileId: 'ws-opus',
                owner: { workspaceId: 'ws-1' },
                name: 'opus',
                revision: 2,
                action: 'updated',
                harness: 'claude',
                model: 'claude-opus-4-6',
                createdBy: 'user-1',
                createdAt: '2026-12-30T12:00:00.000Z'
              }
            ]
          } satisfies ModelProfileHistory)
        }

        return undefined
      }
    })

    const historyButton = wrapper
      .get('article[data-profile="opus"]')
      .findAll('button')
      .find(button => button.text().includes('History'))

    await historyButton?.trigger('click')
    await settle()

    expect(openDialog().text()).toContain('r1')
    expect(openDialog().text()).not.toContain('Restore r1')
  })

  test('deleting an unreferenced Team shadow titles the notice as Deleted Team shadow', async () => {
    const wsOpus = makeProfile({ id: 'ws-opus', name: 'opus', owner: { workspaceId: 'ws-1' } })

    const teamOpusShadow = makeProfile({
      id: 'team-opus',
      name: 'opus',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      model: 'claude-opus-4-5'
    })

    const { wrapper, teamItems } = await mountProfiles({
      route: '/loops/-/agents?tab=profiles&team=KIT',
      role: 'member',
      workspaceProfiles: [wsOpus],
      teamProfiles: [teamOpusShadow],
      onRequest: ({ method, url }) => {
        if (
          method === 'DELETE' &&
          url.pathname === '/v1/workspaces/ws-1/model-profiles/opus' &&
          url.searchParams.get('teamId') === 'team-1'
        ) {
          teamItems.splice(0, 1, wsOpus)

          return Response.json({
            id: 'team-opus',
            owner: { workspaceId: 'ws-1', teamId: 'team-1' },
            name: 'opus',
            revision: 3,
            deleted: true,
            createdBy: 'user-1',
            createdAt: '2026-12-31T10:00:00.000Z'
          } satisfies ModelProfileDeleted)
        }

        return undefined
      }
    })

    const opusRow = wrapper.get('article[data-profile="opus"]')
    const deleteTrigger = opusRow.findAll('button').find(button => button.text().includes('Delete'))

    await deleteTrigger?.trigger('click')
    await settle()

    const confirmButton = opusRow.findAll('button').find(button => button.text().trim() === 'Delete')

    await confirmButton?.trigger('click')
    await settle()

    expect(wrapper.text()).toContain('Deleted Team shadow opus')
    expect(wrapper.text()).toContain('Its revision history remains readable and can be restored.')
  })

  test('switching Owner clears notices and closes open editor modal', async () => {
    const wsOpus = makeProfile({ id: 'ws-opus', name: 'opus', owner: { workspaceId: 'ws-1' } })

    const { wrapper } = await mountProfiles({
      route: '/loops/-/agents?tab=profiles',
      role: 'admin',
      workspaceProfiles: [wsOpus],
      teamProfiles: [wsOpus],
      onRequest: ({ method, url }) => {
        if (method === 'DELETE' && url.pathname === '/v1/workspaces/ws-1/model-profiles/opus') {
          return Response.json(
            { error: { code: 'model_profile_in_use', message: 'Blocked by rule-1' } },
            { status: 409 }
          )
        }

        return undefined
      }
    })

    const row = wrapper.get('article[data-profile="opus"]')
    const deleteTrigger = row.findAll('button').find(button => button.text().includes('Delete'))

    await deleteTrigger?.trigger('click')
    await settle()
    const confirmButton = row.findAll('button').find(button => button.text().trim() === 'Delete')

    await confirmButton?.trigger('click')
    await settle()
    expect(wrapper.text()).toContain('Blocked by rule-1')

    const editButton = row.findAll('button').find(button => button.text().includes('Edit'))

    await editButton?.trigger('click')
    await settle()
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

    await useRouter().push('/loops/-/agents?tab=profiles&team=KIT')
    await settle()

    expect(wrapper.text()).not.toContain('Blocked by rule-1')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  test('surfaces a warning when Workspace Profiles fail to load in Team scope', async () => {
    const teamOpus = makeProfile({
      id: 'team-opus',
      name: 'opus',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' }
    })

    const { wrapper } = await mountProfiles({
      route: '/loops/-/agents?tab=profiles&team=KIT',
      role: 'member',
      teamProfiles: [teamOpus],
      onRequest: ({ method, url }) => {
        if (
          method === 'GET' &&
          url.pathname === '/v1/workspaces/ws-1/model-profiles' &&
          !url.searchParams.get('teamId')
        ) {
          return Response.json(
            { error: { code: 'internal_error', message: 'Workspace list unavailable' } },
            { status: 500 }
          )
        }

        return undefined
      }
    })

    expect(wrapper.text()).toContain('Workspace Profiles failed to load')
    expect(wrapper.text()).toContain('Kitman is having trouble right now. Try again in a moment.')
    expect(wrapper.text()).toContain('Team shadow badges may be incomplete until it reloads.')
  })
})
