import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { TestFailure } from '@kitman/core/test-failure'
import { toDate } from '@kitman/core/time'
import * as Cause from 'effect/Cause'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {
  CuratedModelCatalogue,
  defaultWorkspaceModelRoutingPolicy,
  type AgentFeedbackBugs,
  type KitmanHosting,
  type WorkspaceModelRoutingFleetRunner,
  type WorkspaceUpdate
} from '@kitman/core'
import { workspaceModelRouting } from '@kitman/application'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import { agentWorkspaceAccess, humanUserIdForSelfJoin } from './workspace-access.service'
import {
  agentFeedbackForActor,
  createWorkspaceForActor,
  effectiveFleetHolds,
  findWorkspaceForActor,
  modelRoutingForActor,
  setActiveWorkspaceForActor,
  setAgentFeedbackForActor,
  updateWorkspaceForActor
} from './workspace.service'

const actor: ActorContext = { actorType: 'human', actorId: 'user-1', userId: 'user-1' }

describe('workspace lookup', () => {
  it.effect('looks up UUID-like workspace IDs by ID before falling back to slug', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const workspace = yield* findWorkspaceForActor(
        {
          findById: workspaceId => {
            calls.push(`id:${workspaceId}`)

            return Effect.succeed({
              id: workspaceId,
              name: 'Demo',
              slug: 'demo',
              createdAt: toDate(0),
              members: [{ userId: 'user-1' }]
            })
          },
          findBySlug: slug => {
            calls.push(`slug:${slug}`)

            return Effect.succeed(null)
          }
        },
        actor,
        '018f8f8f-7b0f-7000-8000-000000000001'
      )

      expect(workspace.id).toBe('018f8f8f-7b0f-7000-8000-000000000001')
      expect(calls).toEqual(['id:018f8f8f-7b0f-7000-8000-000000000001'])
    })
  )

  it.effect('falls back to slug lookup when ID lookup misses', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const workspace = yield* findWorkspaceForActor(
        {
          findById: workspaceId => {
            calls.push(`id:${workspaceId}`)

            return Effect.succeed(null)
          },
          findBySlug: slug => {
            calls.push(`slug:${slug}`)

            return Effect.succeed({
              id: 'workspace-1',
              name: 'Demo',
              slug,
              createdAt: toDate(0),
              members: [{ userId: 'user-1' }]
            })
          }
        },
        actor,
        'demo'
      )

      expect(workspace.slug).toBe('demo')
      expect(calls).toEqual(['id:demo', 'slug:demo'])
    })
  )
})

describe('workspace active selection', () => {
  it.effect('validates membership before setting Better Auth active organization with request headers', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const headers = new Headers({ cookie: 'session=abc' })

      yield* setActiveWorkspaceForActor(
        {
          validateMembership: (actualActor, workspaceId) => {
            calls.push(`validate:${actualActor.actorId}:${workspaceId}`)

            return Effect.void
          },
          setActiveOrganization: (workspaceId, actualHeaders) => {
            calls.push(`set:${workspaceId}:${actualHeaders.get('cookie')}`)

            return Effect.void
          }
        },
        actor,
        'workspace-1',
        headers
      )

      expect(calls).toEqual(['validate:user-1:workspace-1', 'set:workspace-1:session=abc'])
    })
  )

  it.effect('does not call browser-session active organization API for bearer actors', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const headers = new Headers({ authorization: 'Bearer oauth-token' })

      yield* setActiveWorkspaceForActor(
        {
          validateMembership: (actualActor, workspaceId) => {
            calls.push(`validate:${actualActor.actorId}:${workspaceId}`)

            return Effect.void
          },
          setActiveOrganization: () => {
            calls.push('set')

            return Effect.void
          }
        },
        actor,
        'workspace-1',
        headers
      )

      expect(calls).toEqual(['validate:user-1:workspace-1'])
    })
  )
})

