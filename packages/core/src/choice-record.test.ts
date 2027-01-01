import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import { ChoiceRecord, ChoiceSource } from './choice-record'
import { resolveAgentWithProvenance, type AgentListing, type LayerListings } from './loop-layers'

const decodeRecord = Schema.decodeUnknownSync(ChoiceRecord)

const encodeRecord = Schema.encodeSync(ChoiceRecord)

const decodeSource = Schema.decodeUnknownSync(ChoiceSource)

describe('ChoiceRecord codec (version 1)', () => {
  it('decodes a version 1 record without later optional keys or claim, keeping them absent', () => {
    const raw = {
      version: 1,
      agent: {
        id: 'implementer',
        kit: '@kitman-sh/software-engineering',
        kitVersion: 'kv-1',
        extendsChain: ['implementer', 'base-implementer']
      },
      candidates: [
        {
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          source: {
            kind: 'kit_agent',
            kit: '@kitman-sh/software-engineering',
            agent: 'implementer',
            fields: {
              harness: 'base-implementer',
              model: 'implementer',
              effort: 'base-implementer'
            }
          }
        },
        {
          harness: 'codex',
          model: 'gpt-6.3-astra',
          effort: 'high',
          source: {
            kind: 'kit_fallback',
            kit: '@kitman-sh/software-engineering',
            agent: 'base-implementer',
            index: 0
          }
        }
      ]
    }

    const decoded = decodeRecord(raw)

    expect(decoded).toEqual(raw)
    expect('claim' in decoded).toBe(false)
    expect('rules' in decoded).toBe(false)
    expect('profiles' in decoded).toBe(false)
    expect('facts' in decoded).toBe(false)
    expect('classifiers' in decoded).toBe(false)
    expect('arm' in decoded).toBe(false)
    expect(encodeRecord(decoded)).toEqual(raw)
  })

  it('decodes an unknown future Source kind as { kind: "unknown" } without failing', () => {
    const decoded = decodeRecord({
      version: 1,
      agent: {
        id: 'reviewer',
        kit: 'my-kit',
        kitVersion: 'kv-2',
        extendsChain: ['reviewer']
      },
      candidates: [
        {
          harness: 'claude',
          model: 'sonnet',
          source: {
            kind: 'future_experiment_arm',
            armId: 'arm-1'
          }
        }
      ],
      futureField: 'treatment'
    })

    expect(decoded.candidates[0]?.source).toEqual({ kind: 'unknown' })
    expect('futureField' in decoded).toBe(false)
  })

  it('round-trips rules, profiles, agent_rule, and profile sources strictly', () => {
    const raw = {
      version: 1,
      agent: {
        id: 'reviewer',
        kit: 'my-kit',
        kitVersion: 'kv-2',
        extendsChain: ['reviewer']
      },
      candidates: [
        {
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          source: {
            kind: 'profile',
            profileId: 'prof-1',
            revision: 3
          }
        },
        {
          harness: 'codex',
          model: 'gpt-6.3-astra',
          source: {
            kind: 'agent_rule',
            ruleId: 'rule-123',
            revision: 4
          }
        }
      ],
      rules: [
        {
          ruleId: 'rule-123',
          revision: 4,
          owner: { workspaceId: 'ws-1', teamId: 'team-1' },
          fields: ['candidates', 'effort', 'skills', 'instructions']
        }
      ],
      profiles: [
        {
          name: 'opus',
          profileId: 'prof-1',
          revision: 3,
          owner: { workspaceId: 'ws-1' }
        }
      ]
    }

    const decoded = decodeRecord(raw)

    expect(decoded).toEqual(raw)
    expect(encodeRecord(decoded)).toEqual(raw)

    expect(() => decodeSource({ kind: 'agent_rule', ruleId: 'r-1', revision: 0 })).toThrow(/>= 1|Expected/i)
    expect(() => decodeSource({ kind: 'profile', profileId: 'p-1' })).toThrow(/Missing key|revision/i)
  })

  it('validates all known Source kinds strictly', () => {
    expect(
      decodeSource({
        kind: 'kit_agent',
        kit: 'k',
        agent: 'a',
        fields: { harness: 'base' }
      })
    ).toEqual({
      kind: 'kit_agent',
      kit: 'k',
      agent: 'a',
      fields: { harness: 'base' }
    })

    expect(decodeSource({ kind: 'kit_fallback', kit: 'k', agent: 'a', index: 1 })).toEqual({
      kind: 'kit_fallback',
      kit: 'k',
      agent: 'a',
      index: 1
    })

    expect(
      decodeSource({
        kind: 'model_routing',
        source: 'auto',
        role: 'implementer',
        domain: 'backend',
        posture: 'best'
      })
    ).toEqual({
      kind: 'model_routing',
      source: 'auto',
      role: 'implementer',
      domain: 'backend',
      posture: 'best'
    })

    expect(decodeSource({ kind: 'run_override' })).toEqual({ kind: 'run_override' })
    expect(decodeSource({ kind: 'unknown' })).toEqual({ kind: 'unknown' })
    expect(decodeSource({ kind: 'future_experiment_arm', arm: 'b' })).toEqual({ kind: 'unknown' })

    expect(() => decodeSource({ kind: 'kit_agent', kit: 'k' })).toThrow(/Missing key|agent/i)
    expect(() => decodeSource({ kind: 'kit_fallback', kit: 'k', agent: 'a', index: -1 })).toThrow(/>= 0|Expected/i)
    expect(() => decodeSource({ kind: 'model_routing', source: 'invalid' })).toThrow(/auto|Expected/i)
  })

  it('round-trips a claimed record with skipped choices, effortIgnored, and optional launchedModelId', () => {
    const raw = {
      version: 1,
      agent: {
        id: 'builder',
        kit: 'my-kit',
        kitVersion: 'kv-1',
        extendsChain: ['builder']
      },
      candidates: [
        {
          model: 'opus',
          effort: 'high',
          source: {
            kind: 'kit_agent',
            kit: 'my-kit',
            agent: 'builder',
            fields: { model: 'builder', effort: 'builder' }
          }
        },
        {
          harness: 'opencode',
          model: 'anthropic/claude-opus',
          effort: 'high',
          source: { kind: 'kit_fallback', kit: 'my-kit', agent: 'builder', index: 0 }
        }
      ],
      claim: {
        chosenIndex: 1,
        chosen: {
          harness: 'opencode',
          model: 'anthropic/claude-opus',
          effort: 'high',
          effortIgnored: true,
          launchedModelId: 'anthropic/claude-opus-2026'
        },
        skipped: [
          {
            model: 'opus',
            effort: 'high',
            reason: 'out_of_quota',
            until: '2026-12-31T00:00:00.000Z'
          }
        ],
        runnerId: 'runner-1',
        claimedAt: '2026-12-30T18:00:00.000Z'
      }
    }

    const decoded = decodeRecord(raw)

    expect(decoded).toEqual(raw)
    expect('harness' in (decoded.candidates[0] ?? {})).toBe(false)
    expect(encodeRecord(decoded)).toEqual(raw)
  })
})

