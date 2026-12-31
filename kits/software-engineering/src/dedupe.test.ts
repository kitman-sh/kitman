import { describe, expect, it } from 'bun:test'
import {
  resolveAgent,
  resolveAgentRules,
  type AgentListing,
  type AgentRule,
  type SimilarItem,
  type SimilarResult
} from '@kitman/core'
import { OutputInvalid, testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import config from '../kitman.config'
import dedupe, { dedupeJudgeOutputSchema } from './dedupe'

const makeSimilarPage = (items: readonly SimilarItem[]): SimilarResult => ({
  items,
  mode: 'lexical_only',
  lexicalReason: 'no_embedder',
  pageInfo: { limit: 24, hasNextPage: false }
})

const candidateA: SimilarItem = {
  kind: 'task',
  id: 'task-cand-a',
  title: 'Login fails on Safari',
  owner: { kind: 'team', teamId: 'team-1' },
  link: '/work/tasks/ENG-10',
  matchedBy: 'lexical',
  rank: 1
}

const candidateB: SimilarItem = {
  kind: 'task',
  id: 'task-cand-b',
  title: 'Session cookie expires early',
  owner: { kind: 'team', teamId: 'team-1' },
  link: '/work/tasks/ENG-11',
  matchedBy: 'lexical',
  rank: 2
}

describe('dedupe Loop', () => {
  it('ships off by default with opt-in triage triggers only and no write/network capabilities', () => {
    expect(dedupe.id).toBe('dedupe')
    expect(dedupe.checkout).toBe('none')
    expect(dedupe.capabilities).toEqual(['agent_work'])
    expect(dedupe.agents).toEqual({ judge: 'dedupe-judge' })
    expect(dedupe.when).toEqual([
      {
        name: 'created-in-triage',
        event: 'task.created',
        filter: { stateCategory: 'triage' },
        input: { taskId: 'taskId', teamId: 'teamId' },
        optIn: true,
        description: expect.any(String)
      },
      {
        name: 'moved-to-triage',
        event: 'task.state_changed',
        filter: {
          stateCategory: 'triage',
          previousCategory: ['backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate']
        },
        input: { taskId: 'taskId', teamId: 'teamId' },
        optIn: true,
        description: expect.any(String)
      }
    ])

    const judgeAgent = config.agents?.['dedupe-judge']

    expect(judgeAgent).toBeDefined()
    expect(judgeAgent?.role).toBe('judge')
    expect(judgeAgent?.toolless).toBe(true)
    expect(judgeAgent?.webSearch).toBeUndefined()
    expect(judgeAgent?.tools).toBeUndefined()
    expect(judgeAgent?.network).toBeUndefined()
    expect(judgeAgent?.sandbox).toBeUndefined()
  })

  it('produces one suggestion per candidate with verdict and reason when created or moved into Triage', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const similarRequests: unknown[] = []
        const suggestRequests: unknown[] = []

        const ran = yield* testLoop(dedupe, {
          input: { taskId: 'task-new', teamId: 'team-1' },
          context: {
            task: {
              id: 'task-new',
              key: 'ENG-42',
              title: 'Safari login broken',
              type: { id: 'type-bug', name: 'Bug' }
            }
          },
          activities: {
            similar: {
              run: request =>
                Effect.sync(() => {
                  similarRequests.push(request)

                  return makeSimilarPage([
                    { ...candidateA, id: 'task-new', rank: 1 },
                    { ...candidateA, rank: 2 },
                    { ...candidateB, rank: 3 }
                  ])
                })
            },
            suggestRelations: {
              run: request =>
                Effect.sync(() => {
                  suggestRequests.push(request)

                  return {
                    suggestions: request.suggestions.map(entry => ({
                      candidateTaskId: entry.candidateTaskId,
                      verdict: entry.verdict,
                      reason: entry.reason,
                      state: 'open' as const
                    }))
                  }
                })
            }
          },
          outputs: {
            judge: [
              { candidateTaskId: 'task-cand-a', verdict: 'duplicate_of', reason: 'Same Safari login failure' },
              { candidateTaskId: 'task-cand-b', verdict: 'related', reason: 'Both touch authentication session flow' }
            ]
          }
        })

        expect(ran.result).toEqual(
          Exit.succeed({
            status: 'suggested',
            taskId: 'task-new',
            suggestions: [
              {
                candidateTaskId: 'task-cand-a',
                verdict: 'duplicate_of',
                reason: 'Same Safari login failure',
                state: 'open'
              },
              {
                candidateTaskId: 'task-cand-b',
                verdict: 'related',
                reason: 'Both touch authentication session flow',
                state: 'open'
              }
            ]
          })
        )

        expect(similarRequests).toEqual([
          { scope: { teamId: 'team-1' }, to: { kind: 'task', id: 'task-new' }, kinds: ['task'] }
        ])
        expect(suggestRequests).toEqual([
          {
            taskId: 'task-new',
            suggestions: [
              { candidateTaskId: 'task-cand-a', verdict: 'duplicate_of', reason: 'Same Safari login failure' },
              { candidateTaskId: 'task-cand-b', verdict: 'related', reason: 'Both touch authentication session flow' }
            ]
          }
        ])

        // Only similar, agent judge, and suggestRelations ran — no relation/state mutation steps.
        expect(ran.steps.map(step => step.kind)).toEqual(['similar', 'agent_work', 'suggest_relations'])
        expect(ran.agentLaunches[0]?.agent).toBe('dedupe-judge')
        expect(ran.agentLaunches[0]?.prompt).toContain('ENG-42')
        expect(ran.agentLaunches[0]?.prompt).toContain('Safari login broken')
        expect(ran.agentLaunches[0]?.prompt).toContain('task-cand-a')
        expect(ran.agentLaunches[0]?.prompt).toContain('task-cand-b')
      })
    ))

  it('skips the judge and suggestRelations when similar returns no candidate Tasks', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* testLoop(dedupe, {
          input: { taskId: 'task-new', teamId: 'team-1' },
          context: {},
          activities: {
            similar: { run: () => Effect.succeed(makeSimilarPage([])) }
          }
        })

        expect(ran.result).toEqual(Exit.succeed({ status: 'no_candidates', taskId: 'task-new', suggestions: [] }))
        expect(ran.agentLaunches).toEqual([])
        expect(ran.steps.map(step => step.kind)).toEqual(['similar'])
      })
    ))

  it('refuses judge output naming a non-candidate or an invalid verdict via schema validation', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const schema = dedupeJudgeOutputSchema([candidateA, candidateB])

        const nonCandidate = yield* Effect.flip(
          Schema.decodeEffect(schema)([
            { candidateTaskId: 'task-fabricated', verdict: 'duplicate_of', reason: 'Not in list' }
          ])
        )

        const badVerdict = yield* Effect.flip(
          Schema.decodeUnknownEffect(schema)([
            { candidateTaskId: 'task-cand-a', verdict: 'maybe', reason: 'Unsupported verdict' }
          ])
        )

        expect(nonCandidate).toBeDefined()
        expect(badVerdict).toBeDefined()

        const ranNonCandidate = yield* testLoop(dedupe, {
          input: { taskId: 'task-new', teamId: 'team-1' },
          context: {},
          activities: {
            similar: { run: () => Effect.succeed(makeSimilarPage([candidateA])) }
          },
          outputs: {
            judge: [{ candidateTaskId: 'task-fabricated', verdict: 'duplicate_of', reason: 'Invented id' }]
          }
        })

        expect(Exit.isFailure(ranNonCandidate.result)).toBe(true)
        expect(ranNonCandidate.steps.find(step => step.kind === 'suggest_relations')).toBeUndefined()
        expect(
          ranNonCandidate.result._tag === 'Failure' &&
            ranNonCandidate.result.cause.reasons.some(
              reason => reason._tag === 'Fail' && reason.error instanceof OutputInvalid
            )
        ).toBe(true)

        const ranBadVerdict = yield* testLoop(dedupe, {
          input: { taskId: 'task-new', teamId: 'team-1' },
          context: {},
          activities: {
            similar: { run: () => Effect.succeed(makeSimilarPage([candidateA])) }
          },
          outputs: {
            judge: [{ candidateTaskId: 'task-cand-a', verdict: 'invalid_verdict', reason: 'Not allowed' }]
          }
        })

        expect(Exit.isFailure(ranBadVerdict.result)).toBe(true)
        expect(ranBadVerdict.steps.find(step => step.kind === 'suggest_relations')).toBeUndefined()
      })
    ))

  it('replays suggestRelations from the journal without executing it twice', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        let suggestCalls = 0

        const first = yield* testLoop(dedupe, {
          input: { taskId: 'task-new', teamId: 'team-1' },
          context: {},
          activities: {
            similar: { run: () => Effect.succeed(makeSimilarPage([candidateA])) },
            suggestRelations: {
              run: request =>
                Effect.sync(() => {
                  suggestCalls += 1

                  return {
                    suggestions: request.suggestions.map(entry => ({
                      candidateTaskId: entry.candidateTaskId,
                      verdict: entry.verdict,
                      reason: entry.reason,
                      state: 'open' as const
                    }))
                  }
                })
            }
          },
          outputs: {
            judge: [{ candidateTaskId: 'task-cand-a', verdict: 'distinct', reason: 'Unrelated subsystem' }]
          }
        })

        expect(suggestCalls).toBe(1)

        const replayed = yield* testLoop(dedupe, {
          input: { taskId: 'task-new', teamId: 'team-1' },
          context: {},
          journal: first.journal,
          activities: {
            similar: { run: () => Effect.succeed(makeSimilarPage([candidateA])) },
            suggestRelations: {
              run: request =>
                Effect.sync(() => {
                  suggestCalls += 1

                  return {
                    suggestions: request.suggestions.map(entry => ({
                      candidateTaskId: entry.candidateTaskId,
                      verdict: entry.verdict,
                      reason: entry.reason,
                      state: 'open' as const
                    }))
                  }
                })
            }
          },
          outputs: {
            judge: [{ candidateTaskId: 'task-cand-a', verdict: 'distinct', reason: 'Unrelated subsystem' }]
          }
        })

        expect(suggestCalls).toBe(1)
        expect(replayed.activities).toEqual([])
        expect(replayed.result).toEqual(first.result)
      })
    ))

  it('allows a Kit override to give dedupe-judge a tool, applies Agent Rules on top, and runs dedupe with no platform change', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const shipped: AgentListing[] = Object.entries(config.agents ?? {}).map(([id, agent]) => ({
          id,
          ...(agent.extends === undefined ? undefined : { extends: agent.extends }),
          ...(agent.role === undefined ? undefined : { role: agent.role }),
          ...(agent.effort === undefined ? undefined : { effort: agent.effort }),
          ...(agent.toolless === undefined ? undefined : { toolless: agent.toolless }),
          ...(agent.tools === undefined ? undefined : { tools: agent.tools }),
          ...(agent.skills === undefined ? undefined : { skills: agent.skills })
        }))

        const judgeAgentId = dedupe.agents.judge

        expect(judgeAgentId).toBe('dedupe-judge')

        if (judgeAgentId === undefined) return

        const base = resolveAgent(judgeAgentId, { team: [], workspace: shipped })

        expect(base?.agent.toolless).toBe(true)
        expect(base?.agent.tools).toBeUndefined()
        expect(base?.agent.role).toBe('judge')

        const overridden = resolveAgent(judgeAgentId, {
          team: [{ id: 'dedupe-judge', extends: 'dedupe-judge', tools: ['web'] }],
          workspace: shipped
        })

        expect(overridden?.layer).toBe('team')
        expect(overridden?.agent.role).toBe('judge')
        expect(overridden?.agent.toolless).toBeUndefined()
        expect(overridden?.agent.tools).toEqual(['web'])

        const teamRule: AgentRule = {
          id: 'rule-dedupe-judge',
          owner: { workspaceId: 'ws-1', teamId: 'team-1' },
          position: 0,
          revision: 1,
          flags: [],
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z',
          match: { agent: judgeAgentId, loop: 'dedupe' },
          set: {
            effort: 'high',
            instructions: [{ section: '## Extra', mode: 'append', text: 'Check recent auth incidents.' }]
          }
        }

        const withRules = resolveAgentRules({
          target: {
            agent: { id: judgeAgentId, extendsChain: [judgeAgentId] },
            role: overridden?.agent.role,
            loop: dedupe.id
          },
          workspaceRules: [],
          teamRules: [teamRule],
          profiles: [],
          baseEffort: overridden?.agent.effort,
          baseSkills: overridden?.agent.skills,
          baseInstructions: overridden?.agent.instructions
        })

        expect(withRules.effort).toBe('high')
        expect(withRules.instructions).toContain('Check recent auth incidents.')
        expect(withRules.rules.map(rule => rule.ruleId)).toEqual(['rule-dedupe-judge'])

        const ran = yield* testLoop(dedupe, {
          input: { taskId: 'task-new', teamId: 'team-1' },
          context: {},
          activities: {
            similar: { run: () => Effect.succeed(makeSimilarPage([candidateA])) },
            suggestRelations: {
              run: request =>
                Effect.succeed({
                  suggestions: request.suggestions.map(entry => ({
                    candidateTaskId: entry.candidateTaskId,
                    verdict: entry.verdict,
                    reason: entry.reason,
                    state: 'open' as const
                  }))
                })
            }
          },
          outputs: {
            judge: [{ candidateTaskId: 'task-cand-a', verdict: 'related', reason: 'Confirmed via Kit override' }]
          }
        })

        expect(ran.agentLaunches[0]?.step).toBe('judge')
        expect(ran.agentLaunches[0]?.agent).toBe('dedupe-judge')
        expect(Exit.isSuccess(ran.result)).toBe(true)
      })
    ))
})
