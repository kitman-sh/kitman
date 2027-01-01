import * as Schema from 'effect/Schema'
import { NetworkHost, PrivateNetworkHost, withoutBlockedHosts } from './network-host'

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
  /** What an `open` network may reach on the Runner's own machine, as `host:port`; nothing else there. */
  runnerHosts: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  /** What an Environment may reach though its address is private; no other sandbox reaches these. */
  privateHosts: Schema.optionalKey(Schema.Array(PrivateNetworkHost)),
  /** Refused whatever `network` allows, `open` included; written as a network host. */
  blockedHosts: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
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
  blockedHosts: [],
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

export type EnvironmentDefaultHostGroup = {
  readonly group: string
  readonly hosts: readonly {
    readonly host: string
    /** Why it is here though anyone with an account can upload to it: what cannot install without it. */
    readonly takesUploads?: string
  }[]
}

/**
 * What every Environment may reach with nothing set: what `docs/research/environments/project-types.md` found common
 * projects to need, in its groups. A test holds the two together. No address for usage data belongs here, and one that
 * takes uploads only when a type of project cannot install without it.
 */
export const EnvironmentDefaultHosts: readonly EnvironmentDefaultHostGroup[] = [
  {
    group: 'registries and their file hosts',
    hosts: [
      { host: 'registry.npmjs.org', takesUploads: 'npm, pnpm and Bun install packages from it' },
      { host: 'pypi.org' },
      { host: 'files.pythonhosted.org' },
      { host: 'proxy.golang.org' },
      { host: 'sum.golang.org' },
      { host: 'index.crates.io' },
      { host: 'static.crates.io' },
      { host: 'repo.maven.apache.org' },
      { host: 'plugins.gradle.org', takesUploads: 'Gradle installs plugins from it' },
      { host: 'plugins-artifacts.gradle.org' },
      { host: 'api.nuget.org' },
      { host: 'repo.packagist.org' },
      { host: 'rubygems.org', takesUploads: 'Bundler installs gems from it' },
      { host: 'index.rubygems.org' }
    ]
  },
  {
    group: 'Docker Hub and other public image registries',
    hosts: [
      { host: 'registry-1.docker.io', takesUploads: 'Docker pulls the services of a Compose project from it' },
      { host: 'auth.docker.io' },
      { host: 'production.cloudfront.docker.com' },
      { host: 'docker-images-prod.s3.dualstack.us-east-1.amazonaws.com' },
      { host: 'mcr.microsoft.com' },
      { host: '*.data.mcr.microsoft.com' }
    ]
  },
  {
    group: 'Debian and Ubuntu packages',
    hosts: [{ host: 'deb.debian.org' }]
  },
  {
    group: 'GitHub downloads',
    hosts: [
      { host: 'github.com', takesUploads: 'mise installs tools from its releases' },
      { host: 'api.github.com', takesUploads: 'Composer installs packages from it' },
      { host: 'codeload.github.com' },
      { host: 'release-assets.githubusercontent.com' }
    ]
  },
  {
    group: 'toolchain downloads',
    hosts: [
      { host: 'mise-versions.jdx.dev' },
      { host: 'mise-java.jdx.dev' },
      { host: 'tuf-repo-cdn.sigstore.dev' },
      { host: 'nodejs.org' },
      { host: 'deb.nodesource.com' },
      { host: 'dl.google.com' },
      { host: 'sh.rustup.rs' },
      { host: 'static.rust-lang.org' },
      { host: 'services.gradle.org' },
      { host: 'dot.net' },
      { host: 'builds.dotnet.microsoft.com' },
      { host: 'getcomposer.org' },
      { host: 'conda.anaconda.org' }
    ]
  }
]

/** Kitman's hosts: its API and, where Kitman gave one, the storage origin Run Files upload to. */
export const kitmanHosts = (input: { readonly apiUrl: string; readonly storageOrigin?: string | undefined }) => [
  new URL(input.apiUrl).host,
  ...(input.storageOrigin === undefined ? [] : [new URL(input.storageOrigin).host])
]

/** `origin`'s host with its port, also the one its scheme implies. */
const hostAndPort = (origin: string) => {
  const { hostname, port, protocol } = new URL(origin)

  return `${hostname}:${port === '' ? (protocol === 'http:' ? 80 : 443) : port}`
}

