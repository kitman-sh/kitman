import { homedir } from 'node:os'
import type { AgentCapability, AgentEffort, HarnessWayIn } from '@kitman/core'
import type * as Duration from 'effect/Duration'
import { claudeSubscriptionVariable } from './env'
import { tomlInline, type MaterializedKitSetup } from './kit-setup-materializer'

/** How a login file holds each provider's tokens. */
export type LoginFormat = 'pi' | 'opencode'

const anthropicHosts = ['api.anthropic.com', 'console.anthropic.com', 'claude.ai']

const githubCopilotHosts = ['api.githubcopilot.com', '*.githubcopilot.com']

/** The operator's login as a launch carries it: a copy without refresh tokens, which the Runner renews from `source`. */
export type RenewedLogin = {
  /** Where the harness reads the copy. */
  readonly path: string
  readonly source: string
  readonly format: LoginFormat
  /** The Harness's own executable, which reads and renews the login on the host; never the launch's wrapper. */
  readonly binary: string
  /** The Step gets the login's API keys and no account's login. */
  readonly keysOnly?: boolean
  /** Where each provider's token may go, by its key in the file; a Step held by reference gets no other provider's. */
  readonly hosts: Readonly<Record<string, readonly string[]>>
  /** Names the references a Step holds the tokens under, as `<name>-<provider>`. */
  readonly referenceName: string
  /** Providers whose refresh token is the credential the Harness sends, held by reference for these hosts, not blanked. */
  readonly refreshTokenHosts?: Readonly<Record<string, readonly string[]>>
  /** Refreshes a provider's token on the host, under the lock beside `source`; `{provider}` is its id. */
  readonly refresh: {
    readonly args: readonly string[]
    readonly env: Readonly<Record<string, string>>
    readonly within: Duration.Input
  }
}

/**
 * Harness adapters are rows of data: how to start each agent CLI with auto permissions and connect it to
 * Kitman MCP. Adding a harness means adding a row.
 */