describe('workspace creation', () => {
  it.effect('creates an organization, owner member and first Team without browser-session headers', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const headers = new Headers({ cookie: 'session=abc' })

      const workspace = yield* createWorkspaceForActor(
        {
          isSlugTaken: () => Effect.succeed(false),
          createOrganization: input => {
            calls.push(
              // SAFETY: test double; only the members this test exercises are provided.
              `${input.organization.name}:${input.organization.slug}:${(input.organization.metadata as { plan?: string }).plan}`
            )

            return Effect.succeed({
              id: 'workspace-1',
              name: input.organization.name,
              slug: input.organization.slug,
              metadata: input.organization.metadata,
              createdAt: toDate(0)
            })
          },
          createMember: input => {
            calls.push(`${input.organizationId}:${input.userId}:${input.role}`)

            return Effect.void
          },
          createFirstTeam: input =>
            Effect.sync(() => {
              calls.push(`team:${input.workspaceId}:${input.name}:${input.member}`)
            })
        },
        actor,
        { name: 'Demo Workspace', slug: 'demo' },
        headers
      )

      expect(workspace.slug).toBe('demo')
      expect(calls).toEqual([
        'Demo Workspace:demo:free',
        'workspace-1:user-1:owner',
        'team:workspace-1:Demo Workspace:user-1'
      ])
    })
  )

  it.effect('derives the slug from the name, made unique when another Workspace has it', () =>
    Effect.gen(function* () {
      const slugFor = (name: string, taken: readonly string[]) =>
        createWorkspaceForActor(
          {
            isSlugTaken: slug => Effect.succeed(taken.includes(slug)),
            createOrganization: input =>
              Effect.succeed({ id: 'workspace-1', ...input.organization, createdAt: toDate(0) }),
            createMember: () => Effect.void,
            createFirstTeam: () => Effect.void
          },
          actor,
          { name },
          new Headers()
        ).pipe(Effect.map(workspace => workspace.slug))

      expect(yield* slugFor('Ada Lovelace', [])).toBe('ada-lovelace')
      expect(yield* slugFor('Ada Lovelace', ['ada-lovelace'])).toMatch(/^ada-lovelace-[0-9a-f]{8}$/)
      expect(yield* slugFor('李雷', [])).toMatch(/^workspace-[0-9a-f]{8}$/)
    })
  )

  it.effect('takes a suffixed slug when someone of the same name took it between the check and the insert', () =>
    Effect.gen(function* () {
      const created: string[] = []
      const taken = new Set<string>()

      const workspace = yield* createWorkspaceForActor(
        {
          isSlugTaken: slug => Effect.succeed(taken.has(slug)),
          createOrganization: input =>
            Effect.suspend(() => {
              // The other sign-up commits first.
              if (input.organization.slug === 'owner' && !taken.has('owner')) {
                taken.add('owner')

                return Effect.fail(new TestFailure({ message: 'organizations_slug_key' }))
              }

              created.push(input.organization.slug)

              return Effect.succeed({ id: 'workspace-1', ...input.organization, createdAt: toDate(0) })
            }),
          createMember: () => Effect.void,
          createFirstTeam: () => Effect.void
        },
        actor,
        { name: 'Owner' },
        new Headers()
      )

      expect(workspace.slug).toMatch(/^owner-[0-9a-f]{8}$/)
      expect(created).toEqual([workspace.slug])
    })
  )

  it.effect('reconciles the shipped Kits after adding the owner', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const headers = new Headers()

      yield* createWorkspaceForActor(
        {
          isSlugTaken: () => Effect.succeed(false),
          createOrganization: input =>
            Effect.succeed({
              id: 'workspace-1',
              name: input.organization.name,
              slug: input.organization.slug,
              metadata: input.organization.metadata,
              createdAt: toDate(0)
            }),
          createMember: input =>
            Effect.sync(() => {
              calls.push(`member:${input.organizationId}:${input.userId}:${input.role}`)
            }),
          createFirstTeam: () => Effect.void,
          installDefaultKit: (_actor, workspaceId) =>
            Effect.sync(() => {
              calls.push(`default-kit:${workspaceId}`)
            })
        },
        actor,
        { name: 'Demo Workspace', slug: 'demo' },
        headers
      )

      expect(calls).toEqual(['member:workspace-1:user-1:owner', 'default-kit:workspace-1'])
    })
  )
})