describe('resolveAgentWithProvenance', () => {
  const listings = (overrides: Partial<LayerListings<AgentListing>>): LayerListings<AgentListing> => ({
    team: [],
    workspace: [],
    ...overrides
  })

  it('records extendsChain from Agent to root and attributes each field to its declaring Agent', () => {
    const resolved = resolveAgentWithProvenance(
      'child',
      listings({
        team: [
          {
            id: 'child',
            extends: 'parent',
            kit: 'team-kit',
            kitVersion: 'kv-team',
            model: 'opus'
          }
        ],
        workspace: [
          {
            id: 'parent',
            extends: 'root',
            kit: 'ws-kit',
            kitVersion: 'kv-ws',
            effort: 'high',
            fallbacks: [{ harness: 'codex', model: 'gpt' }, { harness: 'pi' }]
          },
          {
            id: 'root',
            kit: 'base-kit',
            kitVersion: 'kv-base',
            harness: 'claude'
          }
        ]
      })
    )

    expect(resolved?.extendsChain).toEqual(['child', 'parent', 'root'])
    expect(resolved?.origin).toEqual({
      id: 'child',
      layer: 'team',
      kit: 'team-kit',
      kitVersion: 'kv-team'
    })
    expect(resolved?.fieldOrigins.harness).toEqual({
      id: 'root',
      layer: 'workspace',
      kit: 'base-kit',
      kitVersion: 'kv-base'
    })
    expect(resolved?.fieldOrigins.model).toEqual({
      id: 'child',
      layer: 'team',
      kit: 'team-kit',
      kitVersion: 'kv-team'
    })
    expect(resolved?.fieldOrigins.effort).toEqual({
      id: 'parent',
      layer: 'workspace',
      kit: 'ws-kit',
      kitVersion: 'kv-ws'
    })
    expect(resolved?.fieldOrigins.fallbacks).toEqual({
      id: 'parent',
      layer: 'workspace',
      kit: 'ws-kit',
      kitVersion: 'kv-ws'
    })
  })

  it('drops model origin when a child changes harness without naming a model', () => {
    const resolved = resolveAgentWithProvenance(
      'reviewer',
      listings({
        team: [{ id: 'reviewer', extends: 'reviewer', kit: 'team-kit', kitVersion: 'kv-t', harness: 'claude' }],
        workspace: [
          {
            id: 'reviewer',
            kit: 'ws-kit',
            kitVersion: 'kv-w',
            harness: 'pi',
            model: 'openai-codex/gpt-6.2-sol',
            effort: 'high'
          }
        ]
      })
    )

    expect(resolved?.extendsChain).toEqual(['reviewer', 'reviewer'])
    expect(resolved?.agent.model).toBeUndefined()
    expect(resolved?.fieldOrigins.model).toBeUndefined()
    expect(resolved?.fieldOrigins.harness?.id).toBe('reviewer')
    expect(resolved?.fieldOrigins.harness?.layer).toBe('team')
    expect(resolved?.fieldOrigins.effort?.layer).toBe('workspace')
  })
})