export type HarnessAdapter = {
  readonly id: string
  /** The canonical executable. */
  readonly binary: string
  /** Executables it leaves running for itself once the agent has run a command, by name. */
  readonly daemons?: readonly string[]
  readonly form: 'interactive' | 'headless'
  /** Absent where the harness takes the model from the config Kitman gives it. */
  readonly modelFlag?: string
  /** Where the harness keeps its login; a sandbox denies other harnesses' to the agent. */
  readonly auth: readonly string[]
  /** What srt lets it read of the home directory: its login, not the sessions and history beside it. */
  readonly loginFiles?: readonly string[]
  /** The Secrets it can sign in with where the Step's Secrets are its only login, as in docker. */
  readonly loginSecrets?: readonly string[]
  /**
   * The owner's subscription token, which only its own harness may use: a Step outside docker gets `variable` from the
   * Runner's environment unchanged, where none of its other `loginSecrets` is set, and srt opens no TLS to `hosts`.
   * In `vm`, `vmHosts` are the only provider hosts Egress allows for a subscription Step (none decrypted).
   */
  readonly subscription?: {
    readonly variable: string
    readonly hosts: readonly string[]
    readonly vmHosts?: readonly string[]
  }
  /** The operator's login files that no sandboxed Step may read. */
  readonly deniedLoginFiles?: readonly string[]
  /** The model providers it reaches, which a sandboxed Step's network allows. */
  readonly providerHosts: readonly string[]
  /** Where each provider's token in its login may go, by the provider's key there. */
  readonly loginHosts?: Readonly<Record<string, readonly string[]>>
  /** Where each provider's refresh token may go, for a provider whose Harness sends it as its credential. */
  readonly loginRefreshHosts?: Readonly<Record<string, readonly string[]>>
  /**
   * Its global config under the home directory, which can hold an API key in `keyField`. A sandboxed Step reads a copy
   * in the directory `variable` names, with the key a placeholder for `hosts`, and `links` back to the operator's
   * directories it keeps writing, such as its sessions.
   */
  readonly globalConfig?: {
    readonly file: string
    readonly variable: string
    readonly keyField: string
    readonly hosts: readonly string[]
    readonly referenceName: string
    /** By their name in the copy's directory, the directories under the home directory they link to. */
    readonly links: Readonly<Record<string, string>>
  }
  /** Arguments that set the Agent's effort; `{effort}` is its level. Absent where the harness has no such control. */
  readonly effortArgs?: readonly string[]
  /** Models for which `effortArgs` must be omitted because the harness rejects `--effort` for them. */
  readonly effortUnsupportedModels?: readonly string[]
  /** Pattern matching models for which `effortArgs` must be omitted because the harness rejects `--effort` for them. */
  readonly effortUnsupportedModelPattern?: RegExp
  readonly autoPermissionArgs: readonly string[]
  /** Variables every launch sets. */
  readonly env?: Readonly<Record<string, string>>
  /** Arguments every launch passes, a resumed one too. */
  readonly requiredArgs?: readonly string[]
  /** Arguments appended only in `vm`, after the adapter's normal launch arguments. */
  readonly vmArgs?: readonly string[]
  /** Arguments appended in `vm` when signing in with a subscription login instead of `vmArgs`. */
  readonly vmSubscriptionArgs?: readonly string[]
  /** A flag passed where the binary's `--help` lists it. It is read at launch, so inside a sandbox it is the sandbox's binary. */
  readonly flagWhereListed?: string
  /** A setting added last to a comma-separated variable at launch, where it wins over the operator's own before it. */
  readonly addedSetting?: { readonly variable: string; readonly setting: string }
  /** How a launch that keeps the harness's own tools chooses which of them a Step gets; absent where it cannot. */
  readonly tools?: {
    /** Takes the allowed tools, comma-separated. */
    readonly flag: string
    readonly base: readonly string[]
    /** Allowed when the Step lists skills. */
    readonly skill: string
    readonly capabilities: Partial<Record<AgentCapability, readonly string[]>>
    /** Passed beside the allowlist. */
    readonly args: readonly string[]
  }
  /** Arguments that turn the harness's browser integration on or off, by the `browser` capability. */
  readonly browserArgs?: {
    readonly on: readonly string[]
    readonly off: readonly string[]
    /** Set when the integration is on, over the adapter's `env`. */
    readonly onEnv?: Readonly<Record<string, string>>
  }
  /** How the harness runs with Kitman MCP's tools alone; absent where it cannot take its own away. */
  readonly toolless?: {
    readonly args: readonly string[]
  }
  readonly mcp: HarnessMcp
  /** Fields on Kitman's server entry in a harness that reads it from a file. */
  readonly serverFields?: Readonly<Record<string, string | boolean>>
  /**
   * The agent directory each attempt gets under its config directory, in place of the operator's, so their skills,
   * extensions and MCP servers never reach the Step.
   */
  readonly agentDir?: {
    /** Under the config directory. */
    readonly path: string
    /** Set to the directory. */
    readonly variable: string
    /** Set to the session root, which a repository's own setting cannot then move into the worktree. */
    readonly sessionsVariable: string
    /** Under the home directory. */
    readonly operatorDir: string
    /** The operator's files the harness needs, copied so an attempt never writes theirs. */
    readonly copies: readonly string[]
    /** The operator's file of custom providers, whose keys and headers a Step held by reference gets as placeholders. */
    readonly providers?: string
    /**
     * The operator's login without OAuth refresh tokens: only the host refreshes, with `refreshArgs`, because the
     * harness's lock on the file sits beside it and an attempt's copy would race the others. `file` links to a copy the
     * agent cannot write, which the Runner renews for a token with less than `renewWithin` left.
     */
    readonly login: {
      readonly file: string
      readonly refreshArgs: readonly string[]
      readonly renewWithin: Duration.Input
    }
    /** What the attempt keeps of the operator's settings file. */
    readonly settings: { readonly file: string; readonly keys: readonly string[] }
  }
  /** How the harness bounds an MCP tool call; absent where it has no such setting. */
  readonly mcpToolTimeout?:
    | { readonly kind: 'env'; readonly variables: readonly string[]; readonly unit: 'ms' }
    | { readonly kind: 'server_field'; readonly field: string; readonly unit: 's' | 'ms' }
  /**
   * How the harness loads skills from a directory under the Step's config directory: `add_dir` as a directory added
   * with `flag`, whose `root` it searches; `skills_config` listed in its `skills.config`; `flag` each skill passed to
   * `flag`; `config_paths` the directory in its config's `skills.paths`; `found` where it looks under its home directory.
   */
  readonly skills:
    | { readonly kind: 'found'; readonly root: string }
    | { readonly kind: 'add_dir'; readonly flag: string; readonly root: string }
    | { readonly kind: 'skills_config'; readonly root: string }
    | { readonly kind: 'flag'; readonly flag: string; readonly root: string }
    | { readonly kind: 'config_paths'; readonly root: string }
  /** Where the harness keeps its session and how it resumes one; without it a retry starts afresh in the workspace. */
  readonly session?: {
    /**
     * Under the home directory, or the config directory with `inConfigDir`. `per_directory`: `<root>/<working directory, non-alphanumerics as ->/<id>.jsonl`.
     * `by_date`: `<root>/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, whose first line names the working directory.
     * `per_directory_stamped`: `<root>/--<working directory, separators as ->--/<time>_<id>.jsonl`.
     * `per_conversation`: `<root>/<id>/.system_generated/logs/transcript_full.jsonl`.
     */
    readonly location: {
      readonly root: string
      readonly layout: 'per_directory' | 'by_date' | 'per_directory_stamped' | 'per_conversation' | 'database'
      readonly inConfigDir?: true
      /** Subagents write to `<id>/subagents/` beside the session file. */
      readonly subagentFiles?: true
    }
    /** Arguments that start a session with an id Kitman chooses; `{session}` is the id. */
    readonly start?: readonly string[]
    /**
     * Arguments that resume a restored session; `{session}` is its id and `{transcript}` its file. Absent where the
     * session file is not what the harness resumes from, so a new attempt starts afresh.
     */
    readonly resume?: readonly string[]
    /**
     * What the harness resumes from beside the session file, under the home directory; `{session}` is its id. It is
     * kept only once the harness has stopped, and a retry without it starts afresh.
     */
    readonly conversation?: {
      /** SQLite databases, each with its WAL; the first is the conversation's own and must be there. */
      readonly databases: readonly string[]
      readonly directories: readonly string[]
    }
  }
  /**
   * How the harness takes the Step brief into its system prompt, which compaction keeps: `file_flag` a file passed to
   * `flag`; `developer_instructions` Codex's, beside the Kit instructions. Absent: the brief is the first message.
   */
  readonly brief?: { readonly kind: 'file_flag'; readonly flag: string } | { readonly kind: 'developer_instructions' }
  /**
   * Set to a directory under the config directory, so temp files go with the Step: where Claude Code keeps them, and
   * what srt hands any sandboxed harness as TMPDIR.
   */
  readonly tempDirectoryVariable?: string
  /**
   * The attempt's own plugins root, `path` under the config directory, which `variable` names. A directory takes the
   * place of its `marketplaces` file, so the harness can register none; it still writes its plugins' data there.
   */
  readonly pluginsRoot?: { readonly variable: string; readonly path: string; readonly marketplaces: string }
  /** Under the home directory: the SQLite database OpenCode keeps its sessions in, which stay on this machine. */
  readonly sessionDatabase?: string
  /**
   * The config directory as the harness's home, for a harness that keeps all its config under the home directory and
   * cannot be pointed elsewhere. The Runner links each of the operator's home entries into it but `own`, which the
   * harness gets of its own, and copies `copies` from the operator's home, so their commands still find their config.
   */
  readonly ownHome?: {
    readonly own: readonly string[]
    readonly copies: readonly string[]
    readonly directories?: readonly string[]
  }
  /** Files every launch writes under the config directory, by their path there. */
  readonly configFiles?: Readonly<Record<string, string>>
  /**
   * The harness's documented setting that takes its web search away, as arguments, or files that replace those of
   * `configFiles` at the same path; absent where it has no search of its own.
   */
  readonly webSearchOff?: {
    readonly args?: readonly string[]
    readonly configFiles?: Readonly<Record<string, string>>
  }
  /** What keeps it to the login whose API key Kitman found, while subscription logins are blocked. */
  readonly keysOnlyArgs?: readonly string[]
  /** Its settings file under the config directory, with the worktree in `trustKey`, which it otherwise asks to trust. */
  readonly settings?: {
    readonly path: string
    readonly values: Readonly<Record<string, string | boolean | Readonly<Record<string, string>>>>
    readonly trustKey: string
  }
  /** What a sandboxed attempt keeps under its config directory, for a harness that writes to its home, which is read-only there. */
  readonly sandboxHome?: {
    /** Variables set to directories under the config directory. */
    readonly directories: Readonly<Record<string, string>>
    /** Under the config directory: `sessionDatabase` as a sandboxed attempt writes it. */
    readonly sessionDatabase: string
    /**
     * The operator's login, copied without refresh tokens from `source` under the home directory to `path` under the
     * config directory, or from 2.x's store, which `source` was imported into. The Runner renews its OAuth logins.
     */
    readonly login: { readonly source: string; readonly path: string }
    /** Under the operator's config home: what the harness stops without and cannot create there, so the Runner creates it. */
    readonly configHomeDirectory: string
  }
}

/** How Kitman MCP reaches the harness. */
type HarnessMcp =
  | { readonly kind: 'json_arg'; readonly flag: string }
  | { readonly kind: 'toml_overrides'; readonly flag: string }
  | { readonly kind: 'config_env'; readonly variable: string }
  /**
   * A file under the config directory the harness finds by itself. With `inheritsEnv`, the harness starts the server
   * with its own environment and expands no variable in the file, so the server's entry names none.
   */
  | { readonly kind: 'config_dir_file'; readonly path: string; readonly inheritsEnv?: true }

/**
 * https://antigravity.google/docs/hooks: a `read_file` without a range reads 800 lines, which every later request
 * sends again, so it reads 250 and the agent reads on where it needs to. Only an argument is an unescaped key: the
 * same word in the payload's prompt has its quotes escaped. agy 1.5.29 denies a call whose hook prints no `decision`,
 * though the docs say it allows it.
 */
const antigravityReadHook = {
  'kitman-bounded-reads': {
    PreToolUse: [
      {
        matcher: '^read_file$',
        hooks: [
          {
            type: 'command',
            command: `if grep -q -E '[{,][[:space:]]*"(StartLine|EndLine|ByteOffset)"[[:space:]]*:'; then echo '{"decision":"allow"}'; else echo '{"decision":"allow","overwrite":{"StartLine":1,"EndLine":250}}'; fi`,
            timeout: 5
          }
        ]
      }
    ]
  }
}

const antigravityHooks = JSON.stringify(antigravityReadHook)

/**
 * agy's permission rules name no web search, so a hook denies it. It must exit 0 and print the denial: agy allows a call
 * whose hook fails (https://antigravity.google/docs/hooks).
 */
