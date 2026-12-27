import { describe, expect, it } from 'vitest'
import {
  agentNetworkAllowlist,
  environmentNetworkHosts,
  PackageRegistryHosts,
  programNetworkHosts,
  verificationNetworkAllowlist
} from './agent-sandbox-policy'

const hostsOf = (network: ReturnType<typeof agentNetworkAllowlist>) => (network === 'open' ? 'open' : network.hosts)

describe('agentNetworkAllowlist', () => {
  it.each([
    { harness: 'claude', providerHosts: ['api.anthropic.com'] },
    { harness: 'codex', providerHosts: ['api.openai.com', 'chatgpt.com'] }
  ])("allows Kitman, the $harness Harness's model providers and the package registries", ({ providerHosts }) => {
    expect(hostsOf(agentNetworkAllowlist({ apiUrl: 'https://api.kitman.dev', providerHosts }))).toEqual([
      'api.kitman.dev',
      ...providerHosts,
      ...PackageRegistryHosts
    ])
  })

  it("adds the RepoBinding's git host and the Agent's own hosts, once each", () => {
    const hosts = hostsOf(
      agentNetworkAllowlist({
        apiUrl: 'http://localhost:3000/v1',
        providerHosts: ['api.anthropic.com'],
        repoBindingHost: 'gitlab.com',
        agent: { hosts: ['docs.example.com', 'api.anthropic.com'] }
      })
    )

    expect(hosts).toEqual(
      expect.arrayContaining(['localhost:3000', 'api.anthropic.com', 'gitlab.com', 'docs.example.com'])
    )
    expect(hosts).toHaveLength(new Set(hosts).size)
  })

  it('covers every package registry the Steps install from', () => {
    expect(PackageRegistryHosts).toEqual(
      expect.arrayContaining([
        'registry.npmjs.org',
        'pypi.org',
        'files.pythonhosted.org',
        'crates.io',
        'static.crates.io',
        'index.crates.io',
        'proxy.golang.org',
        'sum.golang.org',
        'rubygems.org',
        'repo.maven.apache.org'
      ])
    )
  })

  it('adds the hosts the Team and RepoBinding allow, and never opens the network for them', () => {
    expect(
      hostsOf(agentNetworkAllowlist({ apiUrl: 'https://api.kitman.dev', providerHosts: [], allowed: ['github.com'] }))
    ).toEqual(expect.arrayContaining(['api.kitman.dev', 'github.com']))
  })

  it('leaves out a blocked host, whoever allows it', () => {
    const hosts = hostsOf(
      agentNetworkAllowlist({
        apiUrl: 'https://api.kitman.dev',
        providerHosts: ['api.anthropic.com'],
        repoBindingHost: 'gitlab.com',
        agent: { hosts: ['docs.example.com'] },
        allowed: ['github.com:443', 'example.org'],
        blocked: ['*.example.com', 'github.com', 'pypi.org']
      })
    )

    expect(hosts).toEqual(expect.arrayContaining(['api.kitman.dev', 'api.anthropic.com', 'gitlab.com', 'example.org']))

    for (const blocked of ['docs.example.com', 'github.com:443', 'pypi.org']) expect(hosts).not.toContain(blocked)
  })

  it('is unrestricted for an Agent that opens it', () => {
    expect(agentNetworkAllowlist({ apiUrl: 'https://api.kitman.dev', providerHosts: [], agent: 'open' })).toBe('open')
  })
})

describe('environmentNetworkHosts', () => {
  const check = { apiUrl: 'https://api.kitman.dev:8443', repoBindingHost: 'gitlab.com' }

  it("adds what a checkout's setup fetches its tools from to a check's hosts, each a name without a port", () => {
    expect(
      environmentNetworkHosts({ ...check, hosts: ['*.Example.com:443', 'example.com:80', 'example.com'] })
    ).toEqual(
      expect.arrayContaining([
        'api.kitman.dev',
        'gitlab.com',
        'registry.npmjs.org',
        '*.example.com',
        'example.com',
        'mise-versions.jdx.dev',
        'github.com',
        'release-assets.githubusercontent.com',
        'nodejs.org',
        'registry-1.docker.io',
        'auth.docker.io',
        'production.cloudfront.docker.com'
      ])
    )
  })

  it('names nothing twice, and nothing of the machine it runs on', () => {
    const hosts = environmentNetworkHosts({
      apiUrl: 'http://localhost:3000',
      repoBindingHost: 'github.com',
      hosts: ['127.0.0.1:5432', '10.0.0.5']
    })

    expect(hosts).toEqual([...new Set(hosts)])

    for (const address of ['localhost', '127.0.0.1', '10.0.0.5']) expect(hosts).not.toContain(address)
  })

  it('leaves out a host that is blocked even in part, as the Engine cannot refuse that part alone', () => {
    const hosts = environmentNetworkHosts({
      ...check,
      hosts: ['*.example.com', 'git.example.org'],
      blocked: ['private.example.com', 'git.example.org:22', 'nodejs.org', '*.githubusercontent.com']
    })

    expect(hosts).toEqual(expect.arrayContaining(['github.com', 'gitlab.com']))

    for (const blocked of ['*.example.com', 'git.example.org', 'nodejs.org', 'objects.githubusercontent.com'])
      expect(hosts).not.toContain(blocked)
  })
})

describe('the storage host', () => {
  const storageOrigin = 'https://s3.kitman.dev'

  it("is in an agent Step's allowlist when Kitman gives its storage origin", () => {
    expect(
      hostsOf(agentNetworkAllowlist({ apiUrl: 'https://api.kitman.dev', storageOrigin, providerHosts: [] }))
    ).toContain('s3.kitman.dev')
  })

  it("is in a check's allowlist when Kitman gives its storage origin", () => {
    expect(
      hostsOf(
        verificationNetworkAllowlist({ apiUrl: 'https://api.kitman.dev', storageOrigin, repoBindingHost: 'gitlab.com' })
      )
    ).toEqual(expect.arrayContaining(['api.kitman.dev', 's3.kitman.dev', 'gitlab.com']))
  })

  it("adds the hosts a Runner's owner lets checks reach", () => {
    expect(
      hostsOf(
        verificationNetworkAllowlist({
          apiUrl: 'https://api.kitman.dev',
          repoBindingHost: 'gitlab.com',
          hosts: ['github.com']
        })
      )
    ).toEqual(expect.arrayContaining(['api.kitman.dev', 'gitlab.com', 'github.com']))
  })

  it("is in a program's hosts when Kitman gives its storage origin", () => {
    expect(
      programNetworkHosts({ apiUrl: 'https://api.kitman.dev', storageOrigin, network: { hosts: ['docs.example.com'] } })
    ).toEqual(['api.kitman.dev', 's3.kitman.dev', 'docs.example.com'])
  })

  it('is left out without a storage origin', () => {
    expect(programNetworkHosts({ apiUrl: 'http://localhost:3000', network: undefined })).toEqual(['localhost'])
  })
})
