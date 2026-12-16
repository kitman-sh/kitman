import { describe, expect, it } from 'bun:test'
import { agentChoices, type AgentListing, firstHoldToEnd, offeredChoice, resolveAgent } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import config from '../kitman.config'

describe("the Kit's Agents", () => {
  it('match the audit: each role its instructions, effort, fallbacks, tools and skills, with reviews on Pi', async () => {
    const agents = await Promise.all(
      Object.entries(config.agents ?? {}).map(
        async ([id, { extends: parent, harness, effort, model, fallbacks, tools, skills, instructions }]) => ({
          id,
          extends: parent,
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
      harness: undefined,
      model: undefined,
      fallbacks: [{ harness: 'pi' }],
      tools: undefined,
      skills: undefined,
      ...fields
    })

    const neon = { harness: 'antigravity', model: 'gemini-4-neon' }

    const antigravityOpus = { harness: 'antigravity', model: 'claude-opus-5-5' }

    const reviewerFields = {
      harness: 'pi',
      model: 'openai-codex/gpt-6.2-sol',
      fallbacks: [
        { ...neon, effort: 'medium' as const },
        { ...antigravityOpus, effort: 'medium' as const },
        { harness: 'claude', model: 'opus', effort: 'medium' as const }
      ]
    }

    const extending = (parent: string, fields: Row) => ({
      extends: parent,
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
      {
        ...own({
          id: 'implementer',
          harness: 'claude',
          effort: 'medium',
          skills: ['tdd', 'diagnosing-bugs'],
          fallbacks: [neon],
          opens: expect.stringMatching(/^You are an implementer\./)
        })
      },
      extending('implementer', { id: 'planned-implementer', effort: 'low' }),
      own({
        id: 'reviewer',
        ...reviewerFields,
        effort: 'high',
        opens: expect.stringMatching(/^You are a reviewer\./)
      }),
      extending('reviewer', { id: 'code-reviewer', skills: ['code-review'] }),
      extending('reviewer', {
        id: 'quality-reviewer',
        skills: ['code-review-and-quality', 'security-and-hardening']
      }),
      extending('reviewer', {
        id: 'plan-reviewer',
        fallbacks: [
          { ...neon, effort: 'medium' as const },
          { ...antigravityOpus, effort: 'high' as const },
          { harness: 'claude', model: 'opus', effort: 'high' as const }
        ],
        opens: expect.stringMatching(/^You are a plan reviewer\./)
      }),
      own({
        id: 'planner',
        harness: 'claude',
        model: 'opus',
        effort: 'high',
        skills: ['grilling', 'domain-modeling'],
        opens: expect.stringMatching(/^You are a planner\./)
      }),
      own({
        id: 'releaser',
        effort: 'medium',
        skills: ['git-workflow-and-versioning', 'shipping-and-launch'],
        opens: expect.stringMatching(/^You are a releaser\./)
      }),
      own({
        id: 'investigator',
        effort: 'high',
        tools: ['web'],
        skills: ['diagnosing-bugs'],
        opens: expect.stringMatching(/^You are an investigator\./)
      }),
      extending('investigator', { id: 'climber', skills: ['performance-optimization'] }),
      extending('investigator', { id: 'surveyor', tools: ['subagents'], skills: ['codebase-design'] }),
      own({
        id: 'researcher',
        effort: 'high',
        tools: ['web'],
        skills: ['research'],
        opens: expect.stringMatching(/^You are a researcher\./)
      }),
      own({ id: 'writer', effort: 'medium', opens: expect.stringMatching(/^You are a writer\./) }),
      own({ id: 'pm', effort: 'high', skills: ['pm', 'grilling'], opens: expect.stringMatching(/^You are a PM\./) })
    ])
  })

  it('tell the implementer to run scoped checks with kitman verify run --changed and the reviewer to rely on verify Step evidence', async () => {
    const implementerInstructions = await Bun.file(new URL('../agents/implementer.md', import.meta.url)).text()
    const reviewerInstructions = await Bun.file(new URL('../agents/reviewer.md', import.meta.url)).text()

    expect(implementerInstructions).toMatch(/`kitman verify run --changed`/u)
    expect(implementerInstructions).toMatch(/`verify` Step is the authoritative full gate/u)
    expect(reviewerInstructions).toMatch(/Rely on Kitman's `verify` Step evidence/u)
    expect(reviewerInstructions).toMatch(/instead of re-running the repository's test suite/u)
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

  it('launch on Pi, at their own effort, when Claude Code is out of quota on the Runner', () => {
    const until = '2026-11-14T16:00:00.000Z'

    for (const [id, agent] of Object.entries(config.agents ?? {})) {
      // Reviews run on Pi first, implementers wait for Claude, and an Agent that extends another takes its choices when it
      // resolves.
      if (id === 'reviewer' || id === 'implementer' || agent.extends !== undefined) continue
      const effort = agent.effort === undefined ? {} : { effort: agent.effort }
      const model = agent.model === undefined ? {} : { model: agent.model }

      const offer = offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, agentChoices(agent), [
        { harness: 'claude', model: agent.model ?? '', reason: 'out_of_quota', until }
      ])

      expect(offer).toEqual({
        choice: { harness: 'pi', ...effort },
        skipped: [{ harness: 'claude', ...model, ...effort, reason: 'out_of_quota', until }]
      })
    }
  })

  it('implement on Claude Code, on Gemini 4 Neon when it is out of quota, and otherwise wait for its known reset', () => {
    const choices = agentChoices(config.agents?.implementer)
    const until = '2026-11-14T16:00:00.000Z'
    const held = [{ harness: 'claude', model: '', reason: 'out_of_quota', until }] as const

    expect(choices).toEqual([
      { harness: 'claude', effort: 'medium' },
      { harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    ])
    expect(offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'pi' }, choices, [])).toEqual({
      choice: { harness: 'claude', effort: 'medium' },
      skipped: []
    })
    expect(
      offeredChoice({ harnesses: ['claude', 'pi', 'antigravity'], defaultHarness: 'claude' }, choices, held)
    ).toMatchObject({ choice: { harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' } })
    expect(offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, choices, held)).toBeUndefined()
    expect(firstHoldToEnd({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, choices, held)).toEqual({
      reason: 'out_of_quota',
      until
    })
  })

  it('implement a plan-reviewed Task on Claude Code at low effort, and fix it at medium', () => {
    const agents = Object.entries(config.agents ?? {}).map(([id, agent]) => ({
      id,
      ...(agent.extends === undefined ? undefined : { extends: agent.extends }),
      ...(agent.effort === undefined ? undefined : { effort: agent.effort }),
      ...(agent.fallbacks === undefined ? undefined : { fallbacks: agent.fallbacks }),
      ...(agent.skills === undefined ? undefined : { skills: agent.skills })
    }))

    const launched = (id: string, team: readonly AgentListing[] = []) => {
      const agent = resolveAgent(id, { team, workspace: agents })?.agent

      return offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, agentChoices(agent), [])?.choice
    }

    expect(launched('planned-implementer')).toEqual({ harness: 'claude', effort: 'low' })
    expect(launched('implementer')).toEqual({ harness: 'claude', effort: 'medium' })
    expect(resolveAgent('planned-implementer', { team: [], workspace: agents })?.agent.skills).toEqual([
      'tdd',
      'diagnosing-bugs'
    ])

    const team = [{ id: 'planned-implementer', extends: 'planned-implementer', effort: 'medium' as const }]

    expect(launched('planned-implementer', team)).toEqual({ harness: 'claude', effort: 'medium' })

    // It follows a Team's own implementer in everything but the effort.
    expect(
      launched('planned-implementer', [{ id: 'implementer', extends: 'implementer', harness: 'pi', model: 'sol' }])
    ).toEqual({ harness: 'pi', model: 'sol', effort: 'low' })
  })

  it('plan on Claude Code with Opus at high effort, whatever the Runner defaults to', () => {
    expect(
      offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'pi' }, agentChoices(config.agents?.planner), [])
    ).toEqual({
      choice: { harness: 'claude', model: 'opus', effort: 'high' },
      skipped: []
    })
  })

  it('review on Pi with GPT-6.1 Sol, and on Claude Code where the Runner has no Pi', () => {
    const reviewer = config.agents?.reviewer

    expect(
      offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, agentChoices(reviewer), [])
    ).toEqual({
      choice: { harness: 'pi', model: 'openai-codex/gpt-6.2-sol', effort: 'high' },
      skipped: []
    })
    expect(
      offeredChoice({ harnesses: ['claude'], defaultHarness: 'claude' }, agentChoices(reviewer), [])
    ).toMatchObject({
      choice: { harness: 'claude', model: 'opus', effort: 'medium' }
    })
  })

  it('review plans on Pi with Sol, and with Opus at high effort where Pi cannot run', () => {
    const { reviewer, 'plan-reviewer': planReviewer } = config.agents ?? {}
    const choices = agentChoices({ ...reviewer, ...planReviewer })

    expect(offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, choices, [])).toEqual({
      choice: { harness: 'pi', model: 'openai-codex/gpt-6.2-sol', effort: 'high' },
      skipped: []
    })

    expect(offeredChoice({ harnesses: ['claude'], defaultHarness: 'claude' }, choices, [])).toMatchObject({
      choice: { harness: 'claude', model: 'opus', effort: 'high' }
    })

    expect(
      offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, choices, [
        {
          harness: 'pi',
          model: 'openai-codex/gpt-6.2-sol',
          reason: 'out_of_quota',
          until: '2026-11-14T18:00:00.000Z'
        }
      ])
    ).toMatchObject({ choice: { harness: 'claude', model: 'opus', effort: 'high' } })
  })

  it('review with Gemini 4 Neon at medium effort before Opus when Codex is out of quota on a Runner with Antigravity', () => {
    const until = '2026-11-14T18:00:00.000Z'
    const held = [{ harness: 'pi', model: 'openai-codex/gpt-6.2-sol', reason: 'out_of_quota', until }] as const
    const { reviewer, 'plan-reviewer': planReviewer } = config.agents ?? {}
    const runner = { harnesses: ['claude', 'pi', 'antigravity'], defaultHarness: 'claude' }

    expect(offeredChoice(runner, agentChoices(reviewer), held)).toMatchObject({
      choice: { harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    })
    expect(offeredChoice(runner, agentChoices({ ...reviewer, ...planReviewer }), held)).toMatchObject({
      choice: { harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
    })
  })

  it('review with Opus on Antigravity, under its own limits, when Codex and Neon are both out of quota', () => {
    const until = '2026-11-14T18:00:00.000Z'

    const held = [
      { harness: 'pi', model: 'openai-codex/gpt-6.2-sol', reason: 'out_of_quota', until },
      { harness: 'antigravity', model: 'gemini-4-neon', reason: 'out_of_quota', until }
    ] as const

    const { reviewer, 'plan-reviewer': planReviewer } = config.agents ?? {}
    const runner = { harnesses: ['claude', 'pi', 'antigravity'], defaultHarness: 'claude' }

    expect(offeredChoice(runner, agentChoices(reviewer), held)).toMatchObject({
      choice: { harness: 'antigravity', model: 'claude-opus-5-5', effort: 'medium' }
    })
    expect(offeredChoice(runner, agentChoices({ ...reviewer, ...planReviewer }), held)).toMatchObject({
      choice: { harness: 'antigravity', model: 'claude-opus-5-5', effort: 'high' }
    })
  })

  it('review on Claude Code with Opus at medium effort when Codex is out of quota on the Runner', () => {
    const until = '2026-11-14T18:00:00.000Z'
    const reviewer = config.agents?.reviewer

    expect(
      offeredChoice({ harnesses: ['claude', 'pi'], defaultHarness: 'claude' }, agentChoices(reviewer), [
        { harness: 'pi', model: 'openai-codex/gpt-6.2-sol', reason: 'out_of_quota', until }
      ])
    ).toMatchObject({
      choice: { harness: 'claude', model: 'opus', effort: 'medium' },
      skipped: [
        { harness: 'pi', model: 'openai-codex/gpt-6.2-sol', reason: 'out_of_quota' },
        { harness: 'antigravity', model: 'gemini-4-neon', reason: 'not_on_runner' },
        { harness: 'antigravity', model: 'claude-opus-5-5', reason: 'not_on_runner' }
      ]
    })
  })
})