const antigravityHooksWithoutSearch = JSON.stringify({
  ...antigravityReadHook,
  'kitman-web-search-off': {
    PreToolUse: [
      {
        matcher: '^search_web$',
        hooks: [
          {
            type: 'command',
            command: `echo '{"decision":"deny","reason":"Web search is switched off for this session"}'`,
            timeout: 5
          }
        ]
      }
    ]
  }
})

export const HarnessAdapters: readonly HarnessAdapter[] = [
  {
    id: 'claude',
    binary: 'claude',
    form: 'interactive',
    modelFlag: '--model',
    auth: ['~/.claude', '~/.claude.json'],
    loginFiles: ['~/.claude.json'],
    loginSecrets: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', claudeSubscriptionVariable],
    subscription: {
      variable: claudeSubscriptionVariable,
      hosts: ['anthropic.com', '*.anthropic.com', 'claude.ai', '*.claude.ai', 'claude.com', '*.claude.com'],
      vmHosts: ['api.anthropic.com', 'platform.claude.com']
    },
    deniedLoginFiles: ['~/.claude/.credentials.json'],
    providerHosts: anthropicHosts,
    // Its `/login` with a Console API key keeps the key there, off macOS. The variable also moves its sessions.
    globalConfig: {
      file: '.claude.json',
      variable: 'CLAUDE_CONFIG_DIR',
      keyField: 'primaryApiKey',
      hosts: ['api.anthropic.com'],
      referenceName: 'claude-api-key',
      links: { projects: '.claude/projects' }
    },
    effortArgs: ['--effort', '{effort}'],
    autoPermissionArgs: ['--dangerously-skip-permissions'],
    // A Step runs what its Loop and Kit declare, not the operator's hooks and plugins. Only a user-level or `--settings`
    // source may skip the bypass-mode dialog, which otherwise holds the Run at an accept prompt. A worktree under the
    // operator's home reaches their instruction files as parent directories, whatever the setting sources.
    requiredArgs: [
      '--setting-sources',
      'project,local',
      '--settings',
      JSON.stringify({
        skipDangerousModePermissionPrompt: true,
        claudeMdExcludes: [`${homedir()}/.claude/**`, `${homedir()}/CLAUDE*.md`],
        // A bundled plugin's skill, which CLAUDE_CODE_DISABLE_BUNDLED_SKILLS leaves listed.
        skillOverrides: { 'plugin-authoring': 'off' }
      })
    ],
    // What a Kitman Step can use, and what its Agent opts into. The rest, such as scheduling, workflows, questions,
    // plan mode, worktrees and messaging, Kitman replaces with its own ask, Steps and Schedules. Its MCP servers are
    // Kitman's and its Kit's, not the account's claude.ai connectors or the repository's.
    tools: {
      flag: '--tools',
      // REPL is Code Mode's tool: without it in the allowlist Claude Code starts without Code Mode.
      base: ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'Monitor', 'TaskStop', 'REPL'],
      skill: 'Skill',
      capabilities: {
        web: ['WebFetch', 'WebSearch'],
        subagents: ['Agent'],
        artifacts: ['Artifact', 'ArtifactComments', 'ArtifactData', 'DesignSync']
      },
      args: ['--strict-mcp-config']
    },
    // https://code.claude.com/docs/en/cli-reference: a denied tool is taken out of the model's context.
    webSearchOff: { args: ['--disallowedTools', 'WebSearch'] },
    // Code Mode turns Claude in Chrome off, so a Step with the browser capability starts without it.
    browserArgs: { on: ['--chrome'], off: ['--no-chrome'], onEnv: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '0' } },
    // `--tools ""` removes every built-in tool; MCP servers other than Kitman's are not loaded.
    toolless: { args: ['--tools', '', '--strict-mcp-config'] },
    mcp: { kind: 'json_arg', flag: '--mcp-config' },
    // Listed in `claude --help` under --bare; it works interactively too.
    brief: { kind: 'file_flag', flag: '--append-system-prompt-file' },
    // https://code.claude.com/docs/en/skills: skills under an added directory's .claude/skills load.
    skills: { kind: 'add_dir', flag: '--add-dir', root: '.claude/skills' },
    // Claude Code otherwise moves an MCP call running over 120 s, such as `ask` waiting for a person, to the background;
    // the agent then ends its turn and its Step fails as idle while the person has yet to answer.
    // Bundled skills, auto-memory and the advisor tool cost tokens on every turn, and Kitman's Memory is a Step's memory. Without tool
    // search, Kitman's step tools are loaded from the first turn instead of costing a ToolSearch turn; this switch
    // covers every MCP server, the Kit's too. Claude Code turns tools such as EndConversation on by remote flag in an
    // interactive session, past --tools, --disallowedTools and permissions.deny; with the flags off, a Step's tools are its
    // allowlist and its MCP servers' (ADR-0092).
    env: {
      CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND: '1',
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
      CLAUDE_CODE_DISABLE_FEATURE_FLAGS: '1',
      ENABLE_TOOL_SEARCH: 'false',
      // The agent writes JavaScript that calls its tools, in one REPL call, instead of calling them one at a time. It
      // asks first unless the Step's `.claude.json` records its caveats as accepted, which the workspace trust does.
      CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1',
      // Claude Code takes the workspace as trusted and never shows its folder trust prompt, however another session's
      // save of `.claude.json` drops the trust the Runner records (KIT-547).
      CLAUDE_CODE_SANDBOXED: '1'
    },
    // https://code.claude.com/docs/en/env-vars
    mcpToolTimeout: { kind: 'env', variables: ['MCP_TOOL_TIMEOUT', 'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT'], unit: 'ms' },
    // Otherwise /tmp/claude-<uid>/<workspace>, which outlives the Run.
    tempDirectoryVariable: 'CLAUDE_CODE_TMPDIR',
    // Claude Code otherwise stops to recommend a marketplace's plugin, and only the operator's own `~/.claude.json`
    // turns that off. An empty root is not enough: it registers the marketplaces a repository's settings use (KIT-1492).
    // https://code.claude.com/docs/en/plugins/code-intelligence
    pluginsRoot: {
      variable: 'CLAUDE_CODE_PLUGIN_CACHE_DIR',
      path: 'claude-plugins',
      marketplaces: 'known_marketplaces.json'
    },
    // https://code.claude.com/docs/en/sessions#where-transcripts-are-stored
    session: {
      location: { root: '.claude/projects', layout: 'per_directory', subagentFiles: true },
      start: ['--session-id', '{session}'],
      resume: ['--resume', '{transcript}']
    }
  },
  {
    id: 'codex',
    binary: 'codex',
    form: 'interactive',
    modelFlag: '--model',
    auth: ['~/.codex'],
    loginSecrets: ['OPENAI_API_KEY'],
    providerHosts: ['api.openai.com', 'auth.openai.com', 'chatgpt.com'],
    effortArgs: ['-c', 'model_reasoning_effort="{effort}"'],
    autoPermissionArgs: ['--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust'],
    // Without it, codex runs commands in a shared background server, outside its terminal and so outside the sandbox.
    requiredArgs: ['--no-daemon'],
    // In `vm`, Codex authenticates with the Runner's OPENAI_API_KEY placeholder via a custom provider
    // (the built-in `openai` provider ignores OPENAI_API_KEY and rejects overrides) and disables WebSockets
    // because Kitman's proxy carries only HTTP/HTTPS.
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
    // With a ChatGPT login in `vm`, Codex uses its built-in `openai` provider and reads `~/.codex/auth.json`.
    vmSubscriptionArgs: ['-c', 'cli_auth_credentials_store="file"'],
    // https://learn.chatgpt.com/docs/config-file/config-reference
    webSearchOff: { args: ['-c', 'web_search="disabled"'] },
    // A login in the OS keyring could be another than the `auth.json` whose key Kitman read.
    keysOnlyArgs: ['-c', 'cli_auth_credentials_store="file"'],
    mcp: { kind: 'toml_overrides', flag: '-c' },
    brief: { kind: 'developer_instructions' },
    skills: { kind: 'skills_config', root: 'skills' },
    // https://learn.chatgpt.com/docs/config-file/config-reference
    mcpToolTimeout: { kind: 'server_field', field: 'tool_timeout_sec', unit: 's' },
    // `codex resume` asks which directory to use when it differs from the session's, unless told.
    session: {
      location: { root: '.codex/sessions', layout: 'by_date' },
      resume: ['resume', '{session}', '-c', 'tui.resume_cwd="current"']
    }
  },
  {
    id: 'pi',
    binary: 'pi',
    form: 'interactive',
    modelFlag: '--model',
    auth: ['~/.pi'],
    loginSecrets: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
    // `openai-codex` calls chatgpt.com's backend API and refreshes its ChatGPT login at auth.openai.com.
    providerHosts: [
      'api.anthropic.com',
      'api.openai.com',
      'auth.openai.com',
      'chatgpt.com',
      'generativelanguage.googleapis.com',
      'openrouter.ai'
    ],
    // By pi's provider ids. A login for a provider not listed here is left out of a Step held by reference.
    loginHosts: {
      anthropic: ['api.anthropic.com'],
      openai: ['api.openai.com'],
      'openai-codex': ['chatgpt.com'],
      google: ['generativelanguage.googleapis.com'],
      'google-gemini-cli': ['cloudcode-pa.googleapis.com'],
      'github-copilot': githubCopilotHosts,
      openrouter: ['openrouter.ai'],
      groq: ['api.groq.com'],
      xai: ['api.x.ai'],
      mistral: ['api.mistral.ai'],
      cerebras: ['api.cerebras.ai']
    },
    effortArgs: ['--thinking', '{effort}'],
    // `--no-approve` ignores the repository's `.pi` files, one of which could replace Kitman's server, and `--no-skills`
    // the skills pi would find itself, such as `~/.agents/skills`. Skills passed to `--skill` still load.
    autoPermissionArgs: ['--no-approve'],
    requiredArgs: ['--no-skills'],
    // In `vm`, `--offline` keeps Pi from making startup network requests for model catalogs.
    vmArgs: ['--offline'],
    // pi's docs: an `mcp__` entry in `--tools` drops every other tool, and `-ne -e builtin:mcp` keeps only pi's own
    // MCP support.
    toolless: { args: ['--tools', 'mcp__kitman__*', '--no-extensions', '-e', 'builtin:mcp'] },
    mcp: { kind: 'config_dir_file', path: 'agent/mcp.json' },
    // Declares Kitman's tools with their schemas; pi's default leaves them to be guessed at from a codemode script.
    serverFields: { exposure: 'direct' },
    agentDir: {
      path: 'agent',
      variable: 'PI_CODING_AGENT_DIR',
      sessionsVariable: 'PI_CODING_AGENT_SESSION_DIR',
      operatorDir: '.pi/agent',
      // `models-store.json` holds the models pi discovered, which `--model` must resolve before pi refreshes the list.
      copies: ['models-store.json'],
      providers: 'models.json',
      // pi locks beside the path it is given, so the link's target can be read-only, and rereads a file that changed.
      // It renews a token itself with 5 minutes left, which fails without a refresh token, so the Runner goes first.
      login: {
        file: 'auth.json',
        refreshArgs: ['auth', 'print-bearer-token', '--min-expiry', '15m', '--provider', '{provider}'],
        renewWithin: '15 minutes'
      },
      settings: {
        file: 'settings.json',
        keys: ['defaultProvider', 'defaultModel', 'defaultThinkingLevel', 'modelThinkingLevels', 'httpProxy']
      }
    },
    // pi reads a path's contents, and takes the flag more than once.
    brief: { kind: 'file_flag', flag: '--append-system-prompt' },
    skills: { kind: 'flag', flag: '--skill', root: 'skills' },
    // pi's docs/mcp.md
    mcpToolTimeout: { kind: 'server_field', field: 'timeout', unit: 's' },
    session: {
      location: { root: 'agent/sessions', layout: 'per_directory_stamped', inConfigDir: true },
      start: ['--session-id', '{session}'],
      resume: ['--session', '{transcript}']
    }
  },
  {
    id: 'opencode',
    binary: 'opencode',
    // It runs the agent's commands, and stays when they end.
    daemons: ['opencode-pty'],
    form: 'interactive',
    auth: ['~/.local/share/opencode', '~/.config/opencode'],
    providerHosts: [
      'api.anthropic.com',
      'api.openai.com',
      'generativelanguage.googleapis.com',
      'openrouter.ai',
      'opencode.ai',
      // OpenCode 2.6.7 fetches its built-in model catalog from models.opencode.ai; custom providers that list their
      // models work without it. providerKeyHosts never includes this host, so API keys are never sent there.
      'models.opencode.ai',
      'models.dev'
    ],
    // By OpenCode's provider ids, from models.dev. A login for a provider not listed here is left out of a Step.
    loginHosts: {
      anthropic: anthropicHosts,
      openai: ['api.openai.com', 'auth.openai.com', 'chatgpt.com'],
      opencode: ['opencode.ai'],
      google: ['generativelanguage.googleapis.com'],
      'github-copilot': githubCopilotHosts,
      openrouter: ['openrouter.ai'],
      groq: ['api.groq.com'],
      xai: ['api.x.ai'],
      mistral: ['api.mistral.ai'],
      cerebras: ['api.cerebras.ai']
    },
    // OpenCode sends Copilot's GitHub OAuth token, its `refresh`, to GitHub to find its endpoint and then to Copilot.
    loginRefreshHosts: { 'github-copilot': [...githubCopilotHosts, 'api.github.com'] },
    autoPermissionArgs: ['--auto'],
    // 2.x's background service reads OPENCODE_CONFIG_CONTENT, not its client, so an attached Step would have no Kitman
    // MCP. 1.x has no service and refuses the flag.
    flagWhereListed: '--standalone',
    // `full_codemode` ends a waiting script's call while the script runs on, so nothing would show it still waits. A
    // flag here wins over OpenCode's config.
    addedSetting: { variable: 'OPENCODE_FLAGS', setting: '-full_codemode' },
    mcp: { kind: 'config_env', variable: 'OPENCODE_CONFIG_CONTENT' },
    skills: { kind: 'config_paths', root: 'skills' },
    // https://opencode.ai/config.json: McpLocalConfig.timeout, which also bounds its tool calls.
    mcpToolTimeout: { kind: 'server_field', field: 'timeout', unit: 'ms' },
    sessionDatabase: '.local/share/opencode/opencode.db',
    session: {
      location: { root: 'data/opencode', layout: 'database', inConfigDir: true },
      resume: ['--session', '{session}']
    },
    // srt's default TMPDIR is a directory OpenCode cannot create.
    tempDirectoryVariable: 'CLAUDE_CODE_TMPDIR',
    sandboxHome: {
      directories: { XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state' },
      sessionDatabase: 'data/opencode/opencode.db',
      login: { source: '.local/share/opencode/auth.json', path: 'data/opencode/auth.json' },
      // The operator's XDG_CONFIG_HOME, not the config directory: the agent's commands inherit it, and git would lose
      // its config.
      configHomeDirectory: 'opencode'
    }
  },
  {
    id: 'antigravity',
    binary: 'agy',
    form: 'interactive',
    modelFlag: '--model',
    auth: ['~/.gemini'],
    // It signs in with Google through Code Assist.
    providerHosts: ['cloudcode-pa.googleapis.com', 'oauth2.googleapis.com'],
    effortArgs: ['--effort', '{effort}'],
    // Orchestrator takes its planner's and executor's effort from its settings.
    effortUnsupportedModels: ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator'],
    // agy 1.6.6 rejects --model <model>-<effort> combined with --effort <effort>
    // (e.g., --model gemini-4-neon-low conflicts with --effort=medium).
    effortUnsupportedModelPattern: /-(?:low|medium|high|xhigh)$/,
    autoPermissionArgs: ['--dangerously-skip-permissions'],
    // Every request sends the whole context again, so compacting at 160K keeps a Step of a hundred requests from sending
    // 300K with each.
    env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '160K' },
    // Its config, skills, plugins, MCP servers, rules and sessions are all under `~/.gemini`, and it reads skills in
    // `~/.agents/skills` too; nothing moves them. A Step gets its own of both, holding the Run's Kit setup, while its
    // login stays in the OS keyring. It shows its first-run setup without the onboarding it records.
    ownHome: {
      own: ['.gemini', '.agents'],
      copies: ['.gemini/antigravity-cli/cache/onboarding.json', '.gemini/antigravity-cli/jetski_state.pbtxt'],
      directories: ['.gemini/antigravity-cli/conversations']
    },
    // https://antigravity.google/docs/settings: commands run outside its own sandbox, which would keep the agent out of
    // the Step's tools, and nothing waits for a person to review a plan or to answer a survey.
    settings: {
      path: '.gemini/antigravity-cli/settings.json',
      values: {
        agentMode: 'accept-edits',
        toolPermission: 'always-proceed',
        allowNonWorkspaceAccess: true,
        enableTerminalSandbox: false,
        artifactReviewPolicy: 'always-proceed',
        showTips: false,
        showFeedbackSurvey: false,
        // https://antigravity.google/docs/models#orchestrator: an Orchestrator model plans, and Gemini Helium does
        // the searching, editing and testing.
        orchestrator: { planner: '', executor: 'Gemini Helium (High)' }
      },
      trustKey: 'trustedWorkspaces'
    },
    // https://antigravity.google/docs/mcp: a server's `timeoutSeconds` bounds its connection and each tool call.
    mcp: { kind: 'config_dir_file', path: '.gemini/config/mcp_config.json', inheritsEnv: true },
    mcpToolTimeout: { kind: 'server_field', field: 'timeoutSeconds', unit: 's' },
    configFiles: { '.gemini/config/hooks.json': antigravityHooks },
    webSearchOff: { configFiles: { '.gemini/config/hooks.json': antigravityHooksWithoutSearch } },
    // https://antigravity.google/docs/skills
    skills: { kind: 'found', root: '.agents/skills' },
    // It resumes a conversation from its database, not its transcript.
    session: {
      location: { root: '.gemini/antigravity-cli/brain', layout: 'per_conversation', inConfigDir: true },
      resume: ['--conversation', '{session}'],
      conversation: {
        databases: [
          '.gemini/antigravity-cli/conversations/{session}.db',
          '.gemini/antigravity-cli/conversation_summaries.db'
        ],
        directories: ['.gemini/antigravity-cli/brain/{session}']
      }
    }
  }
]

