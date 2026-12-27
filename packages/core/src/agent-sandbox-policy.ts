import * as Schema from 'effect/Schema'
import { NetworkHost, withoutBlockedHosts } from './network-host'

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

/** npm, PyPI, crates.io, the Go module proxy, RubyGems and Maven Central, for work outside an Environment. */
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

export type EnvironmentDefaultHost = {
  readonly host: string
  /** For a host anyone with an account can upload to: what cannot install without it. */
  readonly takesUploads?: string
  /** For a host no install from a lockfile asks: what needs it. */
  readonly neededTo?: string
}

/**
 * What every Environment may reach unless its Workspace or Team blocks it, by the groups of
 * docs/research/environments/project-types.md, which a test holds it to. A host for usage data is never here, nor one
 * that takes uploads and only builds an image.
 */
export const EnvironmentDefaultHosts: readonly {
  readonly group: string
  readonly hosts: readonly EnvironmentDefaultHost[]
}[] = [
  {
    group: 'registries and their file hosts',
    hosts: [
      { host: 'registry.npmjs.org', takesUploads: 'npm, pnpm and Bun install packages from it' },
      { host: 'pypi.org' },
      { host: 'files.pythonhosted.org' },
      { host: 'index.crates.io' },
      { host: 'static.crates.io' },
      { host: 'proxy.golang.org' },
      { host: 'sum.golang.org', neededTo: 'add or update a Go module' },
      { host: 'rubygems.org', takesUploads: 'Bundler installs gems from it' },
      { host: 'index.rubygems.org' },
      { host: 'repo.maven.apache.org' },
      { host: 'plugins.gradle.org', takesUploads: 'Gradle installs build plugins from it' },
      { host: 'plugins-artifacts.gradle.org' },
      { host: 'api.nuget.org' },
      { host: 'repo.packagist.org', neededTo: 'add or update a Composer package' }
    ]
  },
  {
    group: 'toolchain downloads',
    hosts: [
      { host: 'mise-versions.jdx.dev' },
      { host: 'mise-java.jdx.dev' },
      { host: 'tuf-repo-cdn.sigstore.dev' },
      { host: 'conda.anaconda.org' },
      { host: 'nodejs.org' },
      { host: 'deb.nodesource.com' },
      { host: 'dl.google.com' },
      { host: 'sh.rustup.rs' },
      { host: 'static.rust-lang.org' },
      { host: 'services.gradle.org' },
      { host: 'dot.net' },
      { host: 'builds.dotnet.microsoft.com' },
      { host: 'getcomposer.org' }
    ]
  },
  {
    group: 'GitHub downloads',
    hosts: [
      { host: 'github.com', takesUploads: 'mise installs tools such as Bun, pnpm, Python, Ruby and Java from it' },
      { host: 'release-assets.githubusercontent.com' },
      { host: 'api.github.com', takesUploads: 'Composer installs packages through it' },
      { host: 'codeload.github.com' }
    ]
  },
  {
    group: 'Docker Hub and other public image registries',
    hosts: [
      { host: 'registry-1.docker.io', takesUploads: 'Docker Compose pulls images such as Postgres from it' },
      { host: 'auth.docker.io' },
      { host: 'production.cloudfront.docker.com' },
      { host: 'mcr.microsoft.com' },
      { host: '*.data.mcr.microsoft.com' },
      { host: 'pkg-containers.githubusercontent.com' }
    ]
  },
  {
    group: 'Debian and Ubuntu packages',
    hosts: [{ host: 'deb.debian.org' }]
  }
]

export const environmentDefaultHostNames = EnvironmentDefaultHosts.flatMap(({ hosts }) => hosts.map(({ host }) => host))

/** Why a default host is in the list, for one whose name does not say it. */
export const defaultHostReason = ({ takesUploads, neededTo }: EnvironmentDefaultHost) =>
  takesUploads !== undefined
    ? `takes uploads, but ${takesUploads}`
    : neededTo === undefined
      ? undefined
      : `needed to ${neededTo}`

/** What an Environment reaches beside the defaults, with nothing set. */
export const environmentOwnHosts =
  "Each Environment also reaches Kitman's API and storage, its repository's git host and, for an agent, its model's hosts."

/** Kitman's hosts: its API and, where Kitman gave one, the storage origin Run Files upload to. */
const kitmanHosts = (input: { readonly apiUrl: string; readonly storageOrigin?: string | undefined }) => [
  new URL(input.apiUrl).host,
  ...(input.storageOrigin === undefined ? [] : [new URL(input.storageOrigin).host])
]

/** What an open network still reaches where it runs on the Runner's own machine: Kitman and the Step's git host. */
export const openNetworkRunnerHosts = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly repoBindingHost?: string | undefined
}) =>
  [
    input.apiUrl,
    ...(input.storageOrigin === undefined ? [] : [input.storageOrigin]),
    ...(input.repoBindingHost === undefined ? [] : [`https://${input.repoBindingHost}`])
  ].map(origin => {
    const { hostname, port, protocol } = new URL(origin)

    return `${hostname}:${port === '' ? (protocol === 'http:' ? 80 : 443) : port}`
  })

type WorkNetwork = {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly providerHosts: readonly string[]
  readonly repoBindingHost?: string | undefined
  /** The hosts the Step's Workspace and Team block. */
  readonly blocked?: readonly string[]
}

/** Kitman, the model providers, `defaults`, the git host and `added`, each once, without any that is blocked whole. */
const reachableHosts = (input: WorkNetwork, defaults: readonly string[], added: readonly string[]) =>
  withoutBlockedHosts(
    [
      ...new Set([
        ...kitmanHosts(input),
        ...input.providerHosts,
        ...defaults,
        ...(input.repoBindingHost === undefined ? [] : [input.repoBindingHost]),
        ...added
      ])
    ],
    input.blocked ?? []
  )

/**
 * Where an agent Step may connect outside an Environment: Kitman, its Harness's model providers, package registries, its
 * git host, its Agent's own hosts and those its Workspace, Team and RepoBinding allow, without any its Workspace or Team
 * blocks. Only the Agent can open the network.
 */
export const agentNetworkAllowlist = (
  input: WorkNetwork & {
    readonly agent?: AgentSandboxNetwork
    /** The hosts the Step's Workspace, Team and RepoBinding allow. */
    readonly allowed?: readonly string[]
  }
): AgentSandboxNetwork =>
  input.agent === 'open'
    ? 'open'
    : { hosts: reachableHosts(input, PackageRegistryHosts, [...(input.agent?.hosts ?? []), ...(input.allowed ?? [])]) }

/**
 * Where a check may connect outside an Environment: Kitman, registries, its git host and the hosts its Runner, Workspace,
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

/**
 * The hosts work in an Environment may connect to: Kitman, `EnvironmentDefaultHosts`, its git host, for an agent its
 * model's `providerHosts`, and `hosts`. Without what is no network host, such as a name without a dot, which Egress takes
 * none of. Egress refuses the part of one that a block covers.
 */
export const environmentNetworkHosts = ({
  hosts = [],
  providerHosts = [],
  ...input
}: Parameters<typeof verificationNetworkAllowlist>[0] & {
  readonly providerHosts?: readonly string[]
}): readonly string[] =>
  reachableHosts({ ...input, providerHosts }, environmentDefaultHostNames, hosts).filter(isNetworkHost)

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
