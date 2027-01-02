// oxlint-disable-next-line effecttsgo/node-builtin-import -- runs the hook's sh command as agy does, with its payload
import { execFileSync } from 'node:child_process'
import { claudeSettings, claudeTools } from './harness-adapters.test-support'
import type { MaterializedKitSetup } from './kit-setup-materializer'
import { harnessTakesEffort, SessionKeptHarnessIds, ToollessHarnessIds, type AgentCapability } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  HarnessAdapters,
  harnessAdapter,
  kitmanMcpToolTimeout,
  lacksLoginSecret,
  resolveHarnessLaunch,
  sandboxedLaunch
} from './harness-adapters'

const mcp = { command: 'kitman', args: ['mcp', 'run'], environment: ['KITMAN_STEP_CREDENTIAL', 'KITMAN_API_URL'] }

const emptyKitSetup: MaterializedKitSetup = {
  files: {},
  skills: [],
  skillsRoot: '.claude/skills',
  loadableSkills: [],
  loadableRoot: 'kitman-skills',
  fitRules: [],
  plugins: [],
  mcpServers: [],
  mcpConfig: {},
  unsupported: []
}

const resolve = (id: string) => {
  const adapter = harnessAdapter(id)

  if (adapter === undefined) throw new Error(`missing ${id}`)

  return resolveHarnessLaunch({ adapter, model: 'model-x', mcp, configDir: '/run/kitman' })
}

const withBrief = (id: string, brief: string) => {
  const adapter = harnessAdapter(id)

  if (adapter === undefined) throw new Error(`missing ${id}`)

  return resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', brief })
}

describe('the Step brief in the system prompt', () => {
  test.each([
    ['claude', '--append-system-prompt-file'],
    ['pi', '--append-system-prompt']
  ])('gives %s the brief as a file passed to %s', (id, flag) => {
    const launch = withBrief(id, 'Do the Task.')

    expect(launch.args.slice(-2)).toEqual([flag, '/run/kitman/kitman-brief.md'])
    expect(launch.files).toContainEqual({ path: '/run/kitman/kitman-brief.md', content: 'Do the Task.' })
    expect(launch.systemBrief).toBe(true)
  })

  test('gives codex the brief as developer instructions', () => {
    const launch = withBrief('codex', 'Do the Task.')

    expect(launch.args.slice(-2)).toEqual(['-c', 'developer_instructions="Do the Task."'])
    expect(launch.systemBrief).toBe(true)
  })

  test('keeps a brief too long for one argument, and the brief for opencode, as the first message', () => {
    const long = withBrief('codex', 'x'.repeat(128 * 1024))
    const opencode = withBrief('opencode', 'Do the Task.')

    expect(long.args.some(arg => arg.startsWith('developer_instructions='))).toBe(false)
    expect(long.systemBrief).toBeUndefined()
    expect(opencode.systemBrief).toBeUndefined()
  })
})

const piLoginHosts = harnessAdapter('pi')?.loginHosts

