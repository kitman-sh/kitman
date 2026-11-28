import { describe, expect, test } from 'vitest'
import {
  RunnerArchitecture,
  RunnerArtifactTrustError,
  createRunnerArtifactManifest,
  createRunnerOciIndex,
  verifyRunnerOciIndex,
  type RunnerArtifactManifest
} from './runner-trust'

const digest = (char: string) => char.repeat(64)

function artifact(overrides: Partial<RunnerArtifactManifest> = {}): RunnerArtifactManifest {
  return createRunnerArtifactManifest({
    artifactId: 'kitman-runner',
    version: '1.4.0',
    channel: 'stable',
    architecture: 'amd64',
    subjectDigest: digest('a'),
    subjectLength: 100,
    profileDigest: digest('b'),
    certificationDigest: digest('c'),
    sbomDigest: digest('d'),
    provenanceDigest: digest('e'),
    metadataVersion: 12,
    rollbackFloor: 10,
    signedAt: new Date('2026-07-11T11:00:00.000Z'),
    expiresAt: new Date('2026-07-12T12:00:00.000Z'),
    ...overrides
  })
}

describe('runner trust and startup admission', () => {
  test('creates deterministic architecture-specific subjects and an immutable OCI index', () => {
    const arm = artifact({ architecture: 'arm64', subjectDigest: digest('1') })
    const index = createRunnerOciIndex([artifact(), arm])
    expect(createRunnerOciIndex([artifact(), arm], { digest: index.indexDigest }).indexDigest).toBe(index.indexDigest)
    expect(verifyRunnerOciIndex(index).ok).toBe(true)
    expect(verifyRunnerOciIndex({ ...index, indexDigest: digest('2') }).reasons).toContain('artifact_index_invalid')
    expect(index.manifests.map(item => item.platform.architecture)).toEqual(['amd64', 'arm64'])
    expect(index.manifests[0]?.digest).toBe(digest('a'))
    expect(index.manifests[1]?.digest).toBe(digest('1'))
    expect(() => createRunnerOciIndex([artifact(), artifact()])).toThrow(RunnerArtifactTrustError)
    expect(RunnerArchitecture).toEqual(['amd64', 'arm64'])
  })
})