describe('workspace update', () => {
  const ownedWorkspace = (logo: string | null) => ({
    id: 'workspace-1',
    name: 'Kitman',
    slug: 'kitman',
    logo,
    createdAt: toDate(0),
    members: [{ userId: 'user-1', role: 'owner' }]
  })

  const recordingUpdate = (stored: string | null, inputs: unknown[]) => ({
    findById: () => Effect.succeed(ownedWorkspace(stored)),
    findBySlug: () => Effect.succeed(null),
    updateOrganization: (input: { organizationId: string; logo?: string | null }) => {
      inputs.push(input)

      return Effect.succeed({ ...ownedWorkspace(input.logo === undefined ? stored : input.logo) })
    }
  })

  it.effect('sets a logo and clears it again', () =>
    Effect.gen(function* () {
      const inputs: unknown[] = []

      const withLogo = yield* updateWorkspaceForActor(recordingUpdate(null, inputs), actor, 'workspace-1', {
        logo: 'https://example.test/logo.png'
      })

      const cleared = yield* updateWorkspaceForActor(
        recordingUpdate('https://example.test/logo.png', inputs),
        actor,
        'workspace-1',
        { logo: null }
      )

      expect(inputs).toEqual([
        { organizationId: 'workspace-1', logo: 'https://example.test/logo.png' },
        { organizationId: 'workspace-1', logo: null }
      ])
      expect(withLogo.logo).toBe('https://example.test/logo.png')
      expect(cleared.logo).toBeUndefined()
    })
  )

  it.effect('reads a stored logo that is not an image address as no logo', () =>
    Effect.gen(function* () {
      const updated = yield* updateWorkspaceForActor(
        recordingUpdate('data:image/png;base64,AAAA', []),
        actor,
        'workspace-1',
        {
          name: 'Kitman'
        }
      )

      expect(updated.logo).toBeUndefined()
    })
  )

  it.effect('keeps the slug given with a new name', () =>
    Effect.gen(function* () {
      const inputs: unknown[] = []

      yield* updateWorkspaceForActor(recordingUpdate(null, inputs), actor, 'workspace-1', {
        name: 'Kitman Studio',
        slug: 'kitman'
      })

      expect(inputs).toEqual([{ organizationId: 'workspace-1', name: 'Kitman Studio', slug: 'kitman' }])
    })
  )

  it.effect('allows owners to rename a workspace and derive its slug', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const workspace = yield* updateWorkspaceForActor(
        {
          findById: () =>
            Effect.succeed({
              id: 'workspace-1',
              name: 'mk',
              slug: 'mk',
              createdAt: toDate(0),
              members: [{ userId: 'user-1', role: 'owner' }]
            }),
          findBySlug: () => Effect.succeed(null),
          updateOrganization: input => {
            calls.push(`${input.organizationId}:${input.name}:${input.slug}`)

            return Effect.succeed({
              id: input.organizationId,
              name: input.name ?? 'mk',
              slug: input.slug ?? 'mk',
              createdAt: toDate(0)
            })
          }
        },
        actor,
        'workspace-1',
        { name: 'Kitman' }
      )

      expect(workspace).toMatchObject({ id: 'workspace-1', name: 'Kitman', slug: 'kitman' })
      expect(calls).toEqual(['workspace-1:Kitman:kitman'])
    })
  )

  it.effect('persists workspace notification preferences without requiring a rename', () =>
    Effect.gen(function* () {
      let updateInput: unknown

      const workspace = yield* updateWorkspaceForActor(
        {
          findById: () =>
            Effect.succeed({
              id: 'workspace-1',
              name: 'Kitman',
              slug: 'kitman',
              metadata: JSON.stringify({ plan: 'team_starter', existing: 'preserved' }),
              createdAt: toDate(0),
              members: [{ userId: 'user-1', role: 'owner' }]
            }),
          findBySlug: () => Effect.succeed(null),
          updateOrganization: input => {
            updateInput = input

            return Effect.succeed({
              id: input.organizationId,
              name: 'Kitman',
              slug: 'kitman',
              metadata: JSON.stringify({ plan: 'team_starter', existing: 'preserved', ...input.settings }),
              createdAt: toDate(0)
            })
          }
        },
        actor,
        'workspace-1',
        {
          notificationPreferences: { decisionsRequiringAttention: false, workReadyForReview: true }
        }
      )

      expect(updateInput).toEqual({
        organizationId: 'workspace-1',
        settings: { notificationPreferences: { decisionsRequiringAttention: false, workReadyForReview: true } }
      })
      expect(workspace.notificationPreferences).toEqual({
        decisionsRequiringAttention: false,
        workReadyForReview: true
      })
    })
  )

  it.effect('writes only the release channel, leaving the notification preferences to the stored metadata', () =>
    Effect.gen(function* () {
      const stored = {
        plan: 'free',
        notificationPreferences: { decisionsRequiringAttention: false, workReadyForReview: true }
      }

      let settings: { readonly [field: string]: JsonValue } | undefined

      const update = (releaseChannel: 'stable' | 'next') =>
        updateWorkspaceForActor(
          {
            findById: () =>
              Effect.succeed({
                id: 'workspace-1',
                name: 'Kitman',
                slug: 'kitman',
                metadata: encodeJsonStringSync(stored),
                createdAt: toDate(0),
                members: [{ userId: 'user-1', role: 'admin' }]
              }),
            findBySlug: () => Effect.succeed(null),
            updateOrganization: input => {
              settings = input.settings

              return Effect.succeed({
                id: input.organizationId,
                name: 'Kitman',
                slug: 'kitman',
                metadata: encodeJsonStringSync({ ...stored, ...input.settings }),
                createdAt: toDate(0)
              })
            }
          },
          actor,
          'workspace-1',
          { releaseChannel }
        )

      const onNext = yield* update('next')

      expect(onNext.releaseChannel).toBe('next')
      expect(settings).toEqual({ releaseChannel: 'next' })
      expect(onNext.notificationPreferences).toEqual(stored.notificationPreferences)
      expect((yield* update('stable')).releaseChannel).toBe('stable')
    })
  )

  it.effect('reads a Workspace without a known release channel as stable', () =>
    Effect.gen(function* () {
      const workspace = yield* updateWorkspaceForActor(
        {
          findById: () =>
            Effect.succeed({
              id: 'workspace-1',
              name: 'mk',
              slug: 'mk',
              createdAt: toDate(0),
              members: [{ userId: 'user-1', role: 'owner' }]
            }),
          findBySlug: () => Effect.succeed(null),
          updateOrganization: input =>
            Effect.succeed({
              id: input.organizationId,
              name: 'Kitman',
              slug: 'kitman',
              metadata: JSON.stringify({ plan: 'free', releaseChannel: 'nightly' }),
              createdAt: toDate(0)
            })
        },
        actor,
        'workspace-1',
        { name: 'Kitman' }
      )

      expect(workspace.releaseChannel).toBe('stable')
    })
  )

  it.effect('persists workspace modelRouting policy into metadata and reads defaults when absent or malformed', () =>
    Effect.gen(function* () {
      let settings: { readonly [field: string]: JsonValue } | undefined

      const updated = yield* updateWorkspaceForActor(
        {
          findById: () =>
            Effect.succeed({
              id: 'workspace-1',
              name: 'Kitman',
              slug: 'kitman',
              metadata: encodeJsonStringSync({ plan: 'team_starter', releaseChannel: 'next' }),
              createdAt: toDate(0),
              members: [{ userId: 'user-1', role: 'admin' }]
            }),
          findBySlug: () => Effect.succeed(null),
          updateOrganization: input => {
            settings = input.settings

            return Effect.succeed({
              id: input.organizationId,
              name: 'Kitman',
              slug: 'kitman',
              metadata: encodeJsonStringSync({ plan: 'team_starter', releaseChannel: 'next', ...input.settings }),
              createdAt: toDate(0)
            })
          }
        },
        actor,
        'workspace-1',
        {
          modelRouting: {
            posture: 'balanced',
            disabledHarnesses: ['opencode'],
            disabledModels: ['claude/haiku'],
            crossVendorReview: false
          }
        }
      )

      expect(settings).toEqual({
        modelRouting: {
          posture: 'balanced',
          disabledHarnesses: ['opencode'],
          disabledModels: ['claude/haiku'],
          crossVendorReview: false
        }
      })
      expect(updated.modelRouting).toEqual({
        posture: 'balanced',
        disabledHarnesses: ['opencode'],
        disabledModels: ['claude/haiku'],
        customModels: [],
        overrides: {},
        crossVendorReview: false,
        acceptedProviders: []
      })
      expect(updated.releaseChannel).toBe('next')
      expect(workspaceModelRouting(undefined)).toEqual(defaultWorkspaceModelRoutingPolicy)
      expect(workspaceModelRouting(encodeJsonStringSync({ modelRouting: { posture: 'invalid' } }))).toEqual(
        defaultWorkspaceModelRoutingPolicy
      )
    })
  )

  it.effect('requires owner or admin role', () =>
    Effect.gen(function* () {
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              updateWorkspaceForActor(
                {
                  findById: () =>
                    Effect.succeed({
                      id: 'workspace-1',
                      name: 'mk',
                      slug: 'mk',
                      createdAt: toDate(0),
                      members: [{ userId: 'user-1', role: 'member' }]
                    }),
                  findBySlug: () => Effect.succeed(null),
                  updateOrganization: () => Effect.die('must not update')
                },
                actor,
                'workspace-1',
                { name: 'Kitman' }
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('Workspace owner or admin role required') })
    })
  )
})

