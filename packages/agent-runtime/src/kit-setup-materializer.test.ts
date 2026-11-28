import { describe, expect, it } from '@effect/vitest'
import { materializeKitSetup, type KitSetupEntry } from './kit-setup-materializer'

const declaredHooks = '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"guard"}]}]}}\n'

const kit: KitSetupEntry = {
  name: '@fixture/guard',
  version: '1.0.0',
  archive: {
    setup: {
      plugins: [{ name: 'kitman-hooks', policy: 'required', sources: [{ kind: 'local_path', path: 'plugins/guard' }] }],
      hooks: [{ name: 'audit', event: 'PostToolUse', policy: 'required', command: 'audit' }]
    },
    files: {
      'plugins/guard/.claude-plugin/plugin.json': { utf8: '{"name":"kitman-hooks"}\n' },
      'plugins/guard/hooks/hooks.json': { utf8: declaredHooks }
    }
  }
}

describe('materializeKitSetup', () => {
  it.each([
    ['claude', 'plugins'],
    ['codex', 'codex-marketplace/plugins']
  ] as const)('keeps a %s plugin a Kit names kitman-hooks beside the plugin of its direct hooks', (harness, root) => {
    const rendered = materializeKitSetup(harness, [kit])
    const generated = rendered.plugins.find(name => name !== 'kitman-hooks')

    expect(rendered.files[`${root}/kitman-hooks/hooks/hooks.json`]).toBe(declaredHooks)
    expect(rendered.plugins).toHaveLength(2)
    expect(rendered.files[`${root}/${generated}/hooks/hooks.json`]).toContain("'audit'")
  })

  it("lists only the Agent's skills and leaves the Kits' others to load by name", () => {
    const skillKit = (name: string, skills: readonly string[]): KitSetupEntry => ({
      name,
      version: '1.0.0',
      archive: {
        setup: {
          skills: skills.map(skill => ({
            name: skill,
            policy: 'recommended' as const,
            source: { kind: 'local_path' as const, path: `skills/${skill}` }
          }))
        },
        files: Object.fromEntries(skills.map(skill => [`skills/${skill}/SKILL.md`, { utf8: `# ${skill}\n` }]))
      }
    })

    const kits = [
      skillKit('@fixture/a', ['research', 'tdd', 'effect-ts', 'vue', 'nuxt']),
      skillKit('@fixture/b', ['kitman', 'ponytail', 'diagnosing-bugs', 'postgres-drizzle', 'stripe'])
    ]

    const rendered = materializeKitSetup('claude', kits, ['research'])

    expect(rendered.skills).toEqual(['research'])
    expect(rendered.files['.claude/skills/research/SKILL.md']).toBe('# research\n')
    expect(rendered.loadableSkills).toEqual([
      'tdd',
      'effect-ts',
      'vue',
      'nuxt',
      'kitman',
      'ponytail',
      'diagnosing-bugs',
      'postgres-drizzle',
      'stripe'
    ])

    for (const skill of rendered.loadableSkills) {
      expect(rendered.files[`${rendered.loadableRoot}/${skill}/SKILL.md`]).toBe(`# ${skill}\n`)
      expect(rendered.files[`.claude/skills/${skill}/SKILL.md`]).toBeUndefined()
    }

    // Without a list, as sync renders for a person's harness, every skill is listed.
    expect(materializeKitSetup('claude', kits).skills).toHaveLength(10)
  })
})
