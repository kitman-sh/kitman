import { describe, expect, it } from 'bun:test'
import {
  agentChoices,
  type AgentListing,
  AgentRuleSetInput,
  offeredChoice,
  resolveAgent,
  resolveAgentRules,
  routeModelChoices
} from '@kitman/core'
import * as Schema from 'effect/Schema'
import * as RuntimeType from '@kitman/core/runtime-type'
import config from '../kitman.config'

describe("the Kit's Agents", () => {
  it('match the audit: each Agent declares semantic role, inherent domain, effort, tools, skills, and no hardcoded models', async () => {
    const agents = await Promise.all(
      Object.entries(config.agents ?? {}).map(
        async ([
          id,
          { extends: parent, role, domain, harness, effort, model, fallbacks, tools, skills, instructions }
        ]) => ({
          id,
          extends: parent,
          role,
          domain,
          harness,
          effort,
          model,
          fallbacks,
          tools,
          skills,
          opens:
            instructions === undefined
              ? undefined
              : RuntimeType.isString(instructions)
                ? instructions
                : (await Bun.file(new URL(`../${instructions.file}`, import.meta.url)).text()).split('\n')[0]
        })
      )
    )

    type Row = Partial<(typeof agents)[number]>

    const own = (fields: Row) => ({
      extends: undefined,
      role: undefined,
      domain: undefined,
      harness: undefined,
      model: undefined,
      fallbacks: undefined,
      tools: undefined,
      skills: undefined,
      ...fields
    })

    const extending = (parent: string, fields: Row) => ({
      extends: parent,
      role: undefined,
      domain: undefined,
      harness: undefined,
      effort: undefined,
      model: undefined,
      fallbacks: undefined,
      tools: undefined,
      skills: undefined,
      opens: undefined,
      ...fields
    })

    expect<unknown[]>(agents).toEqual([
      own({
        id: 'implementer',
        role: 'implementer',
        effort: 'medium',
        skills: ['tdd', 'diagnosing-bugs'],
        opens: expect.stringMatching(/^You are an implementer\./)
      }),
      extending('implementer', { id: 'planned-implementer', effort: 'low' }),
      own({
        id: 'reviewer',
        role: 'reviewer',
        effort: 'medium',
        opens: expect.stringMatching(/^You are a reviewer\./)
      }),
      extending('reviewer', { id: 'code-reviewer', skills: ['code-review'] }),
      extending('reviewer', {
        id: 'quality-reviewer',
        skills: ['code-review-and-quality', 'security-and-hardening']
      }),
      extending('reviewer', {
        id: 'plan-reviewer',
        role: 'plan-reviewer',
        opens: expect.stringMatching(/^You are a plan reviewer\./)
      }),
      own({
        id: 'looker',
        role: 'reviewer',
        effort: 'medium',
        opens: expect.stringMatching(/^You are a looker\./)
      }),
      own({
        id: 'planner',
        role: 'planner',
        effort: 'high',
        skills: ['grilling', 'domain-modeling'],
        opens: expect.stringMatching(/^You are a planner\./)
      }),
      own({
        id: 'releaser',
        role: 'releaser',
        domain: 'devops',
        effort: 'medium',
        skills: ['git-workflow-and-versioning', 'shipping-and-launch'],
        opens: expect.stringMatching(/^You are a releaser\./)
      }),
      own({
        id: 'investigator',
        role: 'investigator',
        effort: 'high',
        tools: ['web'],
        skills: ['diagnosing-bugs'],
        opens: expect.stringMatching(/^You are an investigator\./)
      }),
      extending('investigator', {
        id: 'climber',
        role: 'implementer',
        domain: 'performance',
        skills: ['performance-optimization']
      }),
      extending('investigator', {
        id: 'surveyor',
        role: 'researcher',
        tools: ['subagents'],
        skills: ['codebase-design']
      }),
      own({
        id: 'researcher',
        role: 'researcher',
        effort: 'high',
        tools: ['web'],
        skills: ['research'],
        opens: expect.stringMatching(/^You are a researcher\./)
      }),
      own({ id: 'writer', role: 'writer', effort: 'medium', opens: expect.stringMatching(/^You are a writer\./) }),
      own({ id: 'replier', role: 'writer', effort: 'medium', opens: expect.stringMatching(/^You are a replier\./) }),
      own({
        id: 'pm',
        role: 'pm',
        effort: 'high',
        skills: ['pm', 'grilling'],
        opens: expect.stringMatching(/^You are a PM\./)
      }),
      own({
        id: 'dedupe-judge',
        role: 'judge',
        effort: 'medium',
        opens: expect.stringMatching(/^You are a duplicate triage judge\./)
      }),
      own({
        id: 'classifier',
        role: 'judge',
        harness: 'claude',
        model: 'haiku',
        effort: 'low',
        fallbacks: [{ harness: 'pi', effort: 'low' }],
        opens: expect.stringMatching(/^You are a classifier\./)
      })
    ])
  })

  it('tell the implementer to run scoped checks with kitman verify run --changed, the reviewer to rely on verify Step evidence, and the planner/plan-reviewer to enforce single-domain slices', async () => {
    const implementerInstructions = await Bun.file(new URL('../agents/implementer.md', import.meta.url)).text()
    const reviewerInstructions = await Bun.file(new URL('../agents/reviewer.md', import.meta.url)).text()
    const plannerInstructions = await Bun.file(new URL('../agents/planner.md', import.meta.url)).text()
    const planReviewerInstructions = await Bun.file(new URL('../agents/plan-reviewer.md', import.meta.url)).text()

    expect(implementerInstructions).toMatch(/`kitman verify run --changed`/u)
    expect(implementerInstructions).toMatch(/`verify` Step runs the repository's `inner` checks/u)
    expect(implementerInstructions).toMatch(/long-term abstractions/u)
    expect(reviewerInstructions).toMatch(/Rely on Kitman's `verify` Step evidence/u)
    expect(reviewerInstructions).toMatch(/instead of re-running the repository's test suite/u)
    expect(plannerInstructions).toMatch(/primary domain boundaries/u)
    expect(planReviewerInstructions).toMatch(/domain cohesion/u)
  })

  it('assume no stack in any instructions', async () => {
    for (const file of [
      ...new Bun.Glob('agents/*.md').scanSync(new URL('..', import.meta.url).pathname),
      'INSTRUCTIONS.md'
    ])
      expect(await Bun.file(new URL(`../${file}`, import.meta.url)).text()).not.toMatch(
        /\b(?:bunx?|npm|npx|pnpm|yarn|node|typescript|tsc|vitest|jest)\b/iu
      )
  })

  it('route every shipped Agent dynamically with no hardcoded harness pins except the tool-less classifier', () => {
    const listings: AgentListing[] = Object.entries(config.agents ?? {}).map(([id, agent]) => ({
      id,
      ...(agent.extends === undefined ? undefined : { extends: agent.extends }),
      ...(agent.role === undefined ? undefined : { role: agent.role }),
      ...(agent.domain === undefined ? undefined : { domain: agent.domain }),
      ...(agent.effort === undefined ? undefined : { effort: agent.effort }),
      ...(agent.skills === undefined ? undefined : { skills: agent.skills })
    }))

    for (const listing of listings.filter(entry => entry.id !== 'classifier')) {
      const resolved = resolveAgent(listing.id, { team: [], workspace: listings })?.agent

      expect(resolved?.harness).toBeUndefined()
      expect(resolved?.model).toBeUndefined()
      expect(resolved?.fallbacks).toBeUndefined()
      expect(resolved?.role).toBeDefined()

      const routed = routeModelChoices({ agentId: listing.id, kitAgent: resolved })

      expect(routed.provenance.source).toBe('auto')
      expect(routed.choices.length).toBeGreaterThan(0)
    }
  })

  it('resolves the classifier Agent to Claude Code haiku at low effort with a Pi fallback and no skills or tools', async () => {
    const listings: AgentListing[] = Object.entries(config.agents ?? {}).map(([id, agent]) => ({
      id,
      ...(agent.extends === undefined ? undefined : { extends: agent.extends }),
      ...(agent.role === undefined ? undefined : { role: agent.role }),
      ...(agent.domain === undefined ? undefined : { domain: agent.domain }),
      ...(agent.harness === undefined ? undefined : { harness: agent.harness }),
      ...(agent.model === undefined ? undefined : { model: agent.model }),
      ...(agent.effort === undefined ? undefined : { effort: agent.effort }),
      ...(agent.fallbacks === undefined ? undefined : { fallbacks: agent.fallbacks }),
      ...(agent.skills === undefined ? undefined : { skills: agent.skills }),
      ...(agent.tools === undefined ? undefined : { tools: agent.tools }),
      ...(agent.toolless === undefined ? undefined : { toolless: agent.toolless })
    }))

    const resolved = resolveAgent('classifier', { team: [], workspace: listings })

    expect(resolved?.agent).toMatchObject({
      id: 'classifier',
      role: 'judge',
      harness: 'claude',
      model: 'haiku',
      effort: 'low',
      fallbacks: [{ harness: 'pi', effort: 'low' }],
      toolless: true
    })
    expect(resolved?.agent.skills).toBeUndefined()
    expect(resolved?.agent.tools).toBeUndefined()
    expect(agentChoices(resolved?.agent)).toEqual([
      { harness: 'claude', model: 'haiku', effort: 'low' },
      { harness: 'pi', effort: 'low' }
    ])

    const instructions = await Bun.file(new URL('../agents/classifier.md', import.meta.url)).text()

    expect(instructions).toMatch(/given inputs/iu)
    expect(instructions).toMatch(/unsure/iu)

    // Owners can patch classifier via Agent Rules, and Agent Rules cannot patch network, sandbox, or tools.
    if (resolved === undefined) throw new Error('expected classifier to resolve')

    const patched = resolveAgentRules({
      target: {
        agent: { id: resolved.agent.id, extendsChain: [resolved.agent.id] },
        role: resolved.agent.role,
        loop: 'classify'
      },
      workspaceRules: [
        {
          id: 'rule-classifier',
          owner: { workspaceId: 'ws-1' },
          position: 0,
          match: { agent: 'classifier' },
          set: { effort: 'medium' },
          flags: [],
          revision: 1,
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        }
      ],
      teamRules: [],
      profiles: [],
      baseEffort: resolved.agent.effort
    })

    expect(patched.effort).toBe('medium')
    expect(patched.rules.map(rule => rule.ruleId)).toEqual(['rule-classifier'])
    expect(
      Schema.decodeUnknownResult(AgentRuleSetInput)(
        { network: { hosts: ['evil.example'] } },
        { onExcessProperty: 'error' }
      )._tag
    ).toBe('Failure')
  })

  it('route implementer and planned-implementer by domain and posture, and preserve Team overrides through extends', () => {
    const listings: AgentListing[] = Object.entries(config.agents ?? {}).map(([id, agent]) => ({
      id,
      ...(agent.extends === undefined ? undefined : { extends: agent.extends }),
      ...(agent.role === undefined ? undefined : { role: agent.role }),
      ...(agent.domain === undefined ? undefined : { domain: agent.domain }),
      ...(agent.effort === undefined ? undefined : { effort: agent.effort }),
      ...(agent.skills === undefined ? undefined : { skills: agent.skills })
    }))

    const resolve = (id: string, team: readonly AgentListing[] = []) =>
      resolveAgent(id, { team, workspace: listings })?.agent

    const planned = resolve('planned-implementer')
    const impl = resolve('implementer')

    expect(planned?.role).toBe('implementer')
    expect(planned?.effort).toBe('low')
    expect(planned?.skills).toEqual(['tdd', 'diagnosing-bugs'])
    expect(impl?.role).toBe('implementer')
    expect(impl?.effort).toBe('medium')

    expect(routeModelChoices({ agentId: 'implementer', kitAgent: impl, domain: 'frontend' }).choices[0]).toEqual({
      harness: 'claude',
      model: 'opus',
      effort: 'medium'
    })
    expect(routeModelChoices({ agentId: 'implementer', kitAgent: impl, domain: 'backend' }).choices[0]).toEqual({
      harness: 'claude',
      model: 'opus',
      effort: 'medium'
    })
    expect(
      routeModelChoices({
        agentId: 'planned-implementer',
        kitAgent: planned,
        domain: 'frontend',
        policy: { posture: 'balanced' }
      }).choices[0]
    ).toEqual({
      harness: 'claude',
      model: 'opus',
      effort: 'low'
    })

    // A Team override on implementer still flows through extends to planned-implementer at low effort.
    const teamPinned = resolve('planned-implementer', [
      { id: 'implementer', extends: 'implementer', harness: 'pi', model: 'sol' }
    ])

    expect(
      offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, agentChoices(teamPinned), [])?.choice
    ).toEqual({ harness: 'pi', model: 'sol', effort: 'low' })
  })

  it('declare the pm and plan-reviewer roles, so each routes apart from the planner and the reviewer', () => {
    const listings: AgentListing[] = Object.entries(config.agents ?? {}).map(([id, agent]) => ({
      id,
      ...(agent.extends === undefined ? undefined : { extends: agent.extends }),
      ...(agent.role === undefined ? undefined : { role: agent.role })
    }))

    // An id that says nothing of the role, so only what the Agent declares can give it.
    const roleOf = (id: string) =>
      routeModelChoices({ agentId: 'agent', kitAgent: resolveAgent(id, { team: [], workspace: listings })?.agent })
        .provenance.role

    expect(roleOf('pm')).toBe('pm')
    expect(roleOf('plan-reviewer')).toBe('plan-reviewer')
    expect(roleOf('planner')).toBe('planner')
    expect(roleOf('reviewer')).toBe('reviewer')
  })

  it('route climber for performance, releaser for devops, and reviewers with cross-vendor avoidance', () => {
    const listings: AgentListing[] = Object.entries(config.agents ?? {}).map(([id, agent]) => ({
      id,
      ...(agent.extends === undefined ? undefined : { extends: agent.extends }),
      ...(agent.role === undefined ? undefined : { role: agent.role }),
      ...(agent.domain === undefined ? undefined : { domain: agent.domain }),
      ...(agent.effort === undefined ? undefined : { effort: agent.effort })
    }))

    const resolve = (id: string) => resolveAgent(id, { team: [], workspace: listings })?.agent

    const climber = routeModelChoices({ agentId: 'climber', kitAgent: resolve('climber') })

    expect(climber.provenance).toMatchObject({ role: 'implementer', domain: 'performance', domainSource: 'agent' })
    expect(climber.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })

    const releaser = routeModelChoices({ agentId: 'releaser', kitAgent: resolve('releaser') })

    expect(releaser.provenance).toMatchObject({ role: 'releaser', domain: 'devops', domainSource: 'agent' })
    expect(releaser.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'medium' })

    const reviewAfter = (avoidProvider: 'anthropic' | 'openai') =>
      routeModelChoices({
        agentId: 'code-reviewer',
        kitAgent: resolve('code-reviewer'),
        domain: 'frontend',
        avoidProvider
      })

    expect(reviewAfter('openai').provenance).toMatchObject({
      role: 'reviewer',
      domain: 'frontend',
      source: 'auto',
      crossVendorAvoided: 'openai'
    })
    expect(reviewAfter('openai').choices.slice(0, 2)).toMatchObject([{ model: 'sonnet' }, { model: 'opus' }])
    expect(reviewAfter('anthropic').choices.slice(0, 2)).toMatchObject([
      { model: 'sonnet' },
      { model: 'gpt-6.3-astra' }
    ])

    const planReview = routeModelChoices({ agentId: 'plan-reviewer', kitAgent: resolve('plan-reviewer') })

    expect(planReview.choices[0]).toMatchObject({ harness: 'claude', model: 'opus' })
  })
})
