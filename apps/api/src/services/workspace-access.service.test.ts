import { describe, expect, test, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import {
  agentWorkspaceAccess,
  agentWorkspaceSnapshot,
  humanUserIdForSelfJoin,
  requireTeamContentAccessForActor,
  requireWorkspaceOwnerOrAdminForActor
} from './workspace-access.service'

describe('Team content access', () => {
  const actor: ActorContext = { actorType: 'human', actorId: 'user-1', userId: 'user-1' }

  it.effect("opens a Team's content to any member of its Workspace", () =>
    Effect.gen(function* () {
      const checked: string[] = []

      yield* requireTeamContentAccessForActor(
        {
          requireWorkspaceMember: (_actor, workspaceId) => {
            checked.push(workspaceId)

            return Effect.succeed({ workspaceRole: 'member' })
          }
        },
        actor,
        { workspaceId: 'workspace-1', teamId: undefined }
      )

      expect(checked).toEqual(['workspace-1'])
    })
  )

  it.effect('refuses someone outside the Workspace', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        requireTeamContentAccessForActor(
          { requireWorkspaceMember: () => Effect.fail(new ForbiddenError('Workspace membership required')) },
          actor,
          { workspaceId: 'workspace-1', teamId: undefined }
        )
      )

      expect(error).toBeInstanceOf(ForbiddenError)
    })
  )
})

describe('agent workspace access policy', () => {
  const boundAgent: ActorContext = {
    actorType: 'agent',
    actorId: 'agent-1',
    agentId: 'agent-1',
    workspaceId: 'workspace-1',
    activeWorkspaceId: 'workspace-1'
  }

  test('accepts an agent Kitman bound to the requested workspace, with no Workspace role', () => {
    expect(agentWorkspaceSnapshot(boundAgent, 'workspace-1')).toEqual({})
  })

  it.effect('refuses owner and admin checks to an agent bound to the workspace', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        requireWorkspaceOwnerOrAdminForActor(
          {
            requireWorkspaceMember: (actor, workspaceId) =>
              Effect.sync(() => agentWorkspaceSnapshot(actor, workspaceId) ?? {})
          },
          boundAgent,
          'workspace-1'
        )
      )

      expect(error).toBeInstanceOf(ForbiddenError)
    })
  )

  test('refuses an agent with no Kitman binding', () => {
    const actor: ActorContext = { actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1' }

    expect(() => agentWorkspaceSnapshot(actor, 'workspace-1')).toThrow('Workspace membership required')
  })

  it.effect('refuses an agent of another Workspace as a typed failure', () =>
    Effect.gen(function* () {
      const actor: ActorContext = {
        actorType: 'agent',
        actorId: 'agent-1',
        agentId: 'agent-1',
        workspaceId: 'workspace-2'
      }

      expect(yield* Effect.flip(agentWorkspaceAccess(actor, 'workspace-1'))).toBeInstanceOf(ForbiddenError)
      expect(yield* agentWorkspaceAccess(boundAgent, 'workspace-1')).toEqual({})
    })
  )

  test('rejects autonomous agents outside the requested workspace', () => {
    const actor: ActorContext = {
      actorType: 'agent',
      actorId: 'agent-1',
      agentId: 'agent-1',
      workspaceId: 'workspace-2'
    }

    expect(() => agentWorkspaceSnapshot(actor, 'workspace-1')).toThrow('Workspace membership required')
  })
})

describe('workspace team self-join actor resolution', () => {
  test('uses direct human user id for self-join', () => {
    const actor: ActorContext = { actorType: 'human', actorId: 'user-1', userId: 'user-1' }

    expect(humanUserIdForSelfJoin(actor)).toBe('user-1')
  })

  test('uses delegating human user id for delegated tool self-join', () => {
    const actor: ActorContext = {
      actorType: 'delegated_agent',
      actorId: 'tool-1',
      delegatedByUserId: 'user-1',
      toolName: 'OpenCode'
    }

    expect(humanUserIdForSelfJoin(actor)).toBe('user-1')
  })

  test('rejects autonomous agents for human self-join', () => {
    const actor: ActorContext = { actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1' }

    expect(() => humanUserIdForSelfJoin(actor)).toThrow('Human self-join actor required')
  })
})
