import {
  createRunnerArtifactManifest,
  createRunnerOciIndex,
  runnerCanonicalJson,
  sha256,
  verifyRunnerOciIndex,
  type RunnerArtifactManifest,
  type RunnerArchitecture,
  type RunnerOciIndex
} from './runner-trust'

const PlatformComponents = ['api', 'web', 'site', 'worker', 'mcp', 'runner', 'environment'] as const

type PlatformComponent = (typeof PlatformComponents)[number]

export type PlatformReleaseArtifactInput = {
  readonly component: PlatformComponent
  readonly architecture: RunnerArchitecture
  readonly imageDigest: string
  readonly imageSize: number
  readonly sbomDigest: string
  readonly provenanceDigest: string
  readonly runnerPackageDigest?: string
  readonly runnerPackageSize?: number
}

type PlatformReleaseArtifact = PlatformReleaseArtifactInput & {
  readonly image: RunnerArtifactManifest
  readonly runnerPackage?: RunnerArtifactManifest
}

type PlatformNativeSmokeEvidence = {
  readonly architecture: RunnerArchitecture
  readonly status: 'verified' | 'not_run'
  readonly executionMode: 'native' | 'emulated' | 'not_run'
  readonly runnerId?: string
  readonly note: string
}

export type PlatformReleaseManifest = {
  readonly contractVersion: 'platform-release.v1'
  readonly version: string
  readonly sourceCommit: string
  readonly lockfileDigest: string
  readonly baseImage: string
  readonly profileDigest: string
  readonly certificationDigest: string
  readonly components: Readonly<Record<PlatformComponent, { readonly imageIndex: RunnerOciIndex }>>
  readonly artifacts: readonly PlatformReleaseArtifact[]
  readonly nativeSmoke: readonly PlatformNativeSmokeEvidence[]
  readonly signing: {
    readonly required: true
    readonly configured: boolean
    readonly note: string
  }
  readonly manifestDigest: string
}

type CreatePlatformReleaseManifestInput = {
  readonly version: string
  readonly sourceCommit: string
  readonly lockfileDigest: string
  readonly baseImage: string
  readonly profileDigest: string
  readonly certificationDigest: string
  readonly artifacts: readonly PlatformReleaseArtifactInput[]
  readonly nativeSmoke?: readonly PlatformNativeSmokeEvidence[]
  readonly signingConfigured?: boolean
  readonly signedAt?: Date | string
  readonly expiresAt?: Date | string
}

const digestPattern = /^[a-f0-9]{64}$/

const sourceCommitPattern = /^[a-f0-9]{40,64}$/

const expectedArchitectures: readonly RunnerArchitecture[] = ['amd64', 'arm64']

const defaultSignedAt = '1970-01-01T00:00:00.000Z'

const defaultExpiresAt = '9999-12-31T23:59:59.999Z'

export function createPlatformReleaseManifest(input: CreatePlatformReleaseManifestInput): PlatformReleaseManifest {
  assertNonEmpty(input.version, 'version')
  assertSourceCommit(input.sourceCommit)
  assertDigest(input.lockfileDigest, 'lockfileDigest')
  assertDigest(input.profileDigest, 'profileDigest')
  assertDigest(input.certificationDigest, 'certificationDigest')
  assertBaseImage(input.baseImage)

  const artifacts = input.artifacts.map(artifact => createPlatformArtifact(artifact, input))

  // SAFETY: the entries cover every PlatformComponent exactly once.
  const components = Object.fromEntries(
    PlatformComponents.map(component => {
      const componentArtifacts = artifacts.filter(artifact => artifact.component === component)
      assertArchitectureSet(componentArtifacts, `${component} image`)

      return [
        component,
        {
          imageIndex: createRunnerOciIndex(componentArtifacts.map(artifact => artifact.image))
        }
      ]
    })
  ) as Record<PlatformComponent, { readonly imageIndex: RunnerOciIndex }>

  const nativeSmoke =
    input.nativeSmoke ??
    expectedArchitectures.map(architecture => ({
      architecture,
      status: 'not_run' as const,
      executionMode: 'not_run' as const,
      note: 'No native runner evidence was supplied.'
    }))

  assertSmokeEvidence(nativeSmoke)

  const unsigned = {
    contractVersion: 'platform-release.v1' as const,
    version: input.version,
    sourceCommit: input.sourceCommit,
    lockfileDigest: input.lockfileDigest,
    baseImage: input.baseImage,
    profileDigest: input.profileDigest,
    certificationDigest: input.certificationDigest,
    components,
    artifacts,
    nativeSmoke,
    signing: {
      required: true as const,
      configured: input.signingConfigured ?? false,
      note: input.signingConfigured
        ? 'Signing was declared by the operator; verify the external signature admission record separately.'
        : 'No external signing infrastructure was contacted or claimed.'
    }
  }

  return { ...unsigned, manifestDigest: sha256(runnerCanonicalJson(unsigned)) }
}

