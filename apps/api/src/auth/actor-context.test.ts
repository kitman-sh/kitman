import { describe, expect, test } from 'vitest'
import { oauthUserInfoToActorContext, taskActor, teamReaderOf } from './actor-context'

describe('oauthUserInfoToActorContext', () => {
  test('returns null for malformed userinfo responses', () => {
    expect(oauthUserInfoToActorContext(undefined)).toBeNull()
    expect(oauthUserInfoToActorContext({ sub: '' })).toBeNull()
    expect(oauthUserInfoToActorContext({ sub: 123 })).toBeNull()
  })

  test('converts OAuth userinfo subjects to human actors', () => {
    expect(oauthUserInfoToActorContext({ sub: 'human-1' })).toEqual({
      actorType: 'human',
      actorId: 'human-1',
      userId: 'human-1',
      credentialType: 'human_oauth'
    })
  })

  test("carries the person's name and email from userinfo", () => {
    expect(oauthUserInfoToActorContext({ sub: 'human-1', name: 'Ada', email: 'ada@example.test' })).toEqual({
      actorType: 'human',
      actorId: 'human-1',
      userId: 'human-1',
      displayName: 'Ada',
      email: 'ada@example.test',
      credentialType: 'human_oauth'
    })
  })

  test("carries the person's time zone from the zoneinfo claim", () => {
    expect(oauthUserInfoToActorContext({ sub: 'human-1', zoneinfo: 'Europe/Copenhagen' })).toEqual({
      actorType: 'human',
      actorId: 'human-1',
      userId: 'human-1',
      timezone: 'Europe/Copenhagen',
      credentialType: 'human_oauth'
    })
  })
})

describe('taskActor', () => {
  test('records a delegated tool as an agent acting for its person', () => {
    expect(
      taskActor({ actorType: 'delegated_agent', actorId: 'tool-1', delegatedByUserId: 'ada', toolName: 'codex' })
    ).toEqual({ type: 'agent', id: 'tool-1', onBehalfOf: 'ada' })
    expect(taskActor({ actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1' })).toEqual({
      type: 'agent',
      id: 'agent-1'
    })
  })
})

describe('teamReaderOf', () => {
  const agent = { actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1' } as const

  test('reads for a person, for a personal Runner’s owner, and otherwise for nobody', () => {
    expect(teamReaderOf({ actorType: 'human', actorId: 'u', userId: 'u' })).toEqual({ person: 'u' })
    expect(teamReaderOf({ ...agent, runnerId: 'r', ownerUserId: 'u' })).toEqual({ person: 'u' })
    expect(teamReaderOf({ ...agent, runnerId: 'r' })).toEqual({ person: undefined, runner: 'r' })
    expect(teamReaderOf(agent)).toEqual({ person: undefined })
  })
})
