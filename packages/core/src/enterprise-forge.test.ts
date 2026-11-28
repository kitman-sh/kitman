import { describe, expect, test } from 'vitest'
import { certifyEnterpriseForgeSetup } from './enterprise-forge'

describe('enterprise forge contract', () => {
  test.each([
    ['github', 'github.enterprise.example'],
    ['gitlab', 'gitlab.enterprise.example']
  ] as const)('certifies %s support with no self-asserted ownership or TLS fields', (provider, host) => {
    expect(
      certifyEnterpriseForgeSetup({
        provider,
        host,
        tls: { customCaRef: 'KITMAN_FORGE_CA_ENTERPRISE' },
        capabilities: ['repository_read', 'change_request_read']
      })
    ).toEqual([
      expect.objectContaining({ provider, host, capability: 'repository_read', support: 'certified' }),
      expect.objectContaining({ provider, host, capability: 'change_request_read', support: 'certified' })
    ])
  })

  test('fails closed for a loopback host or a CA reference outside KITMAN_FORGE_CA_', () => {
    const base = {
      provider: 'github' as const,
      host: 'github.enterprise.example',
      capabilities: ['repository_read' as const]
    }

    for (const customCaRef of [
      'workspace-ca:enterprise',
      'KITMAN_SECRET_KEYRING',
      'KITMAN_FORGE_CA_',
      'KITMAN_FORGE_CA_lower'
    ])
      expect(() => certifyEnterpriseForgeSetup({ ...base, tls: { customCaRef } })).toThrow('CUSTOM_CA_REF_INVALID')

    expect(() => certifyEnterpriseForgeSetup({ ...base, host: '127.0.0.1' })).toThrow('LOOPBACK_FORBIDDEN')
  })
})