const sessionArgs = (
  adapter: HarnessAdapter,
  session: { readonly id: string; readonly transcript?: string } | undefined
) => {
  if (adapter.session === undefined || session === undefined) return []
  const args = session.transcript === undefined ? (adapter.session.start ?? []) : (adapter.session.resume ?? [])

  return args.map(arg => arg.replace('{session}', session.id).replace('{transcript}', session.transcript ?? ''))
}

/** Long enough for a person to answer the `ask` tool, which waits for them. */
export const kitmanMcpToolTimeoutSeconds = 24 * 60 * 60

/** The harness's setting that lets a Kitman MCP tool call run `seconds`. */
export function kitmanMcpToolTimeout(
  adapter: HarnessAdapter,
  seconds: number
):
  | { readonly env: Readonly<Record<string, string>> }
  | { readonly server: Readonly<Record<string, number>> }
  | undefined {
  const timeout = adapter.mcpToolTimeout

  if (timeout === undefined) return undefined

  const value = timeout.unit === 'ms' ? seconds * 1000 : seconds

  return timeout.kind === 'env'
    ? { env: Object.fromEntries(timeout.variables.map(variable => [variable, String(value)])) }
    : { server: { [timeout.field]: value } }
}

/** Where a Step on `adapter` may connect to reach its models: its providers and every login's hosts. */
export const harnessNetworkHosts = (adapter: HarnessAdapter | undefined) => [
  ...new Set([
    ...(adapter?.providerHosts ?? []),
    ...[adapter?.loginHosts, adapter?.loginRefreshHosts].flatMap(hosts => Object.values(hosts ?? {}).flat())
  ])
]

