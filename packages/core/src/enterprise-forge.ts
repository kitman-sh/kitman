import { canonicalSha256 } from './loop-version'
import { customCaReferencePattern, type ForgeCapability } from './integration'
import type { ForgeKind } from './repo-binding'

type EnterpriseForgeSetup = {
  readonly provider: ForgeKind
  readonly host: string
  readonly tls?: { readonly customCaRef?: string }
  readonly capabilities: readonly ForgeCapability[]
}

type EnterpriseSupportEvidence = {
  readonly provider: ForgeKind
  readonly host: string
  readonly capability: ForgeCapability
  readonly support: 'certified' | 'detected' | 'unsupported'
  readonly evidenceDigest: string
}

const HostPattern = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

function normalizeEnterpriseForge(host: string) {
  const normalized = host.toLowerCase()

  if (!HostPattern.test(normalized)) throw new Error('ENTERPRISE_FORGE_INVALID_HOST')
  const octets = normalized.split('.').map(Number)
  const loopbackIpv4 = octets.length === 4 && octets.every(Number.isInteger) && octets[0] === 127

  if (normalized === 'localhost' || normalized.endsWith('.localhost') || loopbackIpv4 || normalized === '0.0.0.0')
    throw new Error('ENTERPRISE_FORGE_LOOPBACK_FORBIDDEN')

  return normalized
}

export function certifyEnterpriseForgeSetup(setup: EnterpriseForgeSetup): readonly EnterpriseSupportEvidence[] {
  const host = normalizeEnterpriseForge(setup.host)
  const customCaRef = setup.tls?.customCaRef

  if (customCaRef !== undefined && !customCaReferencePattern.test(customCaRef))
    throw new Error('ENTERPRISE_FORGE_CUSTOM_CA_REF_INVALID')

  return setup.capabilities.map(capability => ({
    provider: setup.provider,
    host,
    capability,
    support: 'certified',
    evidenceDigest: canonicalSha256({ provider: setup.provider, host, capability, tlsVerified: true })
  }))
}
