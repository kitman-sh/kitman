import { describe, expect, test } from 'vitest'
import {
  createPlatformReleaseManifest,
  verifyPlatformReleaseManifest,
  type PlatformReleaseArtifactInput
} from './platform-release'

const digest = (char: string) => char.repeat(64)

const artifact = (
  component: PlatformReleaseArtifactInput['component'],
  architecture: 'amd64' | 'arm64',
  char: string
) => ({
  component,
  architecture,
  imageDigest: digest(char),
  imageSize: 100,
  sbomDigest: digest('b'),
  provenanceDigest: digest('c')
})

function releaseArtifacts(): PlatformReleaseArtifactInput[] {
  return [
    ...(['api', 'web', 'site', 'worker', 'mcp', 'environment'] as const).flatMap((component, index) => [
      artifact(component, 'amd64', String.fromCharCode(97 + index)),
      artifact(component, 'arm64', String.fromCharCode(65 + index).toLowerCase())
    ]),
    { ...artifact('runner', 'amd64', 'f'), runnerPackageDigest: digest('d'), runnerPackageSize: 50 },
    { ...artifact('runner', 'arm64', 'e'), runnerPackageDigest: digest('e'), runnerPackageSize: 51 }
  ]
}

describe('platform release manifest', () => {
  test('creates deterministic indexes for every component and runner packages', () => {
    const input = {
      version: '1.0.0',
      sourceCommit: 'a'.repeat(40),
      lockfileDigest: digest('1'),
      baseImage: 'oven/bun@sha256:' + digest('2'),
      profileDigest: digest('3'),
      certificationDigest: digest('4'),
      artifacts: releaseArtifacts()
    }

    const first = createPlatformReleaseManifest(input)
    const second = createPlatformReleaseManifest(input)

    expect(first.manifestDigest).toBe(second.manifestDigest)
    expect(Object.keys(first.components)).toEqual(['api', 'web', 'site', 'worker', 'mcp', 'runner', 'environment'])
    expect(first.components.api.imageIndex.manifests).toHaveLength(2)
    expect(first.artifacts.filter(artifact => artifact.runnerPackage !== undefined)).toHaveLength(2)
    expect(first.signing.configured).toBe(false)
    expect(verifyPlatformReleaseManifest(first)).toBe(true)
    expect(
      verifyPlatformReleaseManifest({
        ...first,
        components: {
          ...first.components,
          api: {
            imageIndex: { ...first.components.api.imageIndex, indexDigest: digest('f') }
          }
        }
      })
    ).toBe(false)
  })

  test('requires both architectures and never labels emulated smoke as native', () => {
    expect(() =>
      createPlatformReleaseManifest({
        version: '1.0.0',
        sourceCommit: 'a'.repeat(40),
        lockfileDigest: digest('1'),
        baseImage: 'oven/bun@sha256:' + digest('2'),
        profileDigest: digest('3'),
        certificationDigest: digest('4'),
        artifacts: releaseArtifacts().filter(item => !(item.component === 'mcp' && item.architecture === 'arm64'))
      })
    ).toThrow('missing_architecture:mcp image')

    expect(() =>
      createPlatformReleaseManifest({
        version: '1.0.0',
        sourceCommit: 'a'.repeat(40),
        lockfileDigest: digest('1'),
        baseImage: 'oven/bun@sha256:' + digest('2'),
        profileDigest: digest('3'),
        certificationDigest: digest('4'),
        artifacts: releaseArtifacts(),
        nativeSmoke: [
          { architecture: 'amd64', status: 'verified', executionMode: 'emulated', note: 'qemu' },
          { architecture: 'arm64', status: 'not_run', executionMode: 'not_run', note: 'not available' }
        ]
      })
    ).toThrow('verified_native_smoke_requires_native_execution_mode')
  })
})