describe('accepting a provider in the model routing policy', () => {
  const acceptance: WorkspaceUpdate = { modelRouting: { acceptedProviders: ['opencode/google-ai-plan'] } }

  const workspaceOf = (role: string) => {
    const stored = { metadata: encodeJsonStringSync({ plan: 'free' }), writes: 0 }

    const organization = () => ({
      id: 'workspace-1',
      name: 'Kitman',
      slug: 'kitman',
      metadata: stored.metadata,
      createdAt: toDate(0),
      members: [{ userId: 'user-1', role }]
    })

    const lookup = { findById: () => Effect.sync(organization), findBySlug: () => Effect.succeed(null) }

    return {
      stored,
      update: (input: WorkspaceUpdate) =>
        updateWorkspaceForActor(
          {
            ...lookup,
            updateOrganization: ({ settings }) =>
              Effect.sync(() => {
                stored.metadata = encodeJsonStringSync({ plan: 'free', ...settings })
                stored.writes += 1

                return organization()
              })
          },
          actor,
          'workspace-1',
          input
        ),
      routing: modelRoutingForActor({ ...lookup, fleet: () => Effect.succeed([]) }, actor, 'workspace-1')
    }
  }

  it.effect.each(['owner', 'admin'])('an %s accepts it and withdraws it again', role =>
    Effect.gen(function* () {
      const { update, routing } = workspaceOf(role)

      expect((yield* routing).providerAcceptance).toEqual([
        {
          id: 'opencode/google-ai-plan',
          label: expect.any(String),
          terms: expect.stringContaining('human review'),
          accepted: false
        }
      ])

      expect((yield* update(acceptance)).modelRouting?.acceptedProviders).toEqual(['opencode/google-ai-plan'])
      expect((yield* routing).providerAcceptance).toMatchObject([{ accepted: true }])

      yield* update({ modelRouting: { acceptedProviders: [] } })
      expect((yield* routing).providerAcceptance).toMatchObject([{ accepted: false }])
    })
  )

  it.effect('a member is refused', () =>
    Effect.gen(function* () {
      const { stored, update } = workspaceOf('member')

      expect(yield* Effect.flip(update(acceptance))).toBeInstanceOf(ForbiddenError)
      expect(stored.writes).toBe(0)
    })
  )

  it('a stored provider that is no longer on the list leaves the rest of the policy standing', () => {
    const metadata = {
      modelRouting: {
        disabledHarnesses: ['codex'],
        acceptedProviders: ['opencode/retired-plan', 'opencode/google-ai-plan']
      }
    }

    expect(workspaceModelRouting(metadata)).toMatchObject({
      disabledHarnesses: ['codex'],
      acceptedProviders: ['opencode/google-ai-plan']
    })
  })
})

