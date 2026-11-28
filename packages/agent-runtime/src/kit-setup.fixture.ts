import { kitmanSkillFiles } from './kitman-skill-files.generated'
import type { SetupArchive } from '@kitman/core/kit-setup'

type FixtureKit = { readonly name: string; readonly version: string; readonly archive: SetupArchive }

/** The nearer layer: a Team's Kit. */
export const teamKit: FixtureKit = {
  name: '@fixture/team-kit',
  version: '1.0.0',
  archive: {
    setup: {
      instructions: 'instructions.md',
      skills: [{ name: 'review', policy: 'recommended', source: { kind: 'local_path', path: 'skills/review' } }],
      plugins: [{ name: 'lint', policy: 'recommended', sources: [{ kind: 'local_path', path: 'plugins/lint' }] }],
      mcpServers: [
        {
          name: 'linear',
          policy: 'recommended',
          transport: {
            kind: 'streamable_http',
            url: 'https://mcp.linear.app/mcp',
            headers: { Authorization: 'Bearer {env:LINEAR_TOKEN}' }
          }
        }
      ]
    },
    files: {
      'instructions.md': { utf8: 'Review every change against the team checklist.\n' },
      'skills/review/SKILL.md': {
        utf8: '---\nname: review\ndescription: Review the team way.\n---\n\nUse the team checklist.\n'
      },
      'plugins/lint/.claude-plugin/plugin.json': { utf8: '{ "name": "lint" }\n' },
      'plugins/lint/hooks/hooks.json': { utf8: '{ "hooks": {} }\n' },
      'plugins/lint/assets/icon.png': { base64: 'iVBORw==' }
    }
  }
}

/** The farther layer: the Workspace's Kit, whose `review` skill the Team's replaces. */
export const workspaceKit: FixtureKit = {
  name: '@fixture/workspace-kit',
  version: '2.0.0',
  archive: {
    setup: {
      instructions: 'instructions.md',
      skills: [
        { name: 'review', policy: 'recommended', source: { kind: 'local_path', path: 'skills/review' } },
        { name: 'tone', policy: 'recommended', source: { kind: 'local_path', path: 'skills/tone' } }
      ],
      mcpServers: [
        { name: 'notes', policy: 'recommended', transport: { kind: 'stdio', command: 'git', args: ['--version'] } }
      ]
    },
    files: {
      'instructions.md': { utf8: 'Write in a calm tone.\n' },
      'skills/review/SKILL.md': {
        utf8: '---\nname: review\ndescription: Review the workspace way.\n---\n\nUse the workspace checklist.\n'
      },
      'skills/tone/SKILL.md': { utf8: '---\nname: tone\ndescription: Keep a calm tone.\n---\n\nWrite calmly.\n' }
    }
  }
}

export const instructionsBlock = [
  '<!-- KITMAN_KITS_START -->',
  '## @fixture/team-kit',
  '',
  'Review every change against the team checklist.',
  '',
  '## @fixture/workspace-kit',
  '',
  'Write in a calm tone.',
  '<!-- KITMAN_KITS_END -->',
  ''
].join('\n')

const lintPlugin = (root: string) => ({
  [`${root}/lint/.claude-plugin/plugin.json`]: '{ "name": "lint" }\n',
  [`${root}/lint/hooks/hooks.json`]: '{ "hooks": {} }\n',
  [`${root}/lint/assets/icon.png`]: new Uint8Array([0x89, 0x50, 0x4e, 0x47])
})

const teamReview = '---\nname: review\ndescription: Review the team way.\n---\n\nUse the team checklist.\n'

const tone = '---\nname: tone\ndescription: Keep a calm tone.\n---\n\nWrite calmly.\n'

/** Every file the two Kits put in a harness home, by Harness and path, with the Team Kit nearest. */
export const expectedKitFiles: Readonly<Record<'claude' | 'codex', Readonly<Record<string, string | Uint8Array>>>> = {
  claude: {
    '.claude/skills/review/SKILL.md': teamReview,
    '.claude/skills/tone/SKILL.md': tone,
    'CLAUDE.md': instructionsBlock,
    '.mcp.json': `${JSON.stringify(
      {
        mcpServers: {
          linear: {
            type: 'http',
            url: 'https://mcp.linear.app/mcp',
            headers: { Authorization: 'Bearer ${LINEAR_TOKEN}' }
          },
          notes: { type: 'stdio', command: 'git', args: ['--version'] }
        }
      },
      null,
      2
    )}\n`,
    ...lintPlugin('plugins')
  },
  codex: {
    'skills/review/SKILL.md': teamReview,
    'skills/tone/SKILL.md': tone,
    'AGENTS.md': instructionsBlock,
    'codex-marketplace/.agents/plugins/marketplace.json': `${JSON.stringify(
      {
        name: 'kitman',
        interface: { displayName: 'Kitman' },
        plugins: [
          {
            name: 'lint',
            source: { source: 'local', path: './plugins/lint' },
            policy: { installation: 'INSTALLED_BY_DEFAULT', authentication: 'ON_INSTALL' },
            category: 'Productivity'
          }
        ]
      },
      null,
      2
    )}\n`,
    ...lintPlugin('codex-marketplace/plugins')
  }
}

/** Kitman's own skill in a Step's home: loadable by name, as no Agent lists it. */
export const loadableKitmanSkill = Object.fromEntries(
  Object.entries(kitmanSkillFiles).map(([file, text]) => [`kitman-skills/kitman/${file}`, text])
)
