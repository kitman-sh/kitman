import * as Data from 'effect/Data'
import * as RuntimeType from './runtime-type'
import { createHash } from 'node:crypto'

export const RunnerArchitecture = ['amd64', 'arm64'] as const

export type RunnerArchitecture = (typeof RunnerArchitecture)[number]

const RunnerArtifactKinds = ['host_package', 'oci_image'] as const

type RunnerArtifactKind = (typeof RunnerArtifactKinds)[number]

const RunnerArtifactTrustErrorCodes = [
  'artifact_signature_invalid',
  'artifact_sbom_invalid',
  'artifact_provenance_invalid',
  'artifact_expired',
  'artifact_signed_in_future',
  'artifact_architecture_mismatch',
  'artifact_digest_not_allowed',
  'artifact_profile_mismatch',
  'artifact_sbom_mismatch',
  'artifact_provenance_mismatch',
  'artifact_metadata_rollback',
  'artifact_metadata_expired',
  'artifact_subject_mismatch',
  'artifact_index_invalid'
] as const

type RunnerArtifactTrustErrorCode = (typeof RunnerArtifactTrustErrorCodes)[number]

export class RunnerArtifactTrustError extends Data.TaggedError('RunnerArtifactTrustError')<{
  readonly code: RunnerArtifactTrustErrorCode
  readonly message: string
}> {
  constructor(code: RunnerArtifactTrustErrorCode) {
    super({ code, message: code })
  }
}

export type RunnerArtifactManifest = {
  readonly contractVersion: 'runner-trust-distribution.v1'
  readonly artifactId: string
  readonly kind: RunnerArtifactKind
  readonly version: string
  readonly channel: string
  readonly architecture: RunnerArchitecture
  readonly platform: 'linux'
  readonly subjectDigest: string
  readonly subjectLength: number
  readonly profileDigest: string
  readonly certificationDigest: string
  readonly sbomDigest: string
  readonly provenanceDigest: string
  readonly metadataVersion: number
  readonly rollbackFloor: number
  readonly signedAt: string
  readonly expiresAt: string
}

type RunnerArtifactManifestInput = Omit<
  RunnerArtifactManifest,
  'contractVersion' | 'kind' | 'platform' | 'signedAt' | 'expiresAt'
> & {
  readonly kind?: RunnerArtifactKind
  readonly platform?: 'linux'
  readonly signedAt: Date | string
  readonly expiresAt: Date | string
}

type RunnerArtifactVerificationResult = {
  readonly ok: boolean
  readonly reasons: readonly RunnerArtifactTrustErrorCode[]
}

type RunnerOciManifest = {
  readonly digest: string
  readonly size: number
  readonly platform: {
    readonly os: 'linux'
    readonly architecture: RunnerArchitecture
  }
  readonly artifactDigest: string
}

export type RunnerOciIndex = {
  readonly schemaVersion: 2
  readonly mediaType: 'application/vnd.oci.image.index.v1+json'
  readonly indexDigest: string
  readonly manifests: readonly RunnerOciManifest[]
}

export function createRunnerArtifactManifest(input: RunnerArtifactManifestInput): RunnerArtifactManifest {
  return {
    contractVersion: 'runner-trust-distribution.v1',
    artifactId: input.artifactId,
    kind: input.kind ?? 'host_package',
    version: input.version,
    channel: input.channel,
    architecture: input.architecture,
    platform: input.platform ?? 'linux',
    subjectDigest: input.subjectDigest,
    subjectLength: input.subjectLength,
    profileDigest: input.profileDigest,
    certificationDigest: input.certificationDigest,
    sbomDigest: input.sbomDigest,
    provenanceDigest: input.provenanceDigest,
    metadataVersion: input.metadataVersion,
    rollbackFloor: input.rollbackFloor,
    signedAt: toIso(input.signedAt),
    expiresAt: toIso(input.expiresAt)
  }
}

export function verifyRunnerOciIndex(index: RunnerOciIndex): RunnerArtifactVerificationResult {
  const reasons: RunnerArtifactTrustErrorCode[] = []
  const architectures = new Set<RunnerArchitecture>()

  for (const manifest of index.manifests) {
    if (architectures.has(manifest.platform.architecture)) reasons.push('artifact_index_invalid')
    architectures.add(manifest.platform.architecture)

    if (
      manifest.platform.os !== 'linux' ||
      !/^[a-f0-9]{64}$/i.test(manifest.digest) ||
      manifest.digest !== manifest.artifactDigest
    ) {
      reasons.push('artifact_index_invalid')
    }
  }

  if (
    architectures.size !== RunnerArchitecture.length ||
    index.schemaVersion !== 2 ||
    index.mediaType !== 'application/vnd.oci.image.index.v1+json'
  )
    reasons.push('artifact_index_invalid')

  const body = {
    schemaVersion: index.schemaVersion,
    mediaType: index.mediaType,
    manifests: index.manifests
  }

  if (sha256(runnerCanonicalJson(body)) !== index.indexDigest) reasons.push('artifact_index_invalid')

  return { ok: reasons.length === 0, reasons: unique(reasons) }
}

export function createRunnerOciIndex(
  artifacts: readonly RunnerArtifactManifest[],
  options: { readonly digest?: string } = {}
): RunnerOciIndex {
  const architectures = new Set<RunnerArchitecture>()

  const manifests = artifacts.map(artifact => {
    if (architectures.has(artifact.architecture)) throw new RunnerArtifactTrustError('artifact_index_invalid')
    architectures.add(artifact.architecture)

    return {
      digest: artifact.subjectDigest,
      size: artifact.subjectLength,
      platform: { os: artifact.platform, architecture: artifact.architecture },
      artifactDigest: artifact.subjectDigest
    }
  })

  if (manifests.length !== RunnerArchitecture.length) throw new RunnerArtifactTrustError('artifact_index_invalid')

  const body: Omit<RunnerOciIndex, 'indexDigest'> = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests
  }

  const indexDigest = sha256(runnerCanonicalJson(body))

  if (options.digest !== undefined && options.digest !== indexDigest)
    throw new RunnerArtifactTrustError('artifact_index_invalid')

  return { ...body, indexDigest }
}

export function runnerCanonicalJson<ValueType>(value: ValueType): string {
  return JSON.stringify(value, (_key, item) =>
    item !== null && RuntimeType.isObject(item) && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
      : item
  )
}

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function toIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value)

  if (!Number.isFinite(date.getTime())) throw new Error('invalid_timestamp')

  return date.toISOString()
}

function unique<T>(values: readonly T[]): readonly T[] {
  return [...new Set(values)]
}