describe('agent Kitman Feedback bugs', () => {
  const roleOf = (userId: string) => ['owner', 'admin', 'member'].find(role => role === userId)

  const person = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

  const workspace = (hosting: KitmanHosting, initial?: AgentFeedbackBugs) => {
    const stored = new Map<string, AgentFeedbackBugs>(initial === undefined ? [] : [['workspace-1', initial]])

    return {
      stored,
      deps: {
        hosting,
        requireWorkspaceMember: (memberActor: ActorContext, workspaceId: string) =>
          Effect.gen(function* () {
            const agent = yield* agentWorkspaceAccess(memberActor, workspaceId)

            if (agent !== undefined) return agent

            const role = roleOf(humanUserIdForSelfJoin(memberActor))

            if (workspaceId !== 'workspace-1' || role === undefined)
              return yield* new ForbiddenError('Workspace membership required')

            return { workspaceRole: role }
          }),
        stored: (workspaceId: string) => Effect.succeed(stored.get(workspaceId)),
        store: (workspaceId: string, value: AgentFeedbackBugs) => Effect.sync(() => void stored.set(workspaceId, value))
      }
    }
  }

  const boundAgent: ActorContext = {
    actorType: 'agent',
    actorId: 'agent-1',
    agentId: 'agent-1',
    workspaceId: 'workspace-1'
  }

  it.effect('resolves an unset Workspace by hosting, and a set one by its stored value', () =>
    Effect.gen(function* () {
      expect(yield* agentFeedbackForActor(workspace('cloud').deps, person('member'), 'workspace-1')).toEqual({
        hosting: 'cloud',
        stored: null,
        agentFeedbackBugs: 'on'
      })
      expect(yield* agentFeedbackForActor(workspace('self_hosted').deps, person('member'), 'workspace-1')).toEqual({
        hosting: 'self_hosted',
        stored: null,
        agentFeedbackBugs: 'off'
      })
      expect(yield* agentFeedbackForActor(workspace('cloud', 'off').deps, person('member'), 'workspace-1')).toEqual({
        hosting: 'cloud',
        stored: 'off',
        agentFeedbackBugs: 'off'
      })
      expect(
        yield* agentFeedbackForActor(workspace('self_hosted', 'on').deps, person('member'), 'workspace-1')
      ).toEqual({ hosting: 'self_hosted', stored: 'on', agentFeedbackBugs: 'on' })
    })
  )

  it.effect('an agent of the Workspace reads it; an agent of another Workspace or a nonmember is refused', () =>
    Effect.gen(function* () {
      const { deps } = workspace('cloud')

      expect((yield* agentFeedbackForActor(deps, boundAgent, 'workspace-1')).agentFeedbackBugs).toBe('on')

      for (const refused of [{ ...boundAgent, workspaceId: 'workspace-2' }, person('outsider')])
        expect(yield* Effect.flip(agentFeedbackForActor(deps, refused, 'workspace-1'))).toBeInstanceOf(ForbiddenError)
    })
  )

  it.effect.each(['owner', 'admin'])('an %s person turns it off', role =>
    Effect.gen(function* () {
      const { deps, stored } = workspace('cloud')

      expect(yield* setAgentFeedbackForActor(deps, person(role), 'workspace-1', { agentFeedbackBugs: 'off' })).toEqual({
        hosting: 'cloud',
        stored: 'off',
        agentFeedbackBugs: 'off'
      })
      expect(stored.get('workspace-1')).toBe('off')
    })
  )

  const refused: readonly (readonly [string, ActorContext])[] = [
    ['a member', person('member')],
    ['a nonmember', person('outsider')],
    ['an agent of the Workspace', boundAgent],
    [
      'an agent acting for an owner',
      { actorType: 'delegated_agent', actorId: 'tool-1', delegatedByUserId: 'owner', toolName: 'mcp' }
    ]
  ]

  it.effect.each(refused)('refuses %s', ([, refusedActor]) =>
    Effect.gen(function* () {
      const { deps, stored } = workspace('self_hosted')

      const error = yield* Effect.flip(
        setAgentFeedbackForActor(deps, refusedActor, 'workspace-1', { agentFeedbackBugs: 'on' })
      )

      expect(error).toBeInstanceOf(ForbiddenError)
      expect(stored.size).toBe(0)
    })
  )
})