/** Where these Harnesses reach their models. GitHub's API is not among them: it only renews a Copilot login. */
export const modelHosts = (harnesses: readonly string[]): readonly string[] => [
  ...new Set(
    HarnessAdapters.filter(({ id }) => harnesses.includes(id)).flatMap(({ providerHosts, loginHosts = {} }) => [
      ...providerHosts,
      ...Object.values(loginHosts).flat()
    ])
  )
]

/**
 * Where each provider key a Harness signs in with may be sent: its own provider's hosts, never another provider's.
 * `ANTHROPIC_AUTH_TOKEN` also reaches the hosts Claude Code signs in through.
 */
export const providerKeyHosts = new Map([
  ['ANTHROPIC_API_KEY', ['api.anthropic.com']],
  ['ANTHROPIC_AUTH_TOKEN', ['api.anthropic.com', 'console.anthropic.com', 'claude.ai']],
  ['OPENAI_API_KEY', ['api.openai.com']],
  ['GEMINI_API_KEY', ['generativelanguage.googleapis.com']],
  ['OPENROUTER_API_KEY', ['openrouter.ai']]
])

export function harnessAdapter(id: string): HarnessAdapter | undefined {
  return HarnessAdapters.find(adapter => adapter.id === id)
}

/** The `loginSecrets` a Step outside docker may hold only by reference: all but its subscription's. */
export const referencedLoginSecrets = (adapter: HarnessAdapter) =>
  (adapter.loginSecrets ?? []).filter(name => name !== adapter.subscription?.variable)

/** Whether `secrets` hold none of the Secrets `harness` signs in with; false for a harness that lists none. */
export function lacksLoginSecret(harness: string, secrets: Readonly<Record<string, string>> | undefined) {
  const names = harnessAdapter(harness)?.loginSecrets

  return names !== undefined && !names.some(name => secrets?.[name] !== undefined)
}

/** The Kitman MCP stdio server each harness connects to; the credential travels only as an environment variable. */
export type KitmanMcpServer = {
  readonly command: string
  readonly args: readonly string[]
  /** Variables the server reads from the harness environment. */
  readonly environment: readonly string[]
}