export function verifyPlatformReleaseManifest(manifest: PlatformReleaseManifest): boolean {
  if (manifest.contractVersion !== 'platform-release.v1') return false

  if (!sourceCommitPattern.test(manifest.sourceCommit)) return false

  if (!digestPattern.test(manifest.lockfileDigest)) return false

  if (!digestPattern.test(manifest.profileDigest) || !digestPattern.test(manifest.certificationDigest)) return false

  if (!/@sha256:[a-f0-9]{64}$/.test(manifest.baseImage)) return false

  for (const component of PlatformComponents) {
    const entry = manifest.components[component]
    const componentArtifacts = manifest.artifacts.filter(artifact => artifact.component === component)

    if (entry === undefined || !verifyIndex(entry.imageIndex)) return false

    try {
      if (
        createRunnerOciIndex(componentArtifacts.map(artifact => artifact.image)).indexDigest !==
        entry.imageIndex.indexDigest
      )
        return false
    } catch {
      return false
    }
  }

  const { manifestDigest: _manifestDigest, ...unsigned } = manifest

  return sha256(runnerCanonicalJson(unsigned)) === manifest.manifestDigest
}

function createPlatformArtifact(
  input: PlatformReleaseArtifactInput,
  release: CreatePlatformReleaseManifestInput
): PlatformReleaseArtifact {
  if (!PlatformComponents.includes(input.component)) throw new Error(`unknown_component:${input.component}`)

  if (!expectedArchitectures.includes(input.architecture))
    throw new Error(`unsupported_architecture:${input.architecture}`)
  assertDigest(input.imageDigest, `${input.component}.${input.architecture}.imageDigest`)
  assertDigest(input.sbomDigest, `${input.component}.${input.architecture}.sbomDigest`)
  assertDigest(input.provenanceDigest, `${input.component}.${input.architecture}.provenanceDigest`)
  assertSize(input.imageSize, 'imageSize')

  if (input.runnerPackageDigest !== undefined) assertDigest(input.runnerPackageDigest, 'runnerPackageDigest')

  if (input.runnerPackageSize !== undefined) assertSize(input.runnerPackageSize, 'runnerPackageSize')

  if (
    input.component !== 'runner' &&
    (input.runnerPackageDigest !== undefined || input.runnerPackageSize !== undefined)
  ) {
    throw new Error('runner_package_only_supports_runner_component')
  }

  const common = {
    version: release.version,
    channel: 'stable',
    architecture: input.architecture,
    subjectLength: input.imageSize,
    profileDigest: release.profileDigest,
    certificationDigest: release.certificationDigest,
    sbomDigest: input.sbomDigest,
    provenanceDigest: input.provenanceDigest,
    metadataVersion: 1,
    rollbackFloor: 1,
    signedAt: release.signedAt ?? defaultSignedAt,
    expiresAt: release.expiresAt ?? defaultExpiresAt
  } as const

  const image = createRunnerArtifactManifest({
    ...common,
    artifactId: `kitman-${input.component}-image-${input.architecture}`,
    kind: 'oci_image',
    subjectDigest: input.imageDigest
  })

  const runnerPackage =
    input.runnerPackageDigest === undefined
      ? undefined
      : createRunnerArtifactManifest({
          ...common,
          artifactId: `kitman-runner-package-${input.architecture}`,
          kind: 'host_package',
          subjectDigest: input.runnerPackageDigest,
          subjectLength: input.runnerPackageSize ?? 0
        })

  return { ...input, image, ...(runnerPackage === undefined ? undefined : { runnerPackage }) }
}

function assertArchitectureSet(artifacts: readonly PlatformReleaseArtifact[], label: string): void {
  const architectures = new Set(artifacts.map(artifact => artifact.image.architecture))

  if (artifacts.length !== expectedArchitectures.length || architectures.size !== expectedArchitectures.length) {
    throw new Error(`missing_architecture:${label}`)
  }

  for (const architecture of expectedArchitectures) {
    if (!architectures.has(architecture)) throw new Error(`missing_architecture:${label}:${architecture}`)
  }
}

function assertSmokeEvidence(evidence: readonly PlatformNativeSmokeEvidence[]): void {
  const architectures = new Set(evidence.map(item => item.architecture))

  if (evidence.length !== expectedArchitectures.length || architectures.size !== expectedArchitectures.length) {
    throw new Error('native_smoke_evidence_must_cover_architectures')
  }

  for (const item of evidence) {
    if (item.status === 'verified' && item.executionMode !== 'native') {
      throw new Error('verified_native_smoke_requires_native_execution_mode')
    }

    if (item.status === 'not_run' && item.executionMode !== 'not_run') {
      throw new Error('not_run_smoke_requires_not_run_execution_mode')
    }
  }
}

function verifyIndex(index: RunnerOciIndex): boolean {
  return verifyRunnerOciIndex(index).ok
}

function assertDigest(value: string, name: string): void {
  if (!digestPattern.test(value)) throw new Error(`invalid_digest:${name}`)
}

function assertSourceCommit(value: string): void {
  if (!sourceCommitPattern.test(value)) throw new Error('invalid_source_commit')
}

function assertBaseImage(value: string): void {
  if (!/@sha256:[a-f0-9]{64}$/.test(value)) throw new Error('base_image_digest_required')
}

function assertNonEmpty(value: string, name: string): void {
  if (!value.trim()) throw new Error(`missing_${name}`)
}

function assertSize(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid_${name}`)
}
