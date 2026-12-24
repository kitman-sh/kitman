import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import {
  agentMaySendBug,
  resolveAgentFeedback,
  Workspace as WorkspaceSchema,
  WorkspaceModelRouting,
  WorkspaceModelRoutingQuery,
  WorkspaceUpdate,
  type Workspace
} from './workspace'

const workspace = (policy: Pick<Workspace, 'hosting' | 'agentFeedbackBugs'>): Workspace => ({
  id: 'workspace-1',
  name: 'Acme',
  slug: 'acme',
  plan: 'free',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...policy
})

describe('agentMaySendBug', () => {
  it('lets agents send bugs from an unset Workspace on the cloud, and not from an unset self-hosted one', () => {
    expect(agentMaySendBug(workspace({ hosting: 'cloud' }))).toBe(true)
    expect(agentMaySendBug(workspace({ hosting: 'self_hosted' }))).toBe(false)
  })

  it('reads a Workspace that does not say where it runs as self-hosted', () => {
    expect(agentMaySendBug(workspace({}))).toBe(false)
    expect(agentMaySendBug(workspace({ agentFeedbackBugs: 'on' }))).toBe(true)
  })

  it.each([
    ['cloud', 'off', false],
    ['cloud', 'on', true],
    ['self_hosted', 'on', true],
    ['self_hosted', 'off', false]
  ] as const)('on %s follows the stored %s', (hosting, agentFeedbackBugs, may) => {
    expect(agentMaySendBug(workspace({ hosting, agentFeedbackBugs }))).toBe(may)
  })
})

describe('resolveAgentFeedback', () => {
  it('names the stored choice, null while unset, beside the value agentMaySendBug gives', () => {
    expect(resolveAgentFeedback({ hosting: 'cloud' })).toEqual({
      hosting: 'cloud',
      stored: null,
      agentFeedbackBugs: 'on'
    })
    expect(resolveAgentFeedback({ hosting: 'self_hosted' })).toEqual({
      hosting: 'self_hosted',
      stored: null,
      agentFeedbackBugs: 'off'
    })
    expect(resolveAgentFeedback({ hosting: 'cloud', agentFeedbackBugs: 'off' })).toEqual({
      hosting: 'cloud',
      stored: 'off',
      agentFeedbackBugs: 'off'
    })
  })
})

describe('Workspace modelRouting schemas', () => {
  it('accepts valid modelRouting policy on Workspace and WorkspaceUpdate and rejects invalid postures', () => {
    const isWorkspace = Schema.is(WorkspaceSchema)
    const isWorkspaceUpdate = Schema.is(WorkspaceUpdate)
    const isRoutingQuery = Schema.is(WorkspaceModelRoutingQuery)
    const isRoutingResponse = Schema.is(WorkspaceModelRouting)

    expect(
      isWorkspace(
        workspace({
          hosting: 'cloud'
        })
      )
    ).toBe(true)

    expect(
      isWorkspace({
        ...workspace({ hosting: 'cloud' }),
        modelRouting: {
          posture: 'balanced',
          disabledHarnesses: ['opencode'],
          disabledModels: ['claude/haiku'],
          crossVendorReview: true
        }
      })
    ).toBe(true)

    expect(
      isWorkspaceUpdate({
        modelRouting: {
          posture: 'budget',
          overrides: { 'reviewer:backend': [{ harness: 'codex', model: 'gpt-6.3-astra', effort: 'high' }] }
        }
      })
    ).toBe(true)

    expect(isWorkspaceUpdate({ modelRouting: { posture: 'ultra' } })).toBe(false)
    expect(isRoutingQuery({})).toBe(true)
    expect(isRoutingQuery({ domain: 'backend' })).toBe(true)
    expect(isRoutingQuery({ domain: 'invalid' })).toBe(false)
    expect(isRoutingResponse({})).toBe(false)
  })
})
