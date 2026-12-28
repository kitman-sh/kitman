import { describe, expect, it } from '@effect/vitest'
import { agentSessionHeader } from '@kitman/core/persons-decision'
import * as Effect from 'effect/Effect'
import { ForbiddenError } from '../http-error'
import { StepCredentialHeader } from '../routes/step-attempts'
import { AgentBindings, agentSessionActor, type AgentBinding } from './agent-actor'

const withBindings = (binding: AgentBinding | undefined, asked: Array<readonly [string, string | undefined]> = []) =>
  Effect.provideService(
    AgentBindings,
    AgentBindings.of({
      holdsRunner: () => Effect.succeed(true),
      find: (agentId, runnerId) =>
        Effect.sync(() => {
          asked.push([agentId, runnerId])

          return binding
        })
    })
  )

const ownerMetadata = { workspaceId: 'workspace-1', workspaceRole: 'owner', runnerId: 'runner-1' }

describe('agentSessionActor', () => {
  it.effect('resolves no actor from a malformed session', () =>
    Effect.gen(function* () {
      for (const session of [null, {}, { agent: { id: 123 } }, { agent: { id: 'agent-1', mode: 'delegated' } }])
        expect(yield* agentSessionActor(session, new Headers()).pipe(withBindings(undefined))).toBeNull()
    })
  )

  it.effect('gives a delegated tool its person and name, and no Workspace from metadata', () =>
    Effect.gen(function* () {
      const actor = yield* agentSessionActor(
        {
          user: { id: 'user-1' },
          agent: {
            id: 'agent-1',
            name: 'OpenCode',
            mode: 'delegated',
            metadata: ownerMetadata,
            capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
          }
        },
        new Headers()
      ).pipe(withBindings({ workspaceId: 'workspace-2' }))

      expect(actor).toEqual({
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        toolName: 'OpenCode',
        credentialType: 'agent_auth'
      })
    })
  )

  it.effect(
    'names the session its client sends, unless that is no plain id, and whether a Step credential comes with it',
    () =>
      Effect.gen(function* () {
        const session = {
          user: { id: 'user-1' },
          agent: {
            id: 'agent-1',
            mode: 'delegated',
            capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
          }
        }

        const actorWith = (headers: Record<string, string>) =>
          agentSessionActor(session, new Headers(headers)).pipe(withBindings(undefined))

        expect(yield* actorWith({ [agentSessionHeader]: 'session-1' })).toMatchObject({ sessionId: 'session-1' })
        expect(yield* actorWith({ [agentSessionHeader]: '<b>session</b>' })).not.toHaveProperty('sessionId')
        expect(yield* actorWith({})).not.toHaveProperty('inStep')
        expect(yield* actorWith({ [StepCredentialHeader]: 'step' })).toMatchObject({ inStep: true })
      })
  )

  it.effect(
    'refuses a delegated tool the Kitman API without an active kitman_api grant, but not capability execution',
    () =>
      Effect.gen(function* () {
        const session = {
          user: { id: 'user-1' },
          agent: {
            id: 'agent-1',
            name: 'Tool',
            mode: 'delegated',
            capabilityGrants: [
              { capability: 'kitman_api', status: 'revoked' },
              { capability: 'kitman_get_task', status: 'active' }
            ]
          }
        }

        const refused = yield* Effect.flip(agentSessionActor(session, new Headers()).pipe(withBindings(undefined)))

        expect(refused).toBeInstanceOf(ForbiddenError)
        expect(refused.message).toContain('kitman mcp setup')

        expect(
          yield* agentSessionActor(session, new Headers(), 'capability').pipe(withBindings(undefined))
        ).toMatchObject({ actorType: 'delegated_agent', actorId: 'agent-1' })
      })
  )

  it.effect(
    'gives an autonomous agent with no Kitman binding no Workspace, role or Runner, whatever its metadata says',
    () =>
      Effect.gen(function* () {
        const actor = yield* agentSessionActor(
          { agent: { id: 'agent-1', mode: 'autonomous', metadata: ownerMetadata } },
          new Headers()
        ).pipe(withBindings(undefined))

        expect(actor).toEqual({
          actorType: 'agent',
          actorId: 'agent-1',
          agentId: 'agent-1',
          credentialType: 'agent_auth'
        })
      })
  )

  it.effect("takes an autonomous agent's Workspace and Runner from its binding, for the Runner the request names", () =>
    Effect.gen(function* () {
      const asked: Array<readonly [string, string | undefined]> = []

      const actor = yield* agentSessionActor(
        { agent: { id: 'agent-1', mode: 'autonomous' } },
        new Headers({ 'x-kitman-runner-id': 'runner-7' })
      ).pipe(withBindings({ workspaceId: 'workspace-7', runnerId: 'runner-7' }, asked))

      expect(asked).toEqual([['agent-1', 'runner-7']])
      expect(actor).toEqual({
        actorType: 'agent',
        actorId: 'agent-1',
        agentId: 'agent-1',
        credentialType: 'agent_auth',
        runnerId: 'runner-7',
        workspaceId: 'workspace-7',
        activeWorkspaceId: 'workspace-7'
      })
    })
  )

  it.effect('refuses a session whose binding refuses the Runner it names', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        agentSessionActor({ agent: { id: 'agent-1', mode: 'autonomous' } }, new Headers()).pipe(
          Effect.provideService(
            AgentBindings,
            AgentBindings.of({
              holdsRunner: () => Effect.succeed(true),
              find: () => Effect.fail(new ForbiddenError('Runner credential required'))
            })
          )
        )
      )

      expect(refused).toBeInstanceOf(ForbiddenError)
    })
  )
})