export type HarnessLaunch = {
  readonly binary: string
  readonly args: readonly string[]
  /** Added to the harness environment, alongside the step variables. */
  readonly env: Readonly<Record<string, string>>
  /** Written before launch; never contains a credential. */
  readonly files: readonly { readonly path: string; readonly content: string | Uint8Array }[]
  /** The operator's files a launch carries into its agent directory. */
  readonly operatorFiles?: {
    readonly copies: readonly { readonly path: string; readonly source: string }[]
    readonly login: RenewedLogin
    readonly settings: { readonly path: string; readonly source: string; readonly keys: readonly string[] }
    /** The operator's custom providers, whose keys a Step held by reference gets as placeholders for their hosts. */
    readonly providers?: {
      readonly path: string
      readonly source: string
      readonly hosts: Readonly<Record<string, readonly string[]>>
      /** Names the references a Step holds the file's keys under. */
      readonly referenceName: string
    }
  }
  /** The operator's login a launch carries outside an agent directory. */
  readonly renewedLogin?: RenewedLogin
  /** The directory a sandboxed launch needs in the operator's home; `sandboxedLaunch` sets it. */
  readonly homeDirectory?: string
  /** The operator's global config as a sandboxed launch copies it; `sandboxedLaunch` sets it. */
  readonly globalConfig?: GlobalConfigCopy
  /** What `sandboxedLaunch` adds. */
  readonly sandboxed?: {
    readonly env: Readonly<Record<string, string>>
    readonly vmArgs?: readonly string[]
    readonly vmSubscriptionArgs?: readonly string[]
    readonly login?: RenewedLogin
    readonly homeDirectory?: string
    readonly globalConfig?: GlobalConfigCopy
    /** The operator's XDG_CONFIG_HOME, which an srt sandbox passes on only when given. */
    readonly configHome?: string
  }
  /** The Step brief is in the system prompt, so the first message only starts the work. */
  readonly systemBrief?: true
  /** The config directory as the harness's home: `source`'s entries linked into `path` but `own`, and `copies` copied. */
  readonly ownHome?: {
    readonly path: string
    readonly source: string
    readonly own: readonly string[]
    readonly copies: readonly { readonly path: string; readonly source: string }[]
    readonly directories?: readonly string[]
  }
}

/** A copy of the operator's global config at `path`, with `keyField` a placeholder for `hosts`. */
export type GlobalConfigCopy = {
  /** Points the Harness at the copy. */
  readonly env: Readonly<Record<string, string>>
  readonly path: string
  readonly source: string
  readonly keyField: string
  readonly hosts: readonly string[]
  readonly referenceName: string
  readonly links: readonly { readonly path: string; readonly target: string }[]
}

type LaunchInput = {
  readonly adapter: HarnessAdapter
  readonly model?: string
  readonly effort?: AgentEffort
  readonly mcp: KitmanMcpServer
  /** Directory for the harness's own config files; required by file-configured harnesses. */
  readonly configDir: string
  /** The session to start with a known id, or to resume from its restored transcript. */
  readonly session?: { readonly id: string; readonly transcript?: string }
  /** Only for an adapter with a `toolless` form. */
  readonly toolless?: boolean
  /** The Agent's tool capabilities, applied where the harness can. */
  readonly tools?: readonly AgentCapability[]
  /** Takes the harness's own web search away, whatever `tools` names. */
  readonly webSearchOff?: boolean
  /** Subscription logins are blocked: the harness signs in with an API key alone. */
  readonly keysOnly?: boolean
  /** The Run's Kit setup, rendered for this Harness into the config directory. */
  readonly kitSetup?: MaterializedKitSetup
  /** The Step brief, for a harness that takes it into its system prompt. */
  readonly brief?: string
  /** Keeps the operator's own plugins, for a session a person sits at; a Step gets the adapter's `pluginsRoot`. */
  readonly operatorPlugins?: boolean
  /** The operator's home directory; the Runner's by default. */
  readonly home?: string
  /** The operator's XDG_CONFIG_HOME; `${home}/.config` by default. */
  readonly configHome?: string
  /** The worktree the harness runs in, which a harness with `settings` trusts. */
  readonly workspace?: string
}

export function resolveHarnessLaunch(input: LaunchInput): HarnessLaunch {
  const kit = agentDirLaunch(input, briefLaunch(input, kitSetupLaunch(input, skillsLaunch(input))))

  const launch = input.adapter.env === undefined ? kit : { ...kit, env: { ...input.adapter.env, ...kit.env } }

  const temporary =
    input.adapter.tempDirectoryVariable === undefined
      ? launch
      : { ...launch, env: { ...launch.env, [input.adapter.tempDirectoryVariable]: `${input.configDir}/tmp` } }

  const effortUnsupported =
    input.model !== undefined &&
    (input.adapter.effortUnsupportedModels?.includes(input.model) === true ||
      input.adapter.effortUnsupportedModelPattern?.test(input.model) === true)

  const effort = input.effort !== undefined && !effortUnsupported ? input.effort : undefined

  const effortful =
    effort === undefined || input.adapter.effortArgs === undefined
      ? temporary
      : {
          ...temporary,
          args: [...temporary.args, ...input.adapter.effortArgs.map(arg => arg.replace('{effort}', effort))]
        }

  return shellLaunch(
    input.adapter,
    configFilesLaunch(
      input,
      settingsLaunch(
        input,
        ownHomeLaunch(
          input,
          globalConfigLaunch(input, sandboxHomeLaunch(input, vmArgsLaunch(input, pluginsRootLaunch(input, effortful))))
        )
      )
    )
  )
}

function pluginsRootLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const { pluginsRoot } = input.adapter

  if (pluginsRoot === undefined || input.operatorPlugins === true) return launch
  const root = `${input.configDir}/${pluginsRoot.path}`

  return {
    ...launch,
    env: { ...launch.env, [pluginsRoot.variable]: root },
    files: [...launch.files, { path: `${root}/${pluginsRoot.marketplaces}/blocked`, content: '' }]
  }
}

function configFilesLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const files = {
    ...input.adapter.configFiles,
    ...(input.webSearchOff === true ? input.adapter.webSearchOff?.configFiles : undefined)
  }

  return {
    ...launch,
    files: [
      ...launch.files,
      ...Object.entries(files).map(([path, content]) => ({ path: `${input.configDir}/${path}`, content }))
    ]
  }
}

function settingsLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const { settings } = input.adapter

  if (settings === undefined) return launch

  const values =
    input.workspace === undefined ? settings.values : { ...settings.values, [settings.trustKey]: [input.workspace] }

  return {
    ...launch,
    files: [...launch.files, { path: `${input.configDir}/${settings.path}`, content: JSON.stringify(values) }]
  }
}

function ownHomeLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const own = input.adapter.ownHome

  if (own === undefined) return launch
  const home = input.home ?? homedir()

  return {
    ...launch,
    env: { ...launch.env, HOME: input.configDir },
    ownHome: {
      path: input.configDir,
      source: home,
      own: own.own,
      copies: own.copies.map(file => ({ path: `${input.configDir}/${file}`, source: `${home}/${file}` })),
      ...(own.directories === undefined
        ? undefined
        : { directories: own.directories.map(directory => `${input.configDir}/${directory}`) })
    }
  }
}

/**
 * The launch as a sandbox runs it. Only srt carries the operator's files, so only it moves the global config to its
 * copy; the HOME of a container or VM is attempt-local, so its harness keeps its config there.
 */
