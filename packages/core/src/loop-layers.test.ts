import { describe, expect, it } from 'vitest'
import {
  agentChoices,
  applyInstructionSectionPatch,
  choiceLaunch,
  launchChoices,
  mergeAgentInstructions,
  resolveAgent,
  resolveAgentWithProvenance,
  resolveLayered,
  type AgentListing,
  type LayerListings
} from './loop-layers'
import type { AgentFallback } from './loop'

type Entry = { readonly id: string; readonly digest: string }

const listings = (overrides: Partial<LayerListings<Entry>> = {}): LayerListings<Entry> => ({
  team: [],
  workspace: [
    { id: 'build', digest: 'workspace-build' },
    { id: 'review', digest: 'workspace-review' }
  ],
  ...overrides
})

describe('resolveLayered', () => {
  it('takes the nearest layer that has the id', () => {
    const layers = listings({ team: [{ id: 'build', digest: 'team-build' }] })

    expect(resolveLayered('build', layers)).toEqual({ layer: 'team', entry: { id: 'build', digest: 'team-build' } })
    expect(resolveLayered('review', layers)).toEqual({
      layer: 'workspace',
      entry: { id: 'review', digest: 'workspace-review' }
    })
    expect(resolveLayered('plan', layers)).toBeUndefined()
  })

  it('resolves below a layer, which is what a fork of the same id spreads', () => {
    const layers = listings({ team: [{ id: 'build', digest: 'team-build' }] })

    expect(resolveLayered('build', layers, { below: 'team' })).toEqual({
      layer: 'workspace',
      entry: { id: 'build', digest: 'workspace-build' }
    })
  })
})

const agents = (overrides: Partial<LayerListings<AgentListing>>): LayerListings<AgentListing> => ({
  team: [],
  workspace: [],
  ...overrides
})

