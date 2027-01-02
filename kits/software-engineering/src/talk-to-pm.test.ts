import { describe, expect, it } from 'bun:test'
import { type PmConversationGrounds, testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { readFileSync } from 'node:fs'
import talkToPm from './talk-to-pm'

const action = (kind: string, reason: string) => ({
  v: 1 as const,
  at: '2026-12-11T10:00:00.000Z',
  kind,
  subject: { type: 'mission' as const, id: 'mission-1' },
  reason
})

const memories = [{ id: 'memory-1', content: 'Ship the PM before the API.' }]

const vision: PmConversationGrounds = {
  _tag: 'Vision',
  vision: { id: 'vision-1', name: 'Calm delivery', status: 'active' },
  measures: [
    {
      id: 'measure-1',
      name: 'Build finish rate',
      unit: '%',
      direction: 'up',
      target: 95,
      values: [
        { value: 81, at: '2026-12-11T09:00:00.000Z' },
        { value: 70, at: '2026-12-10T09:00:00.000Z' }
      ]
    }
  ],
  memories,
  pm: {
    state: 'running',
    runId: 'pm-run-1',
    actions: [
      action('child_started', 'Mission Stable API is active'),
      {
        ...action('moved', ''),
        fact: { kind: 'moved', taskId: 'task-7', toStateId: 'ready', cause: { kind: 'nothing-blocks' } }
      },
      {
        ...action('child_retried', 'Its build failed once'),
        failure: { runId: 'child-run-1', summary: 'Tests\nfailed' }
      }
    ]
  },
  proposals: [
    {
      proposalId: 'proposal-1',
      revision: 2,
      status: 'in_review',
      ours: true,
      mission: {
        name: 'Faster builds',
        promise: 'Builds finish within ten minutes.',
        scope: { in: [], out: [] },
        rationale: 'Serves Build finish rate.',
        measureIds: ['measure-1'],
        rank: 1,
        teamId: 'team-1'
      }
    }
  ]
}

const mission = (
  pm: PmConversationGrounds['pm'],
  served?: { readonly id: string; readonly name: string } | { readonly hidden: true }
): PmConversationGrounds => ({
  _tag: 'Mission',
  mission: { id: 'mission-1', name: 'Stable API', status: 'active', promise: 'The API stays stable.' },
  ...(served === undefined ? undefined : { vision: served }),
  tasks: [{ key: 'KIT-1', title: 'Pin the schema', state: 'started' }],
  memories,
  pm
})

const talk = (input: { readonly visionId: string } | { readonly missionId: string }, grounds: PmConversationGrounds) =>
  Effect.runPromise(
    testLoop(talkToPm, {
      input,
      hostSteps: { grounds },
      conversations: { talk: { output: { summary: 'Wrote a standing order.' } } }
    })
  )

const memoryGrants = (subject: string) =>
  ['memories.create', 'memories.propose', 'memories.edit', 'memories.deprecate'].map(
    operation => `${operation} ${subject}`
  )

describe('talk-to-pm', () => {
  it('talks about a Vision from its measures, Memory, PM actions and open Proposals, granting its Proposals, Memory, shape and a steer to its PM Run', async () => {
    const ran = await talk({ visionId: 'vision-1' }, vision)
    const [conversation] = ran.conversations

    expect(ran.result).toEqual(Exit.succeed({ status: 'talked', summary: 'Wrote a standing order.' }))
    expect(ran.steps.find(step => step.name === 'grounds')?.kind).toBe('pm_conversation_grounds')
    expect(conversation?.agent).toBe('pm')
    expect(conversation?.prompt).toContain('Vision Calm delivery (vision-1)')
    expect(conversation?.prompt).toContain('Build finish rate (measure-1): target 95 %')
    expect(conversation?.prompt).toContain('latest 81 at 2026-12-11T09:00:00.000Z')
    expect(conversation?.prompt).toContain('- Ship the PM before the API. (memory-1)')
    expect(conversation?.prompt).toContain('The PM is running, as Run pm-run-1')
    expect(conversation?.prompt).toContain('child_started mission mission-1: Mission Stable API is active')
    expect(conversation?.prompt).toContain(
      'child_retried mission mission-1: Its build failed once (original failure: Child Run child-run-1: Tests\\u000afailed)'
    )
    expect(conversation?.prompt).toContain('Faster builds (proposal-1, revision 2, in_review, filed by its PM)')
    expect(conversation?.grants).toEqual([
      'proposals.proposeMission vision:vision-1',
      'proposals.reviseMission vision:vision-1',
      ...memoryGrants('vision:vision-1'),
      'visions.pm.shape vision:vision-1',
      'runs.steer run:pm-run-1'
    ])
  })

  it("talks about a Mission under a Vision from its Promise, Tasks, Memory, Vision and Child Run's actions, granting Memory about it and a steer to its Vision's PM Run, and no Proposals", async () => {
    const ran = await talk(
      { missionId: 'mission-1' },
      mission(
        { state: 'running', runId: 'vision-pm-run', actions: [action('gate_started', 'Its gate Task is ready')] },
        { id: 'vision-1', name: 'Calm delivery' }
      )
    )

    const [conversation] = ran.conversations

    expect(conversation?.prompt).toContain('Mission Stable API (mission-1)')
    expect(conversation?.prompt).toContain('serves the Vision Calm delivery (vision-1)')
    expect(conversation?.prompt).toContain('The API stays stable.')
    expect(conversation?.prompt).toContain('- KIT-1 Pin the schema: started')
    expect(conversation?.prompt).toContain('- Ship the PM before the API. (memory-1)')
    expect(conversation?.prompt).toContain('gate_started mission mission-1: Its gate Task is ready')
    expect(conversation?.grants).toEqual([...memoryGrants('mission:mission-1'), 'runs.steer run:vision-pm-run'])
  })

  it("tells the person to turn on the Vision's PM for a Mission under a Vision whose PM is off, and grants no steer", async () => {
    const ran = await talk(
      { missionId: 'mission-1' },
      mission({ state: 'off', actions: [] }, { id: 'vision-1', name: 'Calm delivery' })
    )

    const [conversation] = ran.conversations

    expect(conversation?.prompt).toContain('serves the Vision Calm delivery (vision-1), whose PM is off')
    expect(conversation?.prompt).toContain("driven by its Vision's PM, which they turn on with kitman pm on vision-1")
    expect(conversation?.grants).toEqual(memoryGrants('mission:mission-1'))
  })

  it("says a Mission serves a Vision the person cannot see and that its PM's state is unavailable, without calling it standalone or off, and grants no steer", async () => {
    const ran = await talk({ missionId: 'mission-1' }, mission({ state: 'off', actions: [] }, { hidden: true }))

    const [conversation] = ran.conversations

    expect(conversation?.prompt).toContain('serves a Vision the person cannot see')
    expect(conversation?.prompt).toContain("Its PM's state is not visible to the person")
    expect(conversation?.prompt).not.toContain('standalone')
    expect(conversation?.prompt).not.toContain('The PM is off')
    expect(conversation?.prompt).not.toContain('kitman pm on')
    expect(conversation?.grants).toEqual(memoryGrants('mission:mission-1'))
  })

  it('talks about a standalone Mission with its PM on, granting Memory about it and a steer to its own PM Run', async () => {
    const ran = await talk(
      { missionId: 'mission-1' },
      mission({ state: 'paused', runId: 'mission-pm-run', actions: [action('child_paused', 'Its Mission was paused')] })
    )

    const [conversation] = ran.conversations

    expect(conversation?.prompt).toContain('standalone Mission')
    expect(conversation?.prompt).toContain('The PM is paused, as Run mission-pm-run')
    expect(conversation?.prompt).toContain('child_paused mission mission-1: Its Mission was paused')
    expect(conversation?.grants).toEqual([...memoryGrants('mission:mission-1'), 'runs.steer run:mission-pm-run'])
  })

  it('talks about a standalone Mission with its PM off: says so, offers Memory or kitman pm on, and grants no steer', async () => {
    const ran = await talk({ missionId: 'mission-1' }, mission({ state: 'off', actions: [] }))
    const [conversation] = ran.conversations

    expect(conversation?.prompt).toContain('The PM is off')
    expect(conversation?.prompt).toContain('standing order (Memory about this Mission)')
    expect(conversation?.prompt).toContain('kitman pm on mission-1')
    expect(conversation?.grants).toEqual(memoryGrants('mission:mission-1'))
    expect(conversation?.grants?.some(grant => grant.startsWith('runs.steer'))).toBe(false)

    const skill = readFileSync(new URL('../skills/pm/SKILL.md', import.meta.url), 'utf8')

    expect(skill).toContain('A redirection then becomes Memory')
  })

  it('ends when the conversation ends without a summary, and refuses an Input naming neither or both subjects', async () => {
    const ended = await Effect.runPromise(
      testLoop(talkToPm, {
        input: { visionId: 'vision-1' },
        hostSteps: { grounds: vision },
        conversations: { talk: { ended: true } }
      })
    )

    expect(ended.result).toEqual(Exit.succeed({ status: 'ended' }))

    const neither = await Effect.runPromise(testLoop(talkToPm, { input: {} }))

    expect(Exit.isFailure(neither.result)).toBe(true)
    expect(neither.conversations).toEqual([])
  })
})
