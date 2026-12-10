import * as Schema from 'effect/Schema'

const Path = Schema.String.check(Schema.isMinLength(1))

/** Allowlisted hosts, or `open` for an Agent that browses. */
export const AgentSandboxNetwork = Schema.Union([
  Schema.Struct({ hosts: Schema.Array(Schema.String.check(Schema.isMinLength(1))) }),
  Schema.Literal('open')
])

/** What a SandboxBackend enforces around one StepAttempt's Harness; `host` enforces none of it. */
export const AgentSandboxPolicy = Schema.Struct({
  writablePaths: Schema.Array(Path),
  /** `~` is the Runner user's home directory. */
  readDeniedPaths: Schema.Array(Path),
  /** Readable again inside `readDeniedPaths`; a denied path within one stays denied. */
  readAllowedPaths: Schema.Array(Path),
  network: AgentSandboxNetwork,
  environment: Schema.Record(Schema.String.check(Schema.isMinLength(1)), Schema.String),
  dockerImageDigest: Schema.optionalKey(Schema.String.check(Schema.isPattern(new RegExp('^sha256:[a-f0-9]{64}$', 'u'))))
})

export type AgentSandboxNetwork = (typeof AgentSandboxNetwork)['Type']

export type AgentSandboxPolicy = (typeof AgentSandboxPolicy)['Type']

/** SSH keys and cloud credentials no sandboxed agent may read. */
export const AgentSandboxCredentialPaths = [
  '~/.ssh',
  '~/.aws',
  '~/.azure',
  '~/.config/gcloud',
  '~/.kube',
  '~/.docker/config.json',
  '~/.netrc',
  '~/.git-credentials',
  '~/.config/gh',
  '~/.config/glab-cli',
  '~/.config/kitman/auth.json'
] as const

/**
 * Toolchain installs in the home directory a sandboxed agent or check may read, and mise's config, without which its
 * shims drop every tool from `PATH`.
 */
export const AgentSandboxToolchainPaths = [
  '~/.local/bin',
  '~/.local/share/mise',
  '~/.config/mise',
  '~/.bun',
  '~/.nvm',
  '~/.volta',
  '~/.rustup',
  '~/.cargo/bin',
  '~/.asdf/installs',
  '~/.asdf/shims',
  '~/.pyenv/versions',
  '~/.pyenv/shims',
  '~/.deno/bin',
  '~/go/bin'
] as const

/**
 * The Runner's part of a policy: the home directory is unreadable but for toolchains, and credentials stay denied within
 * anything allowed back. The Agent Backend adds the workspace, the Harness's config and login.
 */
export const runnerAgentSandboxPolicy = (): AgentSandboxPolicy => ({
  writablePaths: [],
  readDeniedPaths: ['~', ...AgentSandboxCredentialPaths],
  readAllowedPaths: [...AgentSandboxToolchainPaths],
  network: { hosts: [] },
  environment: {}
})

/** npm, PyPI, crates.io, the Go module proxy, RubyGems and Maven Central. */
export const PackageRegistryHosts = [
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  'rubygems.org',
  'index.rubygems.org',
  'repo.maven.apache.org',
  'repo1.maven.org'
] as const

/** Kitman's hosts: its API and, where Kitman gave one, the storage origin Run Files upload to. */
const kitmanHosts = (input: { readonly apiUrl: string; readonly storageOrigin?: string | undefined }) => [
  new URL(input.apiUrl).host,
  ...(input.storageOrigin === undefined ? [] : [new URL(input.storageOrigin).host])
]

/**
 * Where an agent Step may connect: Kitman, its Harness's model providers, package registries, its git host, its Agent's
 * own hosts and those its Team and RepoBinding allow. Only the Agent can open the network.
 */
export const agentNetworkAllowlist = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly providerHosts: readonly string[]
  readonly repoBindingHost?: string | undefined
  readonly agent?: AgentSandboxNetwork
  /** The hosts the Step's Team and RepoBinding allow. */
  readonly allowed?: readonly string[]
}): AgentSandboxNetwork =>
  input.agent === 'open'
    ? 'open'
    : {
        hosts: [
          ...new Set([
            ...kitmanHosts(input),
            ...input.providerHosts,
            ...PackageRegistryHosts,
            ...(input.repoBindingHost === undefined ? [] : [input.repoBindingHost]),
            ...(input.agent?.hosts ?? []),
            ...(input.allowed ?? [])
          ])
        ]
      }

/** Where a check may connect: Kitman, registries, its git host and the hosts its Runner, Team and RepoBinding add. */
export const verificationNetworkAllowlist = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly repoBindingHost: string | undefined
  readonly hosts?: readonly string[]
}) => agentNetworkAllowlist({ ...input, providerHosts: [], agent: { hosts: input.hosts ?? [] } })

/** The hostnames a program may call, Kitman's and its Loop's; `undefined` for a Loop that opens the network. */
export const programNetworkHosts = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly network: AgentSandboxNetwork | undefined
}) =>
  input.network === 'open'
    ? undefined
    : [
        ...new Set([
          ...kitmanHosts(input).map(host => new URL(`http://${host}`).hostname),
          ...(input.network?.hosts ?? [])
        ])
      ]