describe('resolveAgent', () => {
  const reviewer = { id: 'reviewer', instructions: 'Review carefully.', harness: 'pi', model: 'small' }

  it('merges an Agent with the one it extends, keeping only the fields it names', () => {
    const resolved = resolveAgent(
      'strict-reviewer',
      agents({
        team: [{ id: 'strict-reviewer', extends: 'reviewer', model: 'large' }],
        workspace: [reviewer]
      })
    )

    expect(resolved).toEqual({
      layer: 'team',
      agent: { id: 'strict-reviewer', instructions: 'Review carefully.', harness: 'pi', model: 'large' },
      fieldLayers: { instructions: 'workspace', harness: 'workspace', model: 'team' }
    })
  })

  it("drops the inherited model when a layer changes the Harness without naming one, so the Harness's default applies", () => {
    const resolved = resolveAgent(
      'reviewer',
      agents({
        team: [{ id: 'reviewer', extends: 'reviewer', harness: 'claude' }],
        workspace: [{ ...reviewer, model: 'openai-codex/gpt-6.2-sol', effort: 'high' }]
      })
    )

    expect(resolved?.agent).toEqual({
      id: 'reviewer',
      instructions: 'Review carefully.',
      harness: 'claude',
      effort: 'high'
    })
    expect(resolved?.fieldLayers).toEqual({ instructions: 'workspace', harness: 'team', effort: 'workspace' })
  })

  it('inherits tools and skills, replaces them with a list of its own, and clears them with an empty list', () => {
    const workspace = [{ id: 'implementer', tools: ['web' as const], skills: ['tdd', 'ponytail'] }]

    const resolve = (team: AgentListing) => resolveAgent('implementer', agents({ team: [team], workspace }))?.agent

    expect(resolve({ id: 'implementer', extends: 'implementer', effort: 'high' })).toMatchObject({
      tools: ['web'],
      skills: ['tdd', 'ponytail']
    })
    expect(resolve({ id: 'implementer', extends: 'implementer', skills: ['effect-ts'] })).toMatchObject({
      tools: ['web'],
      skills: ['effect-ts']
    })
    expect(resolve({ id: 'implementer', extends: 'implementer', tools: [], skills: [] })).toMatchObject({
      tools: [],
      skills: []
    })
  })

  it('lets a Team Agent extend the Agent of the same id below it', () => {
    const resolved = resolveAgent(
      'reviewer',
      agents({
        team: [{ id: 'reviewer', extends: 'reviewer', harness: 'claude', model: 'sonnet' }],
        workspace: [reviewer]
      })
    )

    expect(resolved?.agent).toEqual({ ...reviewer, harness: 'claude', model: 'sonnet' })
    expect(resolved?.layer).toBe('team')
  })

  it.each([
    {
      name: 'an Agent with network extending one without it',
      child: { network: 'open' as const },
      parent: {},
      network: 'open'
    },
    {
      name: 'an Agent without network extending one with it',
      child: {},
      parent: { network: { hosts: ['docs.example.com'] } },
      network: { hosts: ['docs.example.com'] }
    },
    {
      name: 'an Agent replacing the network of the one it extends',
      child: { network: { hosts: ['b.example.com'] } },
      parent: { network: { hosts: ['a.example.com'] } },
      network: { hosts: ['b.example.com'] }
    }
  ])('resolves network like the other fields: $name', ({ child, parent, network }) => {
    const resolved = resolveAgent(
      'researcher',
      agents({
        team: [{ id: 'researcher', extends: 'base', ...child }],
        workspace: [{ id: 'base', harness: 'pi', ...parent }]
      })
    )

    expect(resolved?.agent).toEqual({ id: 'researcher', harness: 'pi', network })
  })

  it('resolves sandbox like the other fields', () => {
    const resolved = (child: Pick<AgentListing, 'sandbox'>, parent: Pick<AgentListing, 'sandbox'>) =>
      resolveAgent(
        'builder',
        agents({
          team: [{ id: 'builder', extends: 'base', ...child }],
          workspace: [{ id: 'base', harness: 'pi', ...parent }]
        })
      )?.agent.sandbox

    expect(resolved({ sandbox: 'docker' }, {})).toBe('docker')
    expect(resolved({}, { sandbox: 'docker' })).toBe('docker')
    expect(resolved({}, {})).toBeUndefined()
  })

  it('keeps web search switched off for an Agent that extends one that switched it off', () => {
    const resolved = (child: Pick<AgentListing, 'webSearch'>, parent: Pick<AgentListing, 'webSearch'>) =>
      resolveAgent(
        'builder',
        agents({
          team: [{ id: 'builder', extends: 'base', tools: ['web'], ...child }],
          workspace: [{ id: 'base', harness: 'pi', ...parent }]
        })
      )?.agent.webSearch

    expect(resolved({}, { webSearch: 'blocked' })).toBe('blocked')
    expect(resolved({ webSearch: 'blocked' }, {})).toBe('blocked')
    expect(resolved({}, {})).toBeUndefined()
  })

  it('inherits toolless, drops it when a child adds non-empty tools without setting toolless, and lets explicit toolless: false override it', () => {
    const workspace: readonly AgentListing[] = [{ id: 'judge', harness: 'claude', toolless: true }]

    const inherited = resolveAgentWithProvenance(
      'judge',
      agents({ team: [{ id: 'judge', extends: 'judge', effort: 'high' }], workspace })
    )

    expect(inherited?.agent.toolless).toBe(true)
    expect(inherited?.fieldLayers.toolless).toBe('workspace')
    expect(inherited?.fieldOrigins.toolless).toMatchObject({ id: 'judge', layer: 'workspace' })

    const keptOnEmptyTools = resolveAgentWithProvenance(
      'judge',
      agents({ team: [{ id: 'judge', extends: 'judge', tools: [] }], workspace })
    )

    expect(keptOnEmptyTools?.agent.toolless).toBe(true)
    expect(keptOnEmptyTools?.fieldLayers.toolless).toBe('workspace')

    const dropped = resolveAgentWithProvenance(
      'judge',
      agents({ team: [{ id: 'judge', extends: 'judge', tools: ['web'] }], workspace })
    )

    expect(dropped?.agent.toolless).toBeUndefined()
    expect(dropped?.agent.tools).toEqual(['web'])
    expect(dropped?.fieldLayers.toolless).toBeUndefined()
    expect(dropped?.fieldOrigins.toolless).toBeUndefined()

    const explicitFalse = resolveAgentWithProvenance(
      'judge',
      agents({ team: [{ id: 'judge', extends: 'judge', toolless: false }], workspace })
    )

    expect(explicitFalse?.agent.toolless).toBe(false)
    expect(explicitFalse?.fieldLayers.toolless).toBe('team')
    expect(explicitFalse?.fieldOrigins.toolless).toMatchObject({ id: 'judge', layer: 'team' })
  })

  describe('instructions merge by section heading', () => {
    const parent = {
      id: 'reviewer',
      harness: 'pi',
      effort: 'xhigh' as const,
      instructions:
        'You review changes.\n\n## Findings\n\nGive each a file and line.\n\n## Rebuttals\n\nJudge on merits.'
    }

    it('appends a section whose heading the extended Agent does not have', () => {
      const resolved = resolveAgent(
        'reviewer',
        agents({
          team: [{ id: 'reviewer', extends: 'reviewer', instructions: '## House rules\n\nNo new dependencies.' }],
          workspace: [parent]
        })
      )

      expect(resolved?.agent.instructions).toBe(
        'You review changes.\n\n## Findings\n\nGive each a file and line.\n\n## Rebuttals\n\nJudge on merits.\n\n## House rules\n\nNo new dependencies.'
      )
    })

    it('replaces only the section whose heading it names', () => {
      const resolved = resolveAgent(
        'reviewer',
        agents({
          team: [{ id: 'reviewer', extends: 'reviewer', instructions: '## Findings\n\nCite the line only.' }],
          workspace: [parent]
        })
      )

      expect(resolved?.agent.instructions).toBe(
        'You review changes.\n\n## Findings\n\nCite the line only.\n\n## Rebuttals\n\nJudge on merits.'
      )
    })

    it("replaces the parent's text before its first heading with the child's", () => {
      const resolved = resolveAgent(
        'reviewer',
        agents({
          team: [{ id: 'reviewer', extends: 'reviewer', instructions: 'You review our changes.' }],
          workspace: [parent]
        })
      )

      expect(resolved?.agent.instructions).toBe(
        'You review our changes.\n\n## Findings\n\nGive each a file and line.\n\n## Rebuttals\n\nJudge on merits.'
      )
    })

    it('supports append mode while keeping replace as the default', () => {
      const appended = mergeAgentInstructions(parent.instructions, '## Findings\n\nAlso note severity.', 'append')

      expect(appended).toBe(
        'You review changes.\n\n## Findings\n\nGive each a file and line.\n\nAlso note severity.\n\n## Rebuttals\n\nJudge on merits.'
      )

      const appendedTwice = mergeAgentInstructions(appended, '## Findings\n\nCheck tests too.', 'append')

      expect(appendedTwice).toBe(
        'You review changes.\n\n## Findings\n\nGive each a file and line.\n\nAlso note severity.\n\nCheck tests too.\n\n## Rebuttals\n\nJudge on merits.'
      )

      const replacedAfterAppend = mergeAgentInstructions(appendedTwice, '## Findings\n\nOnly blockers.', 'replace')

      expect(replacedAfterAppend).toBe(
        'You review changes.\n\n## Findings\n\nOnly blockers.\n\n## Rebuttals\n\nJudge on merits.'
      )

      expect(mergeAgentInstructions(parent.instructions, '## House rules\n\nNo new deps.', 'append')).toBe(
        'You review changes.\n\n## Findings\n\nGive each a file and line.\n\n## Rebuttals\n\nJudge on merits.\n\n## House rules\n\nNo new deps.'
      )

      expect(mergeAgentInstructions(parent.instructions, 'Extra intro.', 'append')).toBe(
        'You review changes.\n\nExtra intro.\n\n## Findings\n\nGive each a file and line.\n\n## Rebuttals\n\nJudge on merits.'
      )

      expect(mergeAgentInstructions(parent.instructions, '## Findings\n\nOnly blockers.')).toBe(
        'You review changes.\n\n## Findings\n\nOnly blockers.\n\n## Rebuttals\n\nJudge on merits.'
      )
    })

    it('ignores ## headings inside fenced code blocks and keeps CommonMark fence char/length rules', () => {
      const withBackticks = [
        '## Examples',
        '',
        '```markdown',
        '## Summary',
        '',
        'Fake summary inside code block.',
        '```',
        '',
        '## Summary',
        '',
        'Real summary.'
      ].join('\n')

      expect(mergeAgentInstructions(withBackticks, '## Summary\n\nAppended.', 'append')).toBe(
        [
          '## Examples',
          '',
          '```markdown',
          '## Summary',
          '',
          'Fake summary inside code block.',
          '```',
          '',
          '## Summary',
          '',
          'Real summary.',
          '',
          'Appended.'
        ].join('\n')
      )

      const withNestedFence = [
        '## Examples',
        '',
        '````markdown',
        '```',
        '## Summary',
        '```',
        '````',
        '',
        '## Summary',
        '',
        'Real summary.'
      ].join('\n')

      expect(mergeAgentInstructions(withNestedFence, '## Summary\n\nReplaced.', 'replace')).toBe(
        ['## Examples', '', '````markdown', '```', '## Summary', '```', '````', '', '## Summary', '', 'Replaced.'].join(
          '\n'
        )
      )

      const withTildeFence = [
        '## Examples',
        '',
        '~~~~md',
        '~~~',
        '## Summary',
        '```',
        '~~~~',
        '',
        '## Summary',
        '',
        'Real summary.'
      ].join('\n')

      expect(mergeAgentInstructions(withTildeFence, '## Summary\n\nUpdated.', 'append')).toBe(
        [
          '## Examples',
          '',
          '~~~~md',
          '~~~',
          '## Summary',
          '```',
          '~~~~',
          '',
          '## Summary',
          '',
          'Real summary.',
          '',
          'Updated.'
        ].join('\n')
      )

      // Backtick info strings containing backticks do NOT open a fenced code block per CommonMark §4.5.
      const withInlineBackticks = ['## Examples', '', '```inline```', '', '## Summary', '', 'Real summary.'].join('\n')

      expect(mergeAgentInstructions(withInlineBackticks, '## Summary\n\nUpdated.', 'replace')).toBe(
        ['## Examples', '', '```inline```', '', '## Summary', '', 'Updated.'].join('\n')
      )
    })

    it('keeps applyInstructionSectionPatch strictly scoped to its target heading and avoids empty append reformatting', () => {
      const base = '## Examples\n\nOld.\n\n## Summary\n\nReal summary.'
      const unfencedBody = 'Line 1.\n\n## Other\n\nStill inside examples.'

      expect(applyInstructionSectionPatch(base, '## Examples', unfencedBody, 'replace')).toBe(
        '## Examples\n\nLine 1.\n\n## Other\n\nStill inside examples.\n\n## Summary\n\nReal summary.'
      )

      expect(applyInstructionSectionPatch('## Rules\r\n\r\nBase.', '## Rules', '', 'append')).toBe(
        '## Rules\r\n\r\nBase.'
      )
      expect(applyInstructionSectionPatch('## Rules\nBase.', '## Rules', '   \n\t ', 'append')).toBe('## Rules\nBase.')
      expect(mergeAgentInstructions('## Rules\r\n\r\nBase.', '## Rules\n\n   ', 'append')).toBe('## Rules\r\n\r\nBase.')
    })
  })

  it('says which layer each resolved field came from', () => {
    const resolved = resolveAgent(
      'implementer',
      agents({
        team: [{ id: 'implementer', extends: 'implementer', effort: 'high' }],
        workspace: [{ id: 'implementer', harness: 'pi', effort: 'medium', instructions: 'Build it.' }]
      })
    )

    expect(resolved?.agent).toEqual({ id: 'implementer', harness: 'pi', effort: 'high', instructions: 'Build it.' })
    expect(resolved?.fieldLayers).toEqual({ harness: 'workspace', effort: 'team', instructions: 'workspace' })
  })

  it('refuses a cycle rather than looping', () => {
    expect(() =>
      resolveAgent(
        'a',
        agents({
          team: [
            { id: 'a', extends: 'b' },
            { id: 'b', extends: 'a' }
          ],
          workspace: []
        })
      )
    ).toThrow(/cycle/)
  })
})