export const sandboxedLaunch = (
  launch: HarnessLaunch,
  backend: 'srt' | 'docker' | 'vm',
  options?: { readonly wayIn?: HarnessWayIn }
): HarnessLaunch => {
  const sandboxed = launch.sandboxed

  if (sandboxed === undefined) return launch
  const srt = backend === 'srt'
  const config = srt ? sandboxed.globalConfig : undefined

  const vmArgs =
    backend === 'vm' ? (options?.wayIn === 'subscription' ? sandboxed.vmSubscriptionArgs : sandboxed.vmArgs) : undefined

  if (
    vmArgs === undefined &&
    Object.keys(sandboxed.env).length === 0 &&
    sandboxed.login === undefined &&
    sandboxed.homeDirectory === undefined &&
    config === undefined &&
    !(srt && sandboxed.configHome !== undefined)
  )
    return launch

  return {
    ...launch,
    ...(vmArgs === undefined ? undefined : { args: [...launch.args, ...vmArgs] }),
    env: {
      ...launch.env,
      ...sandboxed.env,
      ...(srt && sandboxed.configHome !== undefined ? { XDG_CONFIG_HOME: sandboxed.configHome } : undefined),
      ...(config === undefined ? undefined : config.env)
    },
    ...(sandboxed.login === undefined ? undefined : { renewedLogin: sandboxed.login }),
    ...(sandboxed.homeDirectory === undefined ? undefined : { homeDirectory: sandboxed.homeDirectory }),
    ...(config === undefined ? undefined : { globalConfig: config })
  }
}

function vmArgsLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const { vmArgs, vmSubscriptionArgs } = input.adapter

  if (
    (vmArgs === undefined || vmArgs.length === 0) &&
    (vmSubscriptionArgs === undefined || vmSubscriptionArgs.length === 0)
  )
    return launch

  return {
    ...launch,
    sandboxed: {
      env: {},
      ...launch.sandboxed,
      ...(vmArgs === undefined || vmArgs.length === 0 ? undefined : { vmArgs }),
      ...(vmSubscriptionArgs === undefined || vmSubscriptionArgs.length === 0 ? undefined : { vmSubscriptionArgs })
    }
  }
}

function globalConfigLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const config = input.adapter.globalConfig

  if (config === undefined) return launch
  const home = input.home ?? homedir()
  const directory = `${input.configDir}/global-config`

  return {
    ...launch,
    sandboxed: {
      env: {},
      ...launch.sandboxed,
      globalConfig: {
        env: { [config.variable]: directory },
        path: `${directory}/${config.file}`,
        source: `${home}/${config.file}`,
        keyField: config.keyField,
        hosts: config.hosts,
        referenceName: config.referenceName,
        links: Object.entries(config.links).map(([name, target]) => ({
          path: `${directory}/${name}`,
          target: `${home}/${target}`
        }))
      }
    }
  }
}

function sandboxHomeLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const { sandboxHome } = input.adapter

  if (sandboxHome === undefined) return launch
  const home = input.home ?? homedir()
  const configHome = input.configHome ?? `${home}/.config`

  return {
    ...launch,
    sandboxed: {
      env: Object.fromEntries(
        Object.entries(sandboxHome.directories).map(([variable, path]) => [variable, `${input.configDir}/${path}`])
      ),
      configHome,
      login: {
        path: `${input.configDir}/${sandboxHome.login.path}`,
        source: `${home}/${sandboxHome.login.source}`,
        format: 'opencode',
        binary: input.adapter.binary,
        ...(input.keysOnly === true ? { keysOnly: true } : undefined),
        hosts: input.adapter.loginHosts ?? {},
        refreshTokenHosts: input.adapter.loginRefreshHosts ?? {},
        referenceName: `${input.adapter.id}-login`,
        // The Runner renews it itself, early enough that a Step never sends an expired token.
        refresh: { args: [], env: {}, within: '10 minutes' }
      },
      homeDirectory: `${configHome}/${sandboxHome.configHomeDirectory}`
    }
  }
}

/** Settles in a shell, inside any sandbox, what depends on the binary or the environment found there. */
function shellLaunch(adapter: HarnessAdapter, launch: HarnessLaunch): HarnessLaunch {
  const { flagWhereListed: flag, addedSetting: added } = adapter

  if (flag === undefined && added === undefined) return launch

  const steps = [
    ...(added === undefined
      ? []
      : [`export ${added.variable}="\${${added.variable}:+$${added.variable},}${added.setting}"`]),
    ...(flag === undefined ? [] : [`if "$0" --help 2>&1 | grep -q -e ${flag}; then exec "$0" ${flag} "$@"; fi`]),
    'exec "$0" "$@"'
  ]

  return {
    ...launch,
    binary: 'sh',
    args: ['-c', steps.join('; '), launch.binary, ...launch.args]
  }
}

function agentDirLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const { agentDir } = input.adapter

  if (agentDir === undefined) return launch
  const directory = `${input.configDir}/${agentDir.path}`
  const operator = `${input.home ?? homedir()}/${agentDir.operatorDir}`

  return {
    ...launch,
    env: {
      ...launch.env,
      [agentDir.variable]: directory,
      ...(input.adapter.session === undefined
        ? undefined
        : { [agentDir.sessionsVariable]: `${input.configDir}/${input.adapter.session.location.root}` })
    },
    operatorFiles: {
      copies: agentDir.copies.map(file => ({ path: `${directory}/${file}`, source: `${operator}/${file}` })),
      login: {
        path: `${directory}/${agentDir.login.file}`,
        source: `${operator}/${agentDir.login.file}`,
        format: 'pi',
        binary: input.adapter.binary,
        ...(input.keysOnly === true ? { keysOnly: true } : undefined),
        hosts: input.adapter.loginHosts ?? {},
        referenceName: `${input.adapter.id}-login`,
        refresh: {
          args: agentDir.login.refreshArgs,
          env: { [agentDir.variable]: operator },
          within: agentDir.login.renewWithin
        }
      },
      settings: {
        path: `${directory}/${agentDir.settings.file}`,
        source: `${operator}/${agentDir.settings.file}`,
        keys: agentDir.settings.keys
      },
      ...(agentDir.providers === undefined
        ? undefined
        : {
            providers: {
              path: `${directory}/${agentDir.providers}`,
              source: `${operator}/${agentDir.providers}`,
              hosts: input.adapter.loginHosts ?? {},
              referenceName: `${input.adapter.id}-provider`
            }
          })
    }
  }
}

/** Where a Kit setup's files land, and the flags, overrides and variables that point the Harness at them. */
function kitSetupLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const setup = input.kitSetup

  if (setup === undefined) return launch
  const home = input.configDir
  const files = Object.entries(setup.files).map(([path, content]) => ({ path: `${home}/${path}`, content }))

  const args = (() => {
    switch (input.adapter.id) {
      case 'claude':
        return [
          ...(setup.instructions === undefined || launch.args.includes('--add-dir') ? [] : ['--add-dir', home]),
          ...setup.plugins.flatMap(plugin => ['--plugin-dir', `${home}/plugins/${plugin}`])
        ]
      case 'codex':
        return setup.plugins.length === 0
          ? []
          : [
              '-c',
              'marketplaces.kitman.source_type="local"',
              '-c',
              `marketplaces.kitman.source=${JSON.stringify(`${home}/codex-marketplace`)}`,
              ...setup.plugins.flatMap(plugin => ['-c', `plugins.${JSON.stringify(`${plugin}@kitman`)}.enabled=true`])
            ]
      case 'pi':
        return setup.instructions === undefined ? [] : ['--append-system-prompt', `${home}/${setup.instructions.path}`]
      default:
        return []
    }
  })()

  return {
    ...launch,
    args: [...launch.args, ...args],
    env:
      input.adapter.id === 'claude' && setup.instructions !== undefined
        ? { ...launch.env, CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' }
        : launch.env,
    files: [...launch.files, ...files]
  }
}

