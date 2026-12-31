import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, DefaultRunnerHeartbeatStaleAfterSeconds, type RunnerCapabilities } from '@kitman/core'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import { agentHosts, agents, members, organizations, runners, runnerTeamGrants, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { Notifications } from '@kitman/tasks/application'
import { ContextPackService } from './context-pack.service'
import { LiveEventFanoutNoop } from './live-event-fanout.service'
import { LiveEventServiceLive } from './live-event.service'
import { RunService } from './run.service'
import { RunnerService, RunnerServiceLive } from './runner.service'
import { WorkspaceAccessService } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `rm-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const teamPublic = `${prefix}-team-pub`

const teamPrivate = `${prefix}-team-priv`

const ownerUser = `${prefix}-owner`

const otherUser = `${prefix}-other`

const humanOwner: ActorContext = { actorType: 'human', actorId: ownerUser, userId: ownerUser }

const humanOther: ActorContext = { actorType: 'human', actorId: otherUser, userId: otherUser }

// SAFETY: test double; runner models tests trigger no notification delivery.
const silentNotifications: typeof Notifications.Service = {
  notify: () => Effect.void,
  send: () => Effect.void
} as never

const dbLayer = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

const actorUserId = (actor: ActorContext) => (actor.actorType === 'human' ? actor.userId : '')

const accessSnapshotFor = (actor: ActorContext, workspaceId: string) => {
  if (workspaceId !== workspaceA) return Effect.fail(new ForbiddenError('Workspace access denied'))
  const userId = actorUserId(actor)

  if (userId !== ownerUser && userId !== otherUser) return Effect.fail(new ForbiddenError('Workspace access denied'))
  const role = userId === ownerUser ? ('owner' as const) : ('member' as const)

  return Effect.succeed({
    userId,
    workspaceId,
    workspaceRole: role,
    membershipRole: role,
    teamIds: [teamPublic],
    privateTeamIds: [],
    hasAllTeams: role === 'owner'
  })
}

const accessLayer = Layer.succeed(
  WorkspaceAccessService,
  // SAFETY: test double; listModels invokes only requireWorkspaceMember and requireTeamAccess.
  {
    requireWorkspaceMember: accessSnapshotFor,
    requireTeamAccess: (actor: ActorContext, target: { readonly workspaceId: string; readonly teamId: string }) =>
      Effect.gen(function* () {
        const snapshot = yield* accessSnapshotFor(actor, target.workspaceId)

        if (target.teamId === teamPrivate && actorUserId(actor) !== ownerUser)
          return yield* new ForbiddenError('Private team access denied')

        return snapshot
      }),
    requireWorkspaceAdmin: accessSnapshotFor
  } as never
)

// SAFETY: test double; listModels never invokes RunService.
const noopRunService = Layer.succeed(RunService, {} as never)

// SAFETY: test double; listModels never invokes ContextPackService.
const noopContextPack = Layer.succeed(ContextPackService, {} as never)

const noopNotifications = Layer.succeed(Notifications, silentNotifications)

const serviceLayer = RunnerServiceLive.pipe(
  Layer.provideMerge(LiveEventServiceLive),
  Layer.provide(LiveEventFanoutNoop),
  Layer.provide(accessLayer),
  Layer.provide(noopRunService),
  Layer.provide(noopContextPack),
  Layer.provide(noopNotifications),
  Layer.provideMerge(dbLayer)
)

const capabilities = (
  harnesses: readonly string[],
  harnessModels?: RunnerCapabilities['harnessModels']
): RunnerCapabilities => ({
  harnesses: [...harnesses],
  configWriters: [],
  sandboxBackends: [],
  deliveryTools: [],
  bun: { available: true },
  secretProviderTypes: [],
  ...(harnessModels === undefined ? undefined : { harnessModels })
})

const listedAt = '2026-12-31T12:00:00.000Z'

contract('runners.models real-postgres scoping and aggregation', () => {
  const runtime = ManagedRuntime.make(serviceLayer)

  const seedRunner = (input: {
    readonly id: string
    readonly name: string
    readonly scopeKind: 'workspace' | 'team' | 'personal'
    readonly scopeTeamId?: string
    readonly ownerUserId?: string
    readonly teamAccessMode?: 'all' | 'selected'
    readonly status?: 'active' | 'disabled'
    readonly lastHeartbeatAt: Date
    readonly capabilities: RunnerCapabilities
    readonly disabledHarnesses?: readonly string[]
    readonly disabledModels?: readonly string[]
  }) =>
    Effect.gen(function* () {
      const db = yield* Db
      const agentId = `${input.id}-agent`
      const hostId = `${input.id}-host`

      yield* db.insert(agentHosts).values({
        id: hostId,
        name: input.name,
        userId: input.ownerUserId ?? ownerUser,
        createdAt: input.lastHeartbeatAt,
        updatedAt: input.lastHeartbeatAt
      })

      yield* db.insert(agents).values({
        id: agentId,
        name: input.name,
        hostId,
        publicKey: '{}',
        mode: 'autonomous',
        status: 'active',
        createdAt: input.lastHeartbeatAt,
        updatedAt: input.lastHeartbeatAt
      })

      yield* db.insert(runners).values({
        id: input.id,
        workspaceId: workspaceA,
        name: input.name,
        agentIdentityId: agentId,
        scopeKind: input.scopeKind,
        scopeTeamId: input.scopeTeamId ?? null,
        ownerUserId: input.ownerUserId ?? null,
        teamAccessMode: input.scopeKind === 'team' ? null : (input.teamAccessMode ?? 'all'),
        status: input.status ?? 'active',
        labels: [],
        capabilitiesJson: input.capabilities,
        ...(input.disabledHarnesses !== undefined || input.disabledModels !== undefined
          ? {
              settingsJson: {
                ioConcurrency: 'auto' as const,
                computeConcurrency: 'auto' as const,
                memoryGib: 'auto' as const,
                cpuCores: 'auto' as const,
                priority: 'normal' as const,
                sandbox: 'host' as const,
                checkSandbox: null,
                dockerImage: null,
                checkHosts: [],
                checkDockerImage: null,
                checkRegistryImage: null,
                failedWorkspaceRetentionHours: 0,
                previousHarnesses: [],
                environmentDiskGib: 'auto' as const,
                ...(input.disabledHarnesses === undefined
                  ? undefined
                  : { disabledHarnesses: [...input.disabledHarnesses] }),
                ...(input.disabledModels === undefined ? undefined : { disabledModels: [...input.disabledModels] })
              }
            }
          : undefined),
        problemsJson: [],
        lastHeartbeatAt: input.lastHeartbeatAt,
        createdAt: input.lastHeartbeatAt,
        updatedAt: input.lastHeartbeatAt
      })
    })

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate
        const stale = toDate(now.getTime() - (DefaultRunnerHeartbeatStaleAfterSeconds + 60) * 1000)

        yield* db.insert(organizations).values({
          id: workspaceA,
          name: 'Runner Models Test WS',
          slug: workspaceA,
          createdAt: now
        })
        yield* db.insert(users).values([
          { id: ownerUser, name: 'Owner', email: `${ownerUser}@test.local`, createdAt: now, updatedAt: now },
          { id: otherUser, name: 'Other', email: `${otherUser}@test.local`, createdAt: now, updatedAt: now }
        ])
        yield* db.insert(members).values([
          { id: `${prefix}-m-owner`, organizationId: workspaceA, userId: ownerUser, role: 'owner', createdAt: now },
          { id: `${prefix}-m-other`, organizationId: workspaceA, userId: otherUser, role: 'member', createdAt: now }
        ])
        yield* db.insert(teams).values([
          {
            id: teamPublic,
            organizationId: workspaceA,
            name: 'Public Team',
            visibility: 'workspace',
            createdAt: now,
            updatedAt: now
          },
          {
            id: teamPrivate,
            organizationId: workspaceA,
            name: 'Private Team',
            visibility: 'private',
            createdAt: now,
            updatedAt: now
          }
        ])

        // 1. Workspace all-teams runner (online)
        yield* seedRunner({
          id: `${prefix}-ws-all`,
          name: 'ws-all',
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          lastHeartbeatAt: now,
          disabledModels: ['antigravity/disabled-model', 'disabled-bare'],
          capabilities: capabilities(
            ['antigravity', 'pi', 'codex'],
            [
              {
                harness: 'antigravity',
                listedAt,
                models: [
                  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon' },
                  { id: 'disabled-model', label: 'Disabled' }
                ]
              },
              {
                harness: 'pi',
                listedAt,
                models: [{ id: 'anthropic/claude-opus-4-6', contextWindow: 200_000 }]
              },
              { harness: 'codex', listedAt, models: 'unknown', why: 'no_list_command' }
            ]
          )
        })

        // 2. Workspace selected-teams runner granted to teamPublic
        yield* seedRunner({
          id: `${prefix}-ws-sel`,
          name: 'ws-selected',
          scopeKind: 'workspace',
          teamAccessMode: 'selected',
          lastHeartbeatAt: now,
          capabilities: capabilities(
            ['antigravity', 'claude'],
            [
              {
                harness: 'antigravity',
                listedAt,
                models: [
                  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon' },
                  { id: 'gemini-4-argon', label: 'Gemini 4 Argon' }
                ]
              }
              // claude intentionally omitted to test older Runner missing harnessModels entry
            ]
          )
        })

        // 3. Team-owned runner for teamPublic
        yield* seedRunner({
          id: `${prefix}-team-own`,
          name: 'team-pub-runner',
          scopeKind: 'team',
          scopeTeamId: teamPublic,
          lastHeartbeatAt: now,
          capabilities: capabilities(
            ['pi'],
            [{ harness: 'pi', listedAt, models: [{ id: 'google/gemini-2.5-pro', contextWindow: 1_000_000 }] }]
          )
        })

        // 4. Personal runner owned by ownerUser (teamAccess: all)
        yield* seedRunner({
          id: `${prefix}-personal-owner`,
          name: 'owner-laptop',
          scopeKind: 'personal',
          ownerUserId: ownerUser,
          teamAccessMode: 'all',
          lastHeartbeatAt: now,
          capabilities: capabilities(
            ['antigravity'],
            [{ harness: 'antigravity', listedAt, models: [{ id: 'owner-only-model', label: 'Owner Only' }] }]
          )
        })

        // 5. Personal runner owned by otherUser (selected, granted to teamPublic)
        yield* seedRunner({
          id: `${prefix}-personal-other-granted`,
          name: 'other-granted',
          scopeKind: 'personal',
          ownerUserId: otherUser,
          teamAccessMode: 'selected',
          lastHeartbeatAt: now,
          capabilities: capabilities(
            ['pi'],
            [{ harness: 'pi', listedAt, models: [{ id: 'openai/gpt-5', contextWindow: 400_000 }] }]
          )
        })

        // 6. Offline workspace runner (must always be excluded)
        yield* seedRunner({
          id: `${prefix}-offline`,
          name: 'ws-offline',
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          lastHeartbeatAt: stale,
          capabilities: capabilities(
            ['antigravity'],
            [{ harness: 'antigravity', listedAt, models: [{ id: 'offline-ghost' }] }]
          )
        })

        // 7. Disabled workspace runner (must always be excluded)
        yield* seedRunner({
          id: `${prefix}-disabled`,
          name: 'ws-disabled',
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          status: 'disabled',
          lastHeartbeatAt: now,
          capabilities: capabilities(
            ['antigravity'],
            [{ harness: 'antigravity', listedAt, models: [{ id: 'disabled-ghost' }] }]
          )
        })

        yield* db.insert(runnerTeamGrants).values([
          {
            id: `${prefix}-grant-ws`,
            workspaceId: workspaceA,
            runnerId: `${prefix}-ws-sel`,
            teamId: teamPublic,
            createdAt: now
          },
          {
            id: `${prefix}-grant-personal`,
            workspaceId: workspaceA,
            runnerId: `${prefix}-personal-other-granted`,
            teamId: teamPublic,
            createdAt: now
          }
        ])
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db.delete(runnerTeamGrants).where(eq(runnerTeamGrants.workspaceId, workspaceA))
          yield* db.delete(runners).where(eq(runners.workspaceId, workspaceA))
          yield* db.delete(agentHosts).where(eq(agentHosts.userId, ownerUser))
          yield* db.delete(agentHosts).where(eq(agentHosts.userId, otherUser))
          yield* db.delete(teams).where(eq(teams.organizationId, workspaceA))
          yield* db.delete(members).where(eq(members.organizationId, workspaceA))
          yield* db.delete(organizations).where(eq(organizations.id, workspaceA))
          yield* db.delete(users).where(eq(users.id, ownerUser))
          yield* db.delete(users).where(eq(users.id, otherUser))
        })
      )
      .then(() => runtime.dispose())
  )

  it('scopes workspace view to workspace-all + caller personal online runners, excluding offline/disabled/unowned', () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const service = yield* RunnerService

        if (service.listModels === undefined) return yield* Effect.die('listModels missing')

        const ownerView = yield* service.listModels(humanOwner, workspaceA)
        const agy = ownerView.harnesses.find(h => h.harness === 'antigravity')
        const pi = ownerView.harnesses.find(h => h.harness === 'pi')
        const codex = ownerView.harnesses.find(h => h.harness === 'codex')

        expect(agy?.models.map(m => m.id)).toEqual(['gemini-4-neon-medium', 'owner-only-model'])
        expect(pi?.models.map(m => m.id)).toEqual(['anthropic/claude-opus-4-6'])
        expect(codex?.unknownOn).toEqual([
          { runnerId: `${prefix}-ws-all`, name: 'ws-all', listedAt, why: 'no_list_command' }
        ])

        const otherView = yield* service.listModels(humanOther, workspaceA)
        const otherAgy = otherView.harnesses.find(h => h.harness === 'antigravity')
        const otherPi = otherView.harnesses.find(h => h.harness === 'pi')

        expect(otherAgy?.models.map(m => m.id)).toEqual(['gemini-4-neon-medium'])
        expect(otherPi?.models.map(m => m.id)).toEqual(['anthropic/claude-opus-4-6', 'openai/gpt-5'])
      })
    ))

  it('scopes team view to include granted workspace/personal runners and team-owned runners, and enforces private team authz', () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const service = yield* RunnerService

        if (service.listModels === undefined) return yield* Effect.die('listModels missing')
        const teamView = yield* service.listModels(humanOwner, workspaceA, { teamId: teamPublic })

        expect(teamView.teamId).toBe(teamPublic)
        const agy = teamView.harnesses.find(h => h.harness === 'antigravity')
        const pi = teamView.harnesses.find(h => h.harness === 'pi')
        const claude = teamView.harnesses.find(h => h.harness === 'claude')

        expect(agy?.models.find(m => m.id === 'gemini-4-neon-medium')?.runners.map(r => r.name)).toEqual([
          'ws-all',
          'ws-selected'
        ])
        expect(agy?.models.map(m => m.id)).toEqual(['gemini-4-argon', 'gemini-4-neon-medium', 'owner-only-model'])
        expect(pi?.models.map(m => m.id)).toEqual([
          'anthropic/claude-opus-4-6',
          'google/gemini-2.5-pro',
          'openai/gpt-5'
        ])
        expect(claude?.unknownOn).toEqual([{ runnerId: `${prefix}-ws-sel`, name: 'ws-selected' }])

        const denied = yield* Effect.flip(service.listModels(humanOther, workspaceA, { teamId: teamPrivate }))

        expect(denied).toBeInstanceOf(NotFoundError)
      })
    ))
})