describe('harness adapters', () => {
  test('ship claude, codex, pi, opencode and antigravity', () => {
    expect(HarnessAdapters.map(adapter => adapter.id)).toEqual(['claude', 'codex', 'pi', 'opencode', 'antigravity'])
  })

  test.each(['claude', 'opencode'])('keep %s’s temp files in its config directory, which goes with the Step', id => {
    expect(resolve(id).env).toMatchObject({ CLAUDE_CODE_TMPDIR: '/run/kitman/tmp' })
  })

  test('start claude with skipped permissions and Kitman MCP as an inline config', () => {
    const adapter = harnessAdapter('claude')

    if (adapter === undefined) throw new Error('missing claude')

    expect(resolveHarnessLaunch({ adapter, model: 'model-x', mcp, configDir: '/run/kitman', home: '/home/r' })).toEqual(
      {
        binary: 'claude',
        args: [
          '--setting-sources',
          'project,local',
          '--settings',
          claudeSettings,
          '--no-chrome',
          '--dangerously-skip-permissions',
          '--tools',
          claudeTools,
          '--strict-mcp-config',
          '--model',
          'model-x',
          '--mcp-config',
          '{"mcpServers":{"kitman":{"command":"kitman","args":["mcp","run"]}}}'
        ],
        env: {
          CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND: '1',
          CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
          CLAUDE_CODE_DISABLE_FEATURE_FLAGS: '1',
          ENABLE_TOOL_SEARCH: 'false',
          CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1',
          CLAUDE_CODE_SANDBOXED: '1',
          MCP_TOOL_TIMEOUT: '86400000',
          CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '86400000',
          CLAUDE_CODE_TMPDIR: '/run/kitman/tmp',
          CLAUDE_CODE_PLUGIN_CACHE_DIR: '/run/kitman/claude-plugins'
        },
        files: [{ path: '/run/kitman/claude-plugins/known_marketplaces.json/blocked', content: '' }],
        sandboxed: {
          env: {},
          globalConfig: {
            env: { CLAUDE_CONFIG_DIR: '/run/kitman/global-config' },
            path: '/run/kitman/global-config/.claude.json',
            source: '/home/r/.claude.json',
            keyField: 'primaryApiKey',
            hosts: ['api.anthropic.com'],
            referenceName: 'claude-api-key',
            links: [{ path: '/run/kitman/global-config/projects', target: '/home/r/.claude/projects' }]
          }
        }
      }
    )
  })

  test('start codex without its daemon, approvals or hook trust prompts and Kitman MCP as config overrides that forward the step variables', () => {
    const launch = resolve('codex')

    expect(launch).toEqual({
      binary: 'codex',
      args: [
        '--no-daemon',
        '--dangerously-bypass-approvals-and-sandbox',
        '--dangerously-bypass-hook-trust',
        '--model',
        'model-x',
        '-c',
        'mcp_servers.kitman.command="kitman"',
        '-c',
        'mcp_servers.kitman.args=["mcp","run"]',
        '-c',
        'mcp_servers.kitman.env_vars=["KITMAN_STEP_CREDENTIAL","KITMAN_API_URL"]',
        '-c',
        'mcp_servers.kitman.tool_timeout_sec=86400'
      ],
      env: {},
      files: [],
      sandboxed: {
        env: {},
        vmArgs: [
          '-c',
          'model_provider="kitman"',
          '-c',
          'model_providers.kitman.name="OpenAI"',
          '-c',
          'model_providers.kitman.base_url="https://api.openai.com/v1"',
          '-c',
          'model_providers.kitman.env_key="OPENAI_API_KEY"',
          '-c',
          'model_providers.kitman.wire_api="responses"',
          '-c',
          'model_providers.kitman.supports_websockets=false'
        ],
        vmSubscriptionArgs: ['-c', 'cli_auth_credentials_store="file"']
      }
    })
    expect(sandboxedLaunch(launch, 'vm').args).toEqual(
      expect.arrayContaining([
        'model_provider="kitman"',
        'model_providers.kitman.base_url="https://api.openai.com/v1"',
        'model_providers.kitman.env_key="OPENAI_API_KEY"',
        'model_providers.kitman.wire_api="responses"',
        'model_providers.kitman.supports_websockets=false'
      ])
    )
    const subscriptionArgs = sandboxedLaunch(launch, 'vm', { wayIn: 'subscription' }).args
    expect(subscriptionArgs).toContain('cli_auth_credentials_store="file"')
    expect(subscriptionArgs).not.toContain('model_provider="kitman"')
    expect(subscriptionArgs).not.toContain('model_providers.kitman.env_key="OPENAI_API_KEY"')
    expect(sandboxedLaunch(launch, 'docker')).toBe(launch)
  })

  test("start pi in an agent directory of the attempt's own, ignoring the repository's and the operator's setup", () => {
    const adapter = harnessAdapter('pi')

    if (adapter === undefined) throw new Error('missing pi')

    expect(resolveHarnessLaunch({ adapter, model: 'model-x', mcp, configDir: '/run/kitman', home: '/home/r' })).toEqual(
      {
        binary: 'pi',
        args: ['--no-skills', '--no-approve', '--model', 'model-x'],
        env: {
          PI_CODING_AGENT_DIR: '/run/kitman/agent',
          PI_CODING_AGENT_SESSION_DIR: '/run/kitman/agent/sessions'
        },
        files: [
          {
            path: '/run/kitman/agent/mcp.json',
            content:
              '{"mcpServers":{"kitman":{"command":"kitman","args":["mcp","run"],"env":{"KITMAN_STEP_CREDENTIAL":"${KITMAN_STEP_CREDENTIAL}","KITMAN_API_URL":"${KITMAN_API_URL}"},"timeout":86400,"exposure":"direct"}}}'
          }
        ],
        operatorFiles: {
          copies: [{ path: '/run/kitman/agent/models-store.json', source: '/home/r/.pi/agent/models-store.json' }],
          login: {
            path: '/run/kitman/agent/auth.json',
            source: '/home/r/.pi/agent/auth.json',
            format: 'pi',
            binary: 'pi',
            hosts: piLoginHosts,
            referenceName: 'pi-login',
            refresh: {
              args: ['auth', 'print-bearer-token', '--min-expiry', '15m', '--provider', '{provider}'],
              env: { PI_CODING_AGENT_DIR: '/home/r/.pi/agent' },
              within: '15 minutes'
            }
          },
          settings: {
            path: '/run/kitman/agent/settings.json',
            source: '/home/r/.pi/agent/settings.json',
            keys: ['defaultProvider', 'defaultModel', 'defaultThinkingLevel', 'modelThinkingLevels', 'httpProxy']
          },
          providers: {
            path: '/run/kitman/agent/models.json',
            source: '/home/r/.pi/agent/models.json',
            hosts: piLoginHosts,
            referenceName: 'pi-provider'
          }
        },
        sandboxed: { env: {}, vmArgs: ['--offline'] }
      }
    )
  })

  test('start opencode with auto approval and Kitman MCP in its config environment variable', () => {
    expect(resolve('opencode')).toMatchObject({
      binary: 'sh',
      args: ['-c', expect.any(String), 'opencode', '--auto'],
      env: {
        OPENCODE_CONFIG_CONTENT:
          '{"model":"model-x","mcp":{"kitman":{"type":"local","command":["kitman","mcp","run"],"environment":{"KITMAN_STEP_CREDENTIAL":"{env:KITMAN_STEP_CREDENTIAL}","KITMAN_API_URL":"{env:KITMAN_API_URL}"},"timeout":86400000}}}'
      },
      files: []
    })
  })

  test.each([
    [undefined, '-full_codemode'],
    ['', '-full_codemode'],
    ['all,todo', 'all,todo,-full_codemode']
  ])('keep opencode’s scripts in the foreground, with the operator’s other flags (%s)', (operator, flags) => {
    const { args } = resolve('opencode')

    const said = execFileSync('sh', ['-c', args[1] ?? '', 'sh', '-c', 'printf %s "$OPENCODE_FLAGS"'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', ...(operator === undefined ? undefined : { OPENCODE_FLAGS: operator }) }
    })

    expect(said).toBe(flags)
  })

  test('keep a sandboxed opencode’s data in its config directory, with a copy of the operator’s login', () => {
    const adapter = harnessAdapter('opencode')

    if (adapter === undefined) throw new Error('missing opencode')
    const launch = resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', home: '/home/operator' })

    expect(launch.env).not.toHaveProperty('XDG_DATA_HOME')
    expect(launch.renewedLogin).toBeUndefined()
    expect(launch.homeDirectory).toBeUndefined()
    expect(sandboxedLaunch(launch, 'srt')).toMatchObject({
      // The launch probes for --standalone through sh; its login is read and renewed with opencode itself.
      binary: 'sh',
      env: {
        XDG_CONFIG_HOME: '/home/operator/.config',
        XDG_DATA_HOME: '/run/kitman/data',
        XDG_STATE_HOME: '/run/kitman/state',
        CLAUDE_CODE_TMPDIR: '/run/kitman/tmp'
      },
      renewedLogin: {
        path: '/run/kitman/data/opencode/auth.json',
        source: '/home/operator/.local/share/opencode/auth.json',
        format: 'opencode',
        binary: 'opencode',
        referenceName: 'opencode-login'
      },
      homeDirectory: '/home/operator/.config/opencode'
    })
  })

  test('make a sandboxed opencode’s config directory under the operator’s XDG_CONFIG_HOME, where opencode looks', () => {
    const adapter = harnessAdapter('opencode')

    if (adapter === undefined) throw new Error('missing opencode')

    const launch = resolveHarnessLaunch({
      adapter,
      mcp,
      configDir: '/run/kitman',
      home: '/home/operator',
      configHome: '/srv/operator-config'
    })

    expect(sandboxedLaunch(launch, 'srt')).toMatchObject({
      env: { XDG_CONFIG_HOME: '/srv/operator-config' },
      homeDirectory: '/srv/operator-config/opencode'
    })
  })

  test('leave a containerised opencode’s config to its attempt-local home, not the operator’s XDG_CONFIG_HOME', () => {
    const adapter = harnessAdapter('opencode')

    if (adapter === undefined) throw new Error('missing opencode')

    const launch = resolveHarnessLaunch({
      adapter,
      mcp,
      configDir: '/run/kitman',
      home: '/home/operator',
      configHome: '/srv/operator-config'
    })

    expect(sandboxedLaunch(launch, 'docker').env).not.toHaveProperty('XDG_CONFIG_HOME')
    expect(sandboxedLaunch(launch, 'docker').env).toMatchObject({ XDG_DATA_HOME: '/run/kitman/data' })
  })

  test('leave a sandboxed launch of a harness that writes nothing to its home as it is', () => {
    const launch = resolve('codex')

    expect(sandboxedLaunch(launch, 'srt')).toBe(launch)
  })

  // claude: code.claude.com/docs/en/env-vars; codex: config reference; pi: docs/mcp.md; opencode: config.json schema.
  test('let a Kitman MCP tool call wait a day for a person’s answer, in each harness’s own setting', () => {
    const settings = Object.fromEntries(
      HarnessAdapters.map(adapter => [adapter.id, kitmanMcpToolTimeout(adapter, 86_400)])
    )

    expect(settings).toEqual({
      claude: { env: { MCP_TOOL_TIMEOUT: '86400000', CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '86400000' } },
      codex: { server: { tool_timeout_sec: 86_400 } },
      pi: { server: { timeout: 86_400 } },
      opencode: { server: { timeout: 86_400_000 } },
      antigravity: { server: { timeoutSeconds: 86_400 } }
    })
  })

  test('start antigravity in a home of its own, with Kitman MCP in its config and the worktree trusted', () => {
    const adapter = harnessAdapter('antigravity')

    if (adapter === undefined) throw new Error('missing antigravity')

    const launch = resolveHarnessLaunch({
      adapter,
      model: 'gemini-4-neon',
      effort: 'medium',
      mcp,
      configDir: '/run/kitman',
      home: '/home/r',
      workspace: '/work/tree'
    })

    expect(launch).toMatchObject({
      binary: 'agy',
      // Without --effort agy runs Neon at High.
      args: ['--dangerously-skip-permissions', '--model', 'gemini-4-neon', '--effort', 'medium'],
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '160K', HOME: '/run/kitman' },
      ownHome: {
        path: '/run/kitman',
        source: '/home/r',
        own: ['.gemini', '.agents'],
        directories: ['/run/kitman/.gemini/antigravity-cli/conversations'],
        copies: [
          {
            path: '/run/kitman/.gemini/antigravity-cli/cache/onboarding.json',
            source: '/home/r/.gemini/antigravity-cli/cache/onboarding.json'
          },
          {
            path: '/run/kitman/.gemini/antigravity-cli/jetski_state.pbtxt',
            source: '/home/r/.gemini/antigravity-cli/jetski_state.pbtxt'
          }
        ]
      }
    })

    const withEffort = resolveHarnessLaunch({
      adapter,
      model: 'gemini-3-pro',
      effort: 'medium',
      mcp,
      configDir: '/run/kitman',
      home: '/home/r',
      workspace: '/work/tree'
    })

    expect(withEffort.args).toEqual(['--dangerously-skip-permissions', '--model', 'gemini-3-pro', '--effort', 'medium'])
    // It starts a server with its own environment and expands no variable in this file.
    expect(launch.files).toEqual([
      {
        path: '/run/kitman/.gemini/config/mcp_config.json',
        content: '{"mcpServers":{"kitman":{"command":"kitman","args":["mcp","run"],"timeoutSeconds":86400}}}'
      },
      {
        path: '/run/kitman/.gemini/antigravity-cli/settings.json',
        content: expect.stringContaining('"trustedWorkspaces":["/work/tree"]')
      },
      { path: '/run/kitman/.gemini/config/hooks.json', content: expect.stringContaining('kitman-bounded-reads') }
    ])
    const settingsFile = launch.files.find(file => file.path === '/run/kitman/.gemini/antigravity-cli/settings.json')
    expect(JSON.parse(String(settingsFile?.content))).toMatchObject({
      agentMode: 'accept-edits',
      toolPermission: 'always-proceed',
      allowNonWorkspaceAccess: true,
      enableTerminalSandbox: false,
      artifactReviewPolicy: 'always-proceed',
      orchestrator: { planner: '', executor: 'Gemini Helium (High)' },
      trustedWorkspaces: ['/work/tree']
    })
  })

  test('resume a restored antigravity conversation by its id, and start a new one with none', () => {
    const adapter = harnessAdapter('antigravity')

    if (adapter === undefined) throw new Error('missing antigravity')

    const id = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'

    const launch = (session: { readonly id: string; readonly transcript?: string }) =>
      resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', home: '/home/r', session }).args

    expect(launch({ id, transcript: `/run/kitman/.gemini/antigravity-cli/brain/${id}/transcript_full.jsonl` })).toEqual(
      ['--conversation', id, '--dangerously-skip-permissions']
    )
    expect(launch({ id })).toEqual(['--dangerously-skip-permissions'])
  })

  test('start an antigravity Orchestrator without --effort, which agy refuses for it', () => {
    const adapter = harnessAdapter('antigravity')

    if (adapter === undefined) throw new Error('missing antigravity')

    const launch = resolveHarnessLaunch({
      adapter,
      model: 'gemini-pro-orchestrator-neon',
      effort: 'high',
      mcp,
      configDir: '/run/kitman',
      home: '/home/r',
      workspace: '/work/tree'
    })

    expect(launch.args).toEqual(['--dangerously-skip-permissions', '--model', 'gemini-pro-orchestrator-neon'])
  })

  test.each(['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'])(
    'start antigravity with effort-suffixed model %s without --effort, which agy 1.6.6 rejects',
    model => {
      const adapter = harnessAdapter('antigravity')

      if (adapter === undefined) throw new Error('missing antigravity')

      const launch = resolveHarnessLaunch({
        adapter,
        model,
        effort: 'medium',
        mcp,
        configDir: '/run/kitman',
        home: '/home/r',
        workspace: '/work/tree'
      })

      expect(launch.args).toEqual(['--dangerously-skip-permissions', '--model', model])
    }
  )

  test('keep antigravity --model and --effort behavior for unsuffixed and omitted models', () => {
    const adapter = harnessAdapter('antigravity')

    if (adapter === undefined) throw new Error('missing antigravity')

    const launch = (options: { readonly model?: string; readonly effort?: 'medium' }) =>
      resolveHarnessLaunch({
        adapter,
        ...options,
        mcp,
        configDir: '/run/kitman',
        home: '/home/r',
        workspace: '/work/tree'
      }).args

    expect(launch({ model: 'gemini-4-neon', effort: 'medium' })).toEqual([
      '--dangerously-skip-permissions',
      '--model',
      'gemini-4-neon',
      '--effort',
      'medium'
    ])
    expect(launch({ model: 'gemini-4-neon' })).toEqual(['--dangerously-skip-permissions', '--model', 'gemini-4-neon'])
    expect(launch({})).toEqual(['--dangerously-skip-permissions'])
  })

  type ReadFileArgs = {
    readonly Path: string
    readonly StartLine?: number
    readonly EndLine?: number
    readonly ByteOffset?: number
  }

  test('bound an antigravity read_file without a range to 250 lines, and allow every other read', () => {
    const adapter = harnessAdapter('antigravity')

    if (adapter === undefined) throw new Error('missing antigravity')

    const launch = resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', home: '/home/r' })
    const hooks = launch.files.find(file => file.path === '/run/kitman/.gemini/config/hooks.json')
    const handler = JSON.parse(String(hooks?.content))['kitman-bounded-reads'].PreToolUse[0]

    const decide = (args: ReadFileArgs, lastUserInput = '') =>
      JSON.parse(
        execFileSync('sh', ['-c', handler.hooks[0].command], {
          input: JSON.stringify({ hookEventName: 'PreToolUse', lastUserInput, toolCall: { name: 'read_file', args } })
        }).toString()
      )

    expect(handler.matcher).toBe('^read_file$')
    expect(decide({ Path: '/w/a.ts' })).toEqual({ decision: 'allow', overwrite: { StartLine: 1, EndLine: 250 } })
    expect(decide({ Path: '/w/a.ts', StartLine: 900, EndLine: 950 })).toEqual({ decision: 'allow' })
    expect(decide({ Path: '/w/a.ts', EndLine: 40 })).toEqual({ decision: 'allow' })
    expect(decide({ Path: '/w/a.bin', ByteOffset: 4096 })).toEqual({ decision: 'allow' })
    // A brief that quotes the arguments leaves the cap on.
    expect(decide({ Path: '/w/a.ts' }, 'Pass {"StartLine": 1, "EndLine": 9}')).toEqual({
      decision: 'allow',
      overwrite: { StartLine: 1, EndLine: 250 }
    })
  })

  test('set no tool timeout for a harness without such a setting', () => {
    const adapter = harnessAdapter('pi')

    if (adapter === undefined) throw new Error('missing pi')

    const { mcpToolTimeout: _, ...pi } = adapter

    expect(kitmanMcpToolTimeout(pi, 86_400)).toBeUndefined()
    expect(resolveHarnessLaunch({ adapter: pi, mcp, configDir: '/run/kitman' }).files[0]?.content).not.toContain(
      'timeout'
    )
  })

  test('start a claude session with the id Kitman chose, and resume it from its restored transcript', () => {
    const adapter = HarnessAdapters[0]

    if (adapter === undefined) throw new Error('missing claude')

    const launch = (session: { readonly id: string; readonly transcript?: string }) =>
      resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', session }).args.slice(0, 2)

    expect(launch({ id: 'a1b2' })).toEqual(['--session-id', 'a1b2'])
    expect(launch({ id: 'a1b2', transcript: '/home/r/.claude/projects/-w/a1b2.jsonl' })).toEqual([
      '--resume',
      '/home/r/.claude/projects/-w/a1b2.jsonl'
    ])
  })

  test('launch every claude Step without remote feature flags, which add tools past --tools, and only claude', () => {
    const launch = (
      id: string,
      options: {
        readonly toolless?: boolean
        readonly session?: { readonly id: string; readonly transcript?: string }
      } = {}
    ) => {
      const adapter = harnessAdapter(id)

      if (adapter === undefined) throw new Error(`missing ${id}`)

      return resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', ...options })
    }

    for (const claude of [
      launch('claude'),
      launch('claude', { toolless: true }),
      launch('claude', { session: { id: 'a1b2', transcript: '/home/r/.claude/projects/-w/a1b2.jsonl' } })
    ]) {
      expect(claude.env.CLAUDE_CODE_DISABLE_FEATURE_FLAGS).toBe('1')
      expect(claude.env).not.toHaveProperty('CLAUDE_CODE_ENTRYPOINT')
      expect(claude.args).not.toContain('--disallowedTools')
    }

    for (const other of ['pi', 'codex'])
      expect(launch(other).env).not.toHaveProperty('CLAUDE_CODE_DISABLE_FEATURE_FLAGS')
  })

  test('give every claude Step a plugins root of its own that can register no marketplace, so it is recommended no plugin', () => {
    const adapter = harnessAdapter('claude')

    if (adapter === undefined) throw new Error('missing claude')

    const launch = resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', home: '/home/r' })

    const launches = [
      launch,
      resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', toolless: true }),
      resolveHarnessLaunch({
        adapter,
        mcp,
        configDir: '/run/kitman',
        session: { id: 'a1b2', transcript: '/home/r/.claude/projects/-w/a1b2.jsonl' }
      }),
      sandboxedLaunch(launch, 'srt'),
      sandboxedLaunch(launch, 'docker')
    ]

    for (const { env, files } of launches) {
      expect(env.CLAUDE_CODE_PLUGIN_CACHE_DIR).toBe('/run/kitman/claude-plugins')
      expect(files).toContainEqual({
        path: '/run/kitman/claude-plugins/known_marketplaces.json/blocked',
        content: ''
      })
    }
  })

  test('resume a codex session as a subcommand in the current directory, and start one as usual', () => {
    const adapter = harnessAdapter('codex')

    if (adapter === undefined) throw new Error('missing codex')

    const launch = (session: { readonly id: string; readonly transcript?: string }) =>
      resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', session }).args.slice(0, 5)

    expect(launch({ id: 'c3d4' })[0]).toBe('--no-daemon')
    expect(launch({ id: 'c3d4', transcript: '/home/r/.codex/sessions/rollout-c3d4.jsonl' })).toEqual([
      'resume',
      'c3d4',
      '-c',
      'tui.resume_cwd="current"',
      '--no-daemon'
    ])
  })

  test('start a pi session with the id Kitman chose, and resume it from its restored session file', () => {
    const adapter = harnessAdapter('pi')

    if (adapter === undefined) throw new Error('missing pi')

    const launch = (session: { readonly id: string; readonly transcript?: string }) =>
      resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', session }).args.slice(0, 2)

    expect(launch({ id: 'e5f6' })).toEqual(['--session-id', 'e5f6'])
    expect(launch({ id: 'e5f6', transcript: '/home/r/.pi/agent/sessions/--w--/t_e5f6.jsonl' })).toEqual([
      '--session',
      '/home/r/.pi/agent/sessions/--w--/t_e5f6.jsonl'
    ])
  })

  test('give opencode a database session resume form and allow models.opencode.ai without sending keys there', () => {
    const adapter = harnessAdapter('opencode')

    if (adapter === undefined) throw new Error('missing opencode')

    expect(adapter.providerHosts).toContain('models.opencode.ai')
    expect(adapter.session).toEqual({
      location: { root: 'data/opencode', layout: 'database', inConfigDir: true },
      resume: ['--session', '{session}']
    })
    expect(HarnessAdapters.filter(row => row.session === undefined)).toEqual([])
  })

  // pi --help; claude --help; codex config reference (model_reasoning_effort).
  test('pass effort in each harness’s own form, and nothing to opencode', () => {
    const effortArgs = Object.fromEntries(
      HarnessAdapters.map(adapter => {
        const plain = resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman' }).args
        const args = resolveHarnessLaunch({ adapter, effort: 'high', mcp, configDir: '/run/kitman' }).args

        expect(args.slice(0, plain.length)).toEqual(plain)

        return [adapter.id, args.slice(plain.length)]
      })
    )

    expect(effortArgs).toEqual({
      claude: ['--effort', 'high'],
      codex: ['-c', 'model_reasoning_effort="high"'],
      pi: ['--thinking', 'high'],
      opencode: [],
      antigravity: ['--effort', 'high']
    })
  })

  test('start claude and pi tool-less, with Kitman MCP their only tools, and mark the others as unable to', () => {
    const toolless = (id: string) => {
      const adapter = harnessAdapter(id)

      if (adapter === undefined) throw new Error(`missing ${id}`)

      return resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', toolless: true })
    }

    expect(toolless('claude').args).toEqual([
      '--setting-sources',
      'project,local',
      '--settings',
      claudeSettings,
      '--no-chrome',
      '--dangerously-skip-permissions',
      '--tools',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{"kitman":{"command":"kitman","args":["mcp","run"]}}}'
    ])
    expect(toolless('pi')).toMatchObject({
      args: ['--no-skills', '--no-approve', '--tools', 'mcp__kitman__*', '--no-extensions', '-e', 'builtin:mcp'],
      files: [
        {
          path: '/run/kitman/agent/mcp.json',
          content: expect.stringContaining('"timeout":86400,"exposure":"direct"')
        }
      ]
    })
    expect(HarnessAdapters.filter(adapter => adapter.toolless === undefined).map(adapter => adapter.id)).toEqual([
      'codex',
      'opencode',
      'antigravity'
    ])
    expect(HarnessAdapters.filter(adapter => adapter.toolless !== undefined).map(adapter => adapter.id)).toEqual([
      ...ToollessHarnessIds
    ])
  })

  test('route a tool-less Step only to the Harnesses whose adapter can start it tool-less', () => {
    expect(
      new Set(HarnessAdapters.filter(adapter => adapter.toolless !== undefined).map(adapter => adapter.id))
    ).toEqual(new Set(ToollessHarnessIds))
  })

  test('keep sessions only for the Harnesses whose adapter can resume a session', () => {
    expect(
      new Set(HarnessAdapters.filter(adapter => adapter.session?.resume !== undefined).map(adapter => adapter.id))
    ).toEqual(new Set(SessionKeptHarnessIds))
  })

  test('hold Codex to the key in its own login file, and pi to its login’s keys, while subscription logins are blocked', () => {
    const launch = (id: string) => {
      const adapter = harnessAdapter(id)

      if (adapter === undefined) throw new Error(`missing ${id}`)

      return resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', home: '/home/r', keysOnly: true })
    }

    expect(launch('codex').args).toContain('cli_auth_credentials_store="file"')
    expect(launch('pi').operatorFiles?.login.keysOnly).toBe(true)
  })

  describe('switch web search off with the setting each Harness documents', () => {
    const launch = (id: string, webSearchOff: boolean) => {
      const adapter = harnessAdapter(id)

      if (adapter === undefined) throw new Error(`missing ${id}`)

      return resolveHarnessLaunch({
        adapter,
        mcp,
        configDir: '/run/kitman',
        home: '/home/r',
        tools: ['web'],
        ...(webSearchOff ? { webSearchOff } : undefined)
      })
    }

    const antigravityHook = (webSearchOff: boolean, tool: string) => {
      const content = launch('antigravity', webSearchOff).files.filter(file => file.path.endsWith('/hooks.json'))
      expect(content).toHaveLength(1)

      const hooks: Record<string, { PreToolUse: { matcher: string; hooks: { command: string }[] }[] }> = JSON.parse(
        String(content[0]?.content)
      )

      return Object.values(hooks)
        .flatMap(hook => hook.PreToolUse)
        .find(({ matcher }) => new RegExp(matcher).test(tool))?.hooks[0]?.command
    }

    test('Claude Code: its WebSearch tool is disallowed, whatever the capabilities, and WebFetch stays', () => {
      const { args } = launch('claude', true)

      expect(args[args.indexOf('--disallowedTools') + 1]).toBe('WebSearch')
      // The flag takes every value up to the next flag.
      expect(args[args.indexOf('--disallowedTools') + 2]).toMatch(/^--/)
      expect(args[args.indexOf('--tools') + 1]?.split(',')).toContain('WebFetch')

      const allowed = launch('claude', false).args

      expect(allowed).not.toContain('--disallowedTools')
      expect(allowed[allowed.indexOf('--tools') + 1]?.split(',')).toContain('WebSearch')
    })

    test('Codex: its web_search config is disabled', () => {
      const { args } = launch('codex', true)

      expect(args[args.indexOf('web_search="disabled"') - 1]).toBe('-c')
      expect(launch('codex', false).args.join(' ')).not.toContain('web_search')
    })

    test('Antigravity: a hook denies search_web, beside the one that bounds its reads', () => {
      const command = antigravityHook(true, 'search_web')

      expect(JSON.parse(execFileSync('sh', ['-c', command ?? ''], { input: '{}' }).toString())).toEqual({
        decision: 'deny',
        reason: expect.stringContaining('Web search')
      })
      expect(antigravityHook(true, 'read_file')).toBe(antigravityHook(false, 'read_file'))
      expect(antigravityHook(false, 'read_file')).toBeDefined()
      expect(antigravityHook(false, 'search_web')).toBeUndefined()
    })

    test('a resumed session keeps it off', () => {
      const adapter = harnessAdapter('codex')

      if (adapter === undefined) throw new Error('missing codex')

      expect(
        resolveHarnessLaunch({
          adapter,
          mcp,
          configDir: '/run/kitman',
          session: { id: 'session-1', transcript: '/s.jsonl' },
          webSearchOff: true
        }).args
      ).toContain('web_search="disabled"')
    })

    test.each(['pi', 'opencode'])('%s has no web search of its own, so it launches the same', id => {
      expect(harnessAdapter(id)?.webSearchOff).toBeUndefined()
      expect(launch(id, true)).toEqual(launch(id, false))
    })

    // Antigravity is intentionally left out of `vm`: KIT-1409 recorded it as staying on host.
    test('fitting a launch to vm keeps webSearchOff args, env and config files for Claude Code and Codex', () => {
      const claude = launch('claude', true)
      const claudeVm = sandboxedLaunch(claude, 'vm')
      expect(claudeVm.args[claudeVm.args.indexOf('--disallowedTools') + 1]).toBe('WebSearch')
      expect(claudeVm.env).toEqual(claude.env)
      expect(claudeVm.files).toEqual(claude.files)

      const codex = launch('codex', true)
      const codexVm = sandboxedLaunch(codex, 'vm')
      expect(codexVm.args[codexVm.args.indexOf('web_search="disabled"') - 1]).toBe('-c')
      expect(codexVm.args).toContain('model_provider="kitman"')
      expect(codexVm.env).toEqual(codex.env)
      expect(codexVm.files).toEqual(codex.files)
    })
  })

  describe("apply an Agent's tool capabilities as far as each Harness allows", () => {
    const launch = (id: string, tools: readonly AgentCapability[], skills: readonly string[] = []) => {
      const adapter = harnessAdapter(id)

      if (adapter === undefined) throw new Error(`missing ${id}`)

      return resolveHarnessLaunch({
        adapter,
        mcp,
        configDir: '/run/kitman',
        tools,
        ...(skills.length === 0 ? undefined : { kitSetup: { ...emptyKitSetup, skills: [...skills] } })
      }).args
    }

    const claudeAllowed = (args: readonly string[]) => args[args.indexOf('--tools') + 1]?.split(',') ?? []

    test('Claude Code: the base tools, Skill only with listed skills, and each capability’s tools', () => {
      expect(claudeAllowed(launch('claude', []))).toEqual([
        'Bash',
        'Read',
        'Edit',
        'Write',
        'Grep',
        'Glob',
        'Monitor',
        'TaskStop',
        'REPL'
      ])
      expect(claudeAllowed(launch('claude', [], ['tdd']))).toContain('Skill')
      expect(claudeAllowed(launch('claude', ['web']))).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch']))
      expect(claudeAllowed(launch('claude', ['artifacts', 'browser']))).toEqual(
        expect.arrayContaining(['Artifact', 'ArtifactComments', 'ArtifactData', 'DesignSync'])
      )
      expect(claudeAllowed(launch('claude', ['subagents']))).toContain('Agent')
      expect(launch('claude', [])).toContain('--no-chrome')
      expect(launch('claude', ['artifacts', 'browser'])).toContain('--chrome')
      expect(launch('claude', ['artifacts', 'browser'])).not.toContain('--no-chrome')
    })

    // KIT-534: Code Mode turns Claude in Chrome off, so a Step with the browser capability starts without Code Mode.
    test('Claude Code runs in Code Mode unless the Step has the browser capability', () => {
      const adapter = harnessAdapter('claude')

      if (adapter === undefined) throw new Error('missing claude')

      const env = (tools: readonly AgentCapability[]) =>
        resolveHarnessLaunch({ adapter, mcp, configDir: '/run/kitman', tools }).env

      expect(env([])).toMatchObject({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' })
      expect(env(['artifacts', 'browser'])).toMatchObject({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '0' })
    })

    test('Claude Code never offers a tool Kitman replaces, whatever the capabilities', () => {
      const allowed = claudeAllowed(launch('claude', ['web', 'subagents', 'artifacts', 'browser'], ['tdd']))

      for (const removed of [
        'Workflow',
        'ScheduleWakeup',
        'CronCreate',
        'RemoteTrigger',
        'PushNotification',
        'SendFeedback',
        'AskUserQuestion',
        'EnterPlanMode',
        'ExitPlanMode',
        'EnterWorktree',
        'ExitWorktree',
        'ListAgents',
        'SendMessage',
        'SendToProject',
        'ReportFindings',
        'NotebookEdit',
        'EndConversation'
      ])
        expect(allowed).not.toContain(removed)
    })

    test('pi and Codex launch the same whatever the capabilities', () => {
      expect(launch('pi', ['web', 'browser'])).toEqual(launch('pi', []))
      expect(launch('codex', ['web', 'artifacts'])).toEqual(launch('codex', []))
    })
  })

  test("let a sandboxed pi reach its openai-codex provider's ChatGPT login hosts", () => {
    expect(harnessAdapter('pi')?.providerHosts).toEqual(expect.arrayContaining(['chatgpt.com', 'auth.openai.com']))
  })

  test('agree with the control plane on which harnesses take effort', () => {
    expect(Object.fromEntries(HarnessAdapters.map(adapter => [adapter.id, harnessTakesEffort(adapter.id)]))).toEqual(
      Object.fromEntries(HarnessAdapters.map(adapter => [adapter.id, adapter.effortArgs !== undefined]))
    )
  })
})

describe('lacksLoginSecret', () => {
  test('is true when the Step has none of the Secrets the harness signs in with', () => {
    expect(lacksLoginSecret('codex', undefined)).toBe(true)
    expect(lacksLoginSecret('codex', { ANTHROPIC_API_KEY: 'a' })).toBe(true)
  })

  test('is false when the Step has one of them', () => {
    expect(lacksLoginSecret('codex', { OPENAI_API_KEY: 'o' })).toBe(false)
    expect(lacksLoginSecret('claude', { CLAUDE_CODE_OAUTH_TOKEN: 't' })).toBe(false)
  })

  test('is false for a harness that lists no login Secrets', () => {
    expect(lacksLoginSecret('opencode', undefined)).toBe(false)
    expect(lacksLoginSecret('unknown', undefined)).toBe(false)
  })
})