describe('an Agent’s fallbacks', () => {
  const fallbacks: readonly AgentFallback[] = [{ harness: 'codex' }, { harness: 'pi', model: 'glm', effort: 'low' }]

  const base: readonly AgentListing[] = [{ id: 'base', harness: 'claude', fallbacks }]

  const resolved = (agent: AgentListing) => resolveAgent(agent.id, { team: [agent], workspace: base })?.agent.fallbacks

  it('are inherited, replaced by naming them, and cleared by an empty list', () => {
    expect(resolved({ id: 'child', extends: 'base' })).toEqual(fallbacks)
    expect(resolved({ id: 'child', extends: 'base', fallbacks: [{ harness: 'pi' }] })).toEqual([{ harness: 'pi' }])
    expect(resolved({ id: 'child', extends: 'base', fallbacks: [] })).toEqual([])
  })

  it('come after the Agent’s own choice, at its effort, and never on its model', () => {
    expect(agentChoices({ harness: 'claude', model: 'opus', effort: 'high', fallbacks })).toEqual([
      { harness: 'claude', model: 'opus', effort: 'high' },
      { harness: 'codex', effort: 'high' },
      { harness: 'pi', model: 'glm', effort: 'low' }
    ])
  })

  it('leave one empty choice for an Agent that names nothing', () => {
    expect(agentChoices(undefined)).toEqual([{}])
  })
})

describe('launchChoices', () => {
  it('counts a launch with no choices as one choice from its own fields', () => {
    expect(launchChoices({ harness: 'pi', model: 'glm' })).toEqual([{ harness: 'pi', model: 'glm' }])
  })

  it('prefers the recorded choices over what an earlier attempt launched', () => {
    expect(launchChoices({ harness: 'pi', choices: [{}, { harness: 'pi' }] })).toEqual([{}, { harness: 'pi' }])
  })
})

describe('choiceLaunch', () => {
  it('marks effort ignored only on a Harness without the control', () => {
    expect(choiceLaunch({ harness: 'opencode', effort: 'high' })).toEqual({
      harness: 'opencode',
      effort: 'high',
      effortIgnored: true
    })
    expect(choiceLaunch({ harness: 'claude', effort: 'high' })).toEqual({ harness: 'claude', effort: 'high' })
    expect(choiceLaunch({ effort: 'high' })).toEqual({ effort: 'high' })
  })
})