/** `kitmanHosts`, each with its port, as an IP address has to be listed to be reached on a private network. */
export const kitmanHostsWithPorts = (input: { readonly apiUrl: string; readonly storageOrigin?: string | undefined }) =>
  [input.apiUrl, ...(input.storageOrigin === undefined ? [] : [input.storageOrigin])].map(hostAndPort)

/** What an open network still reaches where it runs on the Runner's own machine: Kitman and the Step's git host. */
export const openNetworkRunnerHosts = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly repoBindingHost?: string | undefined
}) => [
  ...kitmanHostsWithPorts(input),
  ...(input.repoBindingHost === undefined ? [] : [hostAndPort(`https://${input.repoBindingHost}`)])
]

type AllowlistInput = {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly providerHosts: readonly string[]
  readonly repoBindingHost?: string | undefined
  /** The hosts the Step's Workspace, Team and RepoBinding allow. */
  readonly allowed?: readonly string[]
  /** The hosts the Step's Workspace and Team block. */
  readonly blocked?: readonly string[]
}

const allowlist = (defaults: readonly string[], own: readonly string[], input: AllowlistInput) =>
  withoutBlockedHosts(
    [
      ...new Set([
        ...kitmanHosts(input),
        ...input.providerHosts,
        ...defaults,
        ...(input.repoBindingHost === undefined ? [] : [input.repoBindingHost]),
        ...own,
        ...(input.allowed ?? [])
      ])
    ],
    input.blocked ?? []
  )

/**
 * Where an agent Step in `srt` or `docker` may connect: Kitman, its Harness's model providers, package registries, its
 * git host, its Agent's own hosts and those its Workspace, Team and RepoBinding allow, without any its Workspace or Team
 * blocks. Only the Agent can open the network.
 */
export const agentNetworkAllowlist = (
  input: AllowlistInput & { readonly agent?: AgentSandboxNetwork }
): AgentSandboxNetwork =>
  input.agent === 'open' ? 'open' : { hosts: allowlist(PackageRegistryHosts, input.agent?.hosts ?? [], input) }

/**
 * Where a toolless Step may connect: only Kitman and its Harness's model providers, without any its Workspace or Team
 * blocks. Excludes package registries, Environment defaults, git hosts, and Workspace/Team/RepoBinding allowlists, and
 * never opens the network.
 */
export const toollessNetworkAllowlist = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly providerHosts: readonly string[]
  readonly blocked?: readonly string[]
}): AgentSandboxNetwork => ({
  hosts: withoutBlockedHosts([...new Set([...kitmanHosts(input), ...input.providerHosts])], input.blocked ?? [])
})

/**
 * Where a check in `srt` or `docker` may connect: Kitman, registries, its git host and the hosts its Runner, Workspace,
 * Team and RepoBinding add, without any its Workspace or Team blocks.
 */
export const verificationNetworkAllowlist = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly repoBindingHost: string | undefined
  readonly hosts?: readonly string[]
  readonly blocked?: readonly string[]
}) => agentNetworkAllowlist({ ...input, providerHosts: [], agent: { hosts: input.hosts ?? [] } })

const isNetworkHost = Schema.is(NetworkHost)

const environmentDefaultHosts = EnvironmentDefaultHosts.flatMap(({ hosts }) => hosts.map(({ host }) => host))

/**
 * The hosts an Environment may connect to: Kitman, `EnvironmentDefaultHosts`, its git host, its model's for an agent, and
 * those added for it, without any its Workspace or Team blocks. It leaves out what is no network host, such as a name
 * without a dot, which Egress takes none of. Egress refuses the part of one that a block covers.
 */
export const environmentNetworkHosts = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly repoBindingHost: string | undefined
  /** `harnessNetworkHosts` for an agent, and none for a check. */
  readonly providerHosts: readonly string[]
  readonly hosts?: readonly string[]
  readonly blocked?: readonly string[]
}): readonly string[] => allowlist(environmentDefaultHosts, input.hosts ?? [], input).filter(isNetworkHost)

/** The hostnames a program may call, Kitman's and its Loop's not blocked; `undefined` for a Loop that opens the network. */
export const programNetworkHosts = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly network: AgentSandboxNetwork | undefined
  readonly blocked?: readonly string[]
}) =>
  input.network === 'open'
    ? undefined
    : withoutBlockedHosts(
        [
          ...new Set([
            ...kitmanHosts(input).map(host => new URL(`http://${host}`).hostname),
            ...(input.network?.hosts ?? [])
          ])
        ],
        input.blocked ?? []
      )
