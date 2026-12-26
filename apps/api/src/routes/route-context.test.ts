import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from 'vitest'
import { TeamReader } from '@kitman/db/team-reader'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { createAuthenticatedRouteContextParser, createPublicRouteContextParser } from './route-context'

describe('route context parsers', () => {
  type PublicTestRouteContext = { readonly run: RunEffect<never> }

  type AuthenticatedTestRouteContext = PublicTestRouteContext & {
    readonly actor: ActorContext
  }

  const run = Effect.runPromiseWith(Context.empty())

  it('returns validated public route capabilities', () => {
    const parse = createPublicRouteContextParser<PublicTestRouteContext>()

    expect(parse(run)).toEqual({ run })
  })

  it.each([
    {
      actor: { actorType: 'human', actorId: 'user-1', userId: 'user-1', credentialType: 'human_session' },
      reader: { person: 'user-1' }
    },
    {
      actor: {
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        toolName: 'OpenCode',
        credentialType: 'agent_auth'
      },
      reader: { person: 'user-1' }
    },
    {
      actor: { actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1', runnerId: 'runner-1' },
      reader: { person: undefined, runner: 'runner-1' }
    },
    { actor: { actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1' }, reader: { person: undefined } }
  ] as const)(
    'returns a validated $actor.actorType route identity that reads Teams as $reader',
    ({ actor, reader }) => {
      const parse = createAuthenticatedRouteContextParser<AuthenticatedTestRouteContext>()
      const parsed = parse(actor, run)

      expect(parsed.actor).toEqual(actor)

      return expect(parsed.run(Effect.service(TeamReader))).resolves.toEqual(reader)
    }
  )

  it('rejects a route context without the effect runner', () => {
    const parse = createPublicRouteContextParser<PublicTestRouteContext>()

    expect(() => parse(undefined)).toThrow('Route context is missing run')
  })

  it('rejects a malformed authenticated actor', () => {
    const parse = createAuthenticatedRouteContextParser<AuthenticatedTestRouteContext>()

    expect(() => parse({ actorType: 'human', actorId: 'user-1' }, run)).toThrow('Route context has an invalid actor')
  })

  it('rejects actor identity fields inherited through a prototype', () => {
    const parse = createAuthenticatedRouteContextParser<AuthenticatedTestRouteContext>()
    const actor = Object.create({ actorType: 'human', actorId: 'user-1', userId: 'user-1' })

    expect(() => parse(actor, run)).toThrow('Route context has an invalid actor')
  })
})