describe('workspace model routing preview', () => {
  const organization = (metadata?: string) => ({
    id: 'workspace-1',
    name: 'Kitman',
    slug: 'kitman',
    metadata,
    createdAt: toDate(0),
    members: [{ userId: 'user-1', role: 'member' }]
  })

  it.effect('returns policy, curated catalogue, live fleet supply, and domain-filtered preview', () =>
    Effect.gen(function* () {
      const result = yield* modelRoutingForActor(
        {
          findById: () =>
            Effect.succeed(
              organization(
                encodeJsonStringSync({
                  modelRouting: {
                    posture: 'balanced',
                    disabledHarnesses: ['opencode']
                  }
                })
              )
            ),
          findBySlug: () => Effect.succeed(null),
          fleet: () =>
            Effect.succeed([
              {
                id: 'runner-host',
                name: 'Host Runner',
                harnesses: ['antigravity', 'claude'],
                disabledHarnesses: ['opencode'],
                disabledModels: ['claude/haiku'],
                holds: [
                  {
                    harness: 'antigravity',
                    model: 'gemini-4-neon',
                    reason: 'out_of_quota',
                    until: '2026-12-18T00:00:00.000Z',
                    since: '2026-12-17T12:00:00.000Z'
                  }
                ]
              },
              {
                id: 'runner-docker',
                name: 'Docker Runner',
                harnesses: ['claude'],
                disabledHarnesses: [],
                disabledModels: [],
                holds: []
              }
            ])
        },
        actor,
        'workspace-1',
        { domain: 'backend' }
      )

      expect(result.policy.posture).toBe('balanced')
      expect(result.policy.disabledHarnesses).toEqual(['opencode'])
      expect(result.catalogue).toEqual(CuratedModelCatalogue)
      expect(result.fleet.onlineRunnerCount).toBe(2)
      expect(result.fleet.harnesses).toEqual(['antigravity', 'claude'])
      expect(result.preview.domains).toEqual(['backend'])
      expect(result.preview.cells.every(cell => cell.domain === 'backend')).toBe(true)

      const plannerBackend = result.preview.cells.find(cell => cell.role === 'planner')

      expect(plannerBackend?.primary).toMatchObject({ harness: 'antigravity', model: 'gemini-4-neon' })
      // Only runner-host has antigravity and its gemini-4-neon is held, so activeChoice falls back to an available choice.
      expect(plannerBackend?.availability).toBe('available')
      expect(plannerBackend?.activeChoiceIndex).toBeGreaterThan(0)
    })
  )

  it.effect('keeps a choice available when another online runner with that harness is not held', () =>
    Effect.gen(function* () {
      const result = yield* modelRoutingForActor(
        {
          findById: () => Effect.succeed(organization()),
          findBySlug: () => Effect.succeed(null),
          fleet: () =>
            Effect.succeed([
              {
                id: 'runner-1',
                name: 'Runner 1',
                harnesses: ['antigravity'],
                disabledHarnesses: [],
                disabledModels: [],
                holds: [
                  {
                    harness: 'antigravity',
                    model: 'gemini-4-neon',
                    reason: 'rate_limited',
                    until: '2026-12-18T00:00:00.000Z',
                    since: '2026-12-17T12:00:00.000Z'
                  }
                ]
              },
              {
                id: 'runner-2',
                name: 'Runner 2',
                harnesses: ['antigravity'],
                disabledHarnesses: [],
                disabledModels: [],
                holds: []
              }
            ])
        },
        actor,
        'workspace-1',
        { domain: 'devops' }
      )

      const plannerDevops = result.preview.cells.find(cell => cell.role === 'planner')

      expect(plannerDevops?.availability).toBe('available')
      expect(plannerDevops?.activeChoiceIndex).toBe(0)
      expect(plannerDevops?.activeChoice).toMatchObject({ harness: 'antigravity', model: 'gemini-4-neon' })
    })
  )

  it.effect('pairs an OpenCode provider with the online Runner signed in to it, and its holds with that Runner', () =>
    Effect.gen(function* () {
      const google = { harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }

      const online = (name: string, provider: string, holds: WorkspaceModelRoutingFleetRunner['holds'] = []) => ({
        id: name,
        name,
        harnesses: ['opencode'],
        harnessProviders: { opencode: [provider] },
        disabledHarnesses: [],
        disabledModels: [],
        holds
      })

      const previewed = (...fleet: readonly WorkspaceModelRoutingFleetRunner[]) =>
        Effect.map(
          modelRoutingForActor(
            {
              findById: () =>
                Effect.succeed(
                  organization(
                    encodeJsonStringSync({
                      modelRouting: {
                        overrides: { implementer: [google] },
                        acceptedProviders: ['opencode/google-ai-plan']
                      }
                    })
                  )
                ),
              findBySlug: () => Effect.succeed(null),
              fleet: () => Effect.succeed(fleet)
            },
            actor,
            'workspace-1',
            { domain: 'backend' }
          ),
          ({ preview }) => preview.cells.find(cell => cell.role === 'implementer')
        )

      expect(yield* previewed(online('a', 'opencode-go'))).toMatchObject({
        availability: 'unavailable',
        missingSignIns: [{ harness: 'opencode', provider: 'google-ai-plan' }]
      })
      expect(yield* previewed(online('a', 'opencode-go'), online('b', 'google-ai-plan'))).toMatchObject({
        availability: 'available',
        activeChoice: google
      })
      expect(
        yield* previewed(
          online('a', 'opencode-go'),
          online('b', 'google-ai-plan', [
            {
              ...google,
              reason: 'out_of_quota',
              until: '2026-12-24T00:00:00.000Z',
              since: '2026-12-23T12:00:00.000Z'
            }
          ])
        )
      ).toMatchObject({ availability: 'held' })
    })
  )

  it('respects wayIn compatibility when computing effectiveFleetHolds', () => {
    const baseRunner = (id: string, holds: WorkspaceModelRoutingFleetRunner['holds']) => ({
      id,
      name: id,
      harnesses: ['claude'],
      disabledHarnesses: [],
      disabledModels: [],
      holds
    })

    const hold = (wayIn?: 'subscription' | 'api_key') => ({
      harness: 'claude',
      model: '',
      ...(wayIn === undefined ? undefined : { wayIn }),
      reason: 'out_of_quota' as const,
      until: '2026-12-24T00:00:00.000Z',
      since: '2026-12-23T12:00:00.000Z'
    })

    // Mismatched wayIns across the two capable runners must not produce a false fleet hold.
    expect(effectiveFleetHolds([baseRunner('a', [hold('subscription')]), baseRunner('b', [hold('api_key')])])).toEqual(
      []
    )

    // Matching wayIns produce a fleet hold for that wayIn.
    expect(
      effectiveFleetHolds([baseRunner('a', [hold('subscription')]), baseRunner('b', [hold('subscription')])])
    ).toEqual([{ harness: 'claude', model: '', wayIn: 'subscription', reason: 'out_of_quota' }])

    // A legacy (undefined) hold covers a specific wayIn, without claiming both ways in are held.
    expect(effectiveFleetHolds([baseRunner('a', [hold()]), baseRunner('b', [hold('subscription')])])).toEqual([
      { harness: 'claude', model: '', wayIn: 'subscription', reason: 'out_of_quota' }
    ])

    // Both runners holding undefined (legacy/unknown) still produces an unscoped fleet hold.
    expect(effectiveFleetHolds([baseRunner('a', [hold()]), baseRunner('b', [hold()])])).toEqual([
      { harness: 'claude', model: '', reason: 'out_of_quota' }
    ])
  })
})
