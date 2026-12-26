import * as Schema from 'effect/Schema'
import { networkHostsOverlap, withoutBlockedHosts } from './network-host'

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

/**
 * What a checkout's setup in an Environment fetches its tools from: mise's versions, GitHub's releases and Node.js, with
 * the public signing roots mise checks a release's signature against, and Docker Hub for its images.
 */
export const EnvironmentSetupHosts = [
  'mise-versions.jdx.dev',
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'nodejs.org',
  'tuf-repo.github.com',
  'tuf-repo-cdn.sigstore.dev',
  'registry-1.docker.io',
  'auth.docker.io',
  'production.cloudfront.docker.com'
] as const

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

/**
 * Where an agent Step may connect: Kitman, its Harness's model providers, package registries, its git host, its Agent's
 * own hosts and those its Workspace, Team and RepoBinding allow, without any its Workspace or Team blocks. Only the
 * Agent can open the network.
 */
export const agentNetworkAllowlist = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly providerHosts: readonly string[]
  readonly repoBindingHost?: string | undefined
  readonly agent?: AgentSandboxNetwork
  /** The hosts the Step's Workspace, Team and RepoBinding allow. */
  readonly allowed?: readonly string[]
  /** The hosts the Step's Workspace and Team block. */
  readonly blocked?: readonly string[]
}): AgentSandboxNetwork =>
  input.agent === 'open'
    ? 'open'
    : {
        hosts: withoutBlockedHosts(
          [
            ...new Set([
              ...kitmanHosts(input),
              ...input.providerHosts,
              ...PackageRegistryHosts,
              ...(input.repoBindingHost === undefined ? [] : [input.repoBindingHost]),
              ...(input.agent?.hosts ?? []),
              ...(input.allowed ?? [])
            ])
          ],
          input.blocked ?? []
        )
      }

/**
 * Where a check may connect: Kitman, registries, its git host and the hosts its Runner, Workspace, Team and RepoBinding
 * add, without any its Workspace or Team blocks.
 */
export const verificationNetworkAllowlist = (input: {
  readonly apiUrl: string
  readonly storageOrigin?: string | undefined
  readonly repoBindingHost: string | undefined
  readonly hosts?: readonly string[]
  readonly blocked?: readonly string[]
}) => agentNetworkAllowlist({ ...input, providerHosts: [], agent: { hosts: input.hosts ?? [] } })

const isName = (host: string) => host !== 'localhost' && !/^[\d.]+$/u.test(host)

/**
 * The names a check in an Environment may connect to: those of `verificationNetworkAllowlist` and
 * `EnvironmentSetupHosts`. The Engine lists names without ports and blocks none, so a listed name opens all its ports,
 * and one that a block covers even in part is left out.
 */
export const environmentNetworkHosts = (
  input: Parameters<typeof verificationNetworkAllowlist>[0]
): readonly string[] => {
  const allowed = verificationNetworkAllowlist({ ...input, hosts: [...EnvironmentSetupHosts, ...(input.hosts ?? [])] })
  const names = (allowed === 'open' ? [] : allowed.hosts).map(host => host.toLowerCase().replace(/:\d+$/u, ''))

  return [...new Set(names)].filter(
    name => isName(name) && !(input.blocked ?? []).some(block => networkHostsOverlap(block, name))
  )
}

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
