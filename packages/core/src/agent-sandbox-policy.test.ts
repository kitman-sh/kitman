import { describe, expect, it } from 'vitest'
import {
  agentNetworkAllowlist,
  EnvironmentDefaultHosts,
  environmentNetworkHosts,
  PackageRegistryHosts,
  programNetworkHosts,
  toollessNetworkAllowlist,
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
  const check = { apiUrl: 'https://api.kitman.dev:8443', repoBindingHost: 'gitlab.com', providerHosts: [] }

  it('has what common projects need, Kitman and its storage, the git host and what is added, and no more', () => {
    const hosts = environmentNetworkHosts({
      ...check,
      storageOrigin: 'https://s3.kitman.dev',
      hosts: ['*.example.com:443', 'example.com']
    })

    const defaults = EnvironmentDefaultHosts.flatMap(group => group.hosts.map(({ host }) => host))

    expect(hosts.toSorted()).toEqual(
      ['api.kitman.dev:8443', 's3.kitman.dev', 'gitlab.com', '*.example.com:443', 'example.com', ...defaults].toSorted()
    )
    expect(defaults).toEqual(
      expect.arrayContaining(['registry.npmjs.org', 'mise-versions.jdx.dev', 'registry-1.docker.io', 'deb.debian.org'])
    )
  })

  it('leaves the lists of the other sandboxes as they were', () => {
    expect(hostsOf(verificationNetworkAllowlist(check))).toEqual([
      'api.kitman.dev:8443',
      ...PackageRegistryHosts,
      'gitlab.com'
    ])
  })

  it('names nothing twice, and nothing that is no network host', () => {
    const hosts = environmentNetworkHosts({
      apiUrl: 'http://kitman-api:3000',
      repoBindingHost: 'github.com',
      providerHosts: [],
      hosts: ['[::1]:5432', 'example.com']
    })

    expect(hosts).toEqual([...new Set(hosts)])
    expect(hosts).toContain('example.com')

    for (const other of ['kitman-api:3000', '[::1]:5432']) expect(hosts).not.toContain(other)
  })

  it('leaves out a host that is blocked whole, and keeps one blocked in part, for Egress to refuse that part', () => {
    const hosts = environmentNetworkHosts({
      ...check,
      hosts: ['*.example.com', 'git.example.org'],
      blocked: ['private.example.com', 'git.example.org:22', 'nodejs.org', '*.githubusercontent.com']
    })

    expect(hosts).toEqual(expect.arrayContaining(['github.com', 'gitlab.com', '*.example.com', 'git.example.org']))

    for (const blocked of ['nodejs.org', 'release-assets.githubusercontent.com']) expect(hosts).not.toContain(blocked)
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

describe('toollessNetworkAllowlist', () => {
  it('allows only Kitman and provider hosts, excludes registries/git/allowed hosts, and respects blocked hosts', () => {
    const hosts = hostsOf(
      toollessNetworkAllowlist({
        apiUrl: 'https://api.kitman.dev',
        storageOrigin: 'https://s3.kitman.dev',
        providerHosts: ['api.anthropic.com', 'api.openai.com'],
        blocked: ['api.openai.com']
      })
    )

    expect(hosts).toEqual(['api.kitman.dev', 's3.kitman.dev', 'api.anthropic.com'])

    for (const excluded of [...PackageRegistryHosts, 'github.com', 'api.openai.com']) {
      expect(hosts).not.toContain(excluded)
    }
  })

  it('never includes package registries or environment defaults', () => {
    const hosts = hostsOf(
      toollessNetworkAllowlist({
        apiUrl: 'https://api.kitman.dev',
        providerHosts: ['api.anthropic.com']
      })
    )

    expect(hosts).toEqual(['api.kitman.dev', 'api.anthropic.com'])
    expect(hosts).not.toBe('open')

    for (const registry of PackageRegistryHosts) expect(hosts).not.toContain(registry)
  })
})