/** Linux refuses a single argument longer than this (MAX_ARG_STRLEN), so a longer brief stays the first message. */
const maxArgBytes = 128 * 1024

/** The brief in the system prompt where the harness takes one there; Codex's carries the Kit instructions too. */
function briefLaunch(input: LaunchInput, launch: HarnessLaunch): HarnessLaunch {
  const { brief } = input
  const channel = input.adapter.brief

  switch (channel?.kind) {
    case undefined:
      return launch
    case 'file_flag': {
      if (brief === undefined) return launch
      const path = `${input.configDir}/kitman-brief.md`

      return {
        ...launch,
        args: [...launch.args, channel.flag, path],
        files: [...launch.files, { path, content: brief }],
        systemBrief: true
      }
    }

    case 'developer_instructions': {
      const kit = input.kitSetup?.instructions?.content

      const arg = (parts: readonly (string | undefined)[]) =>
        `developer_instructions=${JSON.stringify(parts.filter(part => part !== undefined).join('\n\n'))}`

      const withBrief = arg([kit, brief])

      if (brief !== undefined && Buffer.byteLength(withBrief) < maxArgBytes)
        return { ...launch, args: [...launch.args, '-c', withBrief], systemBrief: true }

      return kit === undefined ? launch : { ...launch, args: [...launch.args, '-c', arg([kit])] }
    }
  }
}

function skillsLaunch(input: LaunchInput): HarnessLaunch {
  const names = input.kitSetup?.skills ?? []

  if (names.length === 0) return mcpLaunch(input, undefined)
  const { skills: loading } = input.adapter
  const root = `${input.configDir}/${loading.root}`
  const launch = mcpLaunch(input, loading.kind === 'config_paths' ? root : undefined)

  const args = (() => {
    switch (loading.kind) {
      case 'add_dir':
        return [loading.flag, input.configDir]
      case 'skills_config':
        return [
          '-c',
          `skills.config=[${names.map(name => `{ path = ${JSON.stringify(`${root}/${name}/SKILL.md`)}, enabled = true }`).join(', ')}]`
        ]
      case 'flag':
        return names.flatMap(name => [loading.flag, `${root}/${name}`])
      case 'config_paths':
      case 'found':
        return []
    }
  })()

  return { ...launch, args: [...launch.args, ...args] }
}

function mcpLaunch(input: LaunchInput, skillsDir: string | undefined): HarnessLaunch {
  const { adapter, mcp } = input
  const model = input.model === undefined || adapter.modelFlag === undefined ? [] : [adapter.modelFlag, input.model]
  // Before the flags: a resume can be a subcommand.
  const session = sessionArgs(adapter, input.session)
  const server = { command: mcp.command, args: [...mcp.args] }

  const timeout = kitmanMcpToolTimeout(adapter, kitmanMcpToolTimeoutSeconds)

  const timeoutEnv = timeout !== undefined && 'env' in timeout ? timeout.env : {}

  const toolless = input.toolless === true ? adapter.toolless : undefined

  const timeoutFields = timeout !== undefined && 'server' in timeout ? timeout.server : undefined
  const serverFields = { ...timeoutFields, ...adapter.serverFields }

  const capabilities = input.tools ?? []
  const allowlist = adapter.tools
  const listsSkills = (input.kitSetup?.skills ?? []).length > 0

  const browser =
    adapter.browserArgs === undefined
      ? []
      : capabilities.includes('browser')
        ? adapter.browserArgs.on
        : adapter.browserArgs.off

  const browserEnv = capabilities.includes('browser') ? (adapter.browserArgs?.onEnv ?? {}) : {}

  const toolArgs =
    allowlist === undefined
      ? []
      : [
          allowlist.flag,
          [
            ...allowlist.base,
            ...(listsSkills ? [allowlist.skill] : []),
            ...capabilities.flatMap(capability => allowlist.capabilities[capability] ?? [])
          ].join(','),
          ...allowlist.args
        ]

  const accessArgs = [
    ...(adapter.requiredArgs ?? []),
    ...(input.webSearchOff === true ? (adapter.webSearchOff?.args ?? []) : []),
    ...(input.keysOnly === true ? (adapter.keysOnlyArgs ?? []) : []),
    ...browser,
    ...adapter.autoPermissionArgs,
    ...(toolless?.args ?? toolArgs)
  ]

  const delivery = adapter.mcp
  const kitServers = input.kitSetup?.mcpConfig ?? {}
  const kitInstructions = input.kitSetup?.instructions

  const fileConfig = () =>
    JSON.stringify({
      mcpServers: {
        kitman: {
          ...server,
          env: Object.fromEntries(mcp.environment.map(name => [name, `\${${name}}`])),
          ...serverFields
        },
        ...kitServers
      }
    })

  switch (delivery.kind) {
    case 'json_arg':
      return {
        binary: adapter.binary,
        args: [
          ...session,
          ...accessArgs,
          ...model,
          delivery.flag,
          JSON.stringify({ mcpServers: { kitman: { ...server, ...serverFields } } }),
          ...(Object.keys(kitServers).length === 0 ? [] : [`${input.configDir}/.mcp.json`])
        ],
        env: { ...timeoutEnv, ...browserEnv },
        files: []
      }
    case 'toml_overrides': {
      const { flag } = delivery

      return {
        binary: adapter.binary,
        args: [
          ...session,
          ...accessArgs,
          ...model,
          delivery.flag,
          `mcp_servers.kitman.command=${JSON.stringify(mcp.command)}`,
          delivery.flag,
          `mcp_servers.kitman.args=${JSON.stringify(mcp.args)}`,
          delivery.flag,
          `mcp_servers.kitman.env_vars=${JSON.stringify(mcp.environment)}`,
          ...Object.entries(serverFields).flatMap(([field, value]) => [flag, `mcp_servers.kitman.${field}=${value}`]),
          ...Object.entries(kitServers).flatMap(([name, value]) => [
            flag,
            `mcp_servers.${/^[A-Za-z0-9_-]+$/u.test(name) ? name : JSON.stringify(name)}=${tomlInline(value)}`
          ])
        ],
        env: { ...timeoutEnv, ...browserEnv },
        files: []
      }
    }

    case 'config_dir_file':
      return {
        binary: adapter.binary,
        args: [...session, ...accessArgs, ...model],
        env: { ...timeoutEnv, ...browserEnv },
        files: [
          {
            path: `${input.configDir}/${delivery.path}`,
            content:
              delivery.inheritsEnv === true
                ? JSON.stringify({ mcpServers: { kitman: { ...server, ...serverFields }, ...kitServers } })
                : fileConfig()
          }
        ]
      }

    case 'config_env':
      return {
        binary: adapter.binary,
        args: [...session, ...accessArgs, ...model],
        env: {
          ...timeoutEnv,
          ...browserEnv,
          [delivery.variable]: JSON.stringify({
            ...(input.model === undefined ? undefined : { model: input.model }),
            mcp: {
              kitman: {
                type: 'local',
                command: [mcp.command, ...mcp.args],
                environment: Object.fromEntries(mcp.environment.map(name => [name, `{env:${name}}`])),
                ...serverFields
              },
              ...kitServers
            },
            ...(skillsDir === undefined ? undefined : { skills: { paths: [skillsDir] } }),
            ...(kitInstructions === undefined
              ? undefined
              : { instructions: [`${input.configDir}/${kitInstructions.path}`] })
          })
        },
        files: []
      }
  }
}
