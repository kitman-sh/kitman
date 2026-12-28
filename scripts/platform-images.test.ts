import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const root = `${import.meta.dir}/..`

const decodeWorkflow = Schema.decodeUnknownEffect(
  Schema.Struct({
    jobs: Schema.Record(
      Schema.String,
      Schema.Struct({
        if: Schema.optional(Schema.String),
        needs: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)]))
      })
    )
  })
)

const repository = 'registry.test/environment'

const digestOf = (char: string) => char.repeat(64)

const amd64 = { image: digestOf('1'), attestation: digestOf('2'), sbom: digestOf('3'), provenance: digestOf('4') }

const arm64 = { image: digestOf('5'), attestation: digestOf('6'), sbom: digestOf('7'), provenance: digestOf('8') }

const index = digestOf('9')

type Built = typeof amd64

const indexEntries = (architecture: string, built: Built) => [
  { digest: `sha256:${built.image}`, size: 1000, platform: { os: 'linux', architecture } },
  {
    digest: `sha256:${built.attestation}`,
    size: 500,
    platform: { os: 'unknown', architecture: 'unknown' },
    annotations: {
      'vnd.docker.reference.type': 'attestation-manifest',
      'vnd.docker.reference.digest': `sha256:${built.image}`
    }
  }
]

const image = { config: { size: 7 }, layers: [{ size: 100 }, { size: 20 }] }

const attestation = (built: Built) => ({
  config: { size: 3 },
  layers: [
    {
      digest: `sha256:${built.sbom}`,
      size: 9,
      annotations: { 'in-toto.io/predicate-type': 'https://spdx.dev/Document' }
    },
    {
      digest: `sha256:${built.provenance}`,
      size: 9,
      annotations: { 'in-toto.io/predicate-type': 'https://slsa.dev/provenance/v1' }
    }
  ]
})

type Manifests = {
  readonly [digest: string]:
    | typeof image
    | ReturnType<typeof attestation>
    | { readonly manifests: ReturnType<typeof indexEntries> }
}

/** Stands in for docker with a registry that holds one built image: `$REGISTRY/<digest>` is each manifest it answers with. */
const fakeDocker = `#!/bin/sh
printf '%s\\n' "$*" >>"$REGISTRY/calls"
case "$1 $2 $3" in
  'buildx imagetools inspect') cat "$REGISTRY/\${5#*@sha256:}" ;;
  'buildx imagetools create')
    meta=""
    name=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --metadata-file) meta="$2"; shift 2 ;;
        --tag) [ -n "$name" ] || name="$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    [ -z "$meta" ] || printf '{"containerimage.descriptor":{"mediaType":"application/vnd.oci.image.index.v1+json","digest":"sha256:%s"},"image.name":"%s"}' "$INDEX" "$name" >"$meta" ;;
  'buildx build '*)
    while [ $# -gt 0 ]; do
      [ "$1" != --metadata-file ] || printf '{"containerimage.digest":"sha256:%s"}' "$INDEX" >"$2"
      shift
    done ;;
  'save '*) printf archive ;;
esac
`

let directory = ''

beforeAll(() => {
  directory = Bun.spawnSync(['mktemp', '-d']).stdout.toString().trim()
})

afterAll(() => {
  Bun.spawnSync(['rm', '-rf', directory])
})

const read = (path: string) => Bun.spawnSync(['cat', path]).stdout.toString()

const write = (path: string, text: string) =>
  Bun.spawnSync(['sh', '-c', 'mkdir -p "$(dirname "$0")" && cat >"$0" && chmod +x "$0"', path], {
    stdin: new TextEncoder().encode(text)
  })

/** Runs `scripts/platform-images.sh` against a registry that holds `manifests`. */
const platformImages = (name: string, manifests: Manifests, ...args: string[]) => {
  const registry = `${directory}/${name}`

  write(`${registry}/bin/docker`, fakeDocker)

  for (const [digest, manifest] of Object.entries(manifests)) write(`${registry}/${digest}`, JSON.stringify(manifest))

  const ran = Bun.spawnSync([`${root}/scripts/platform-images.sh`, ...args.map(arg => arg.replace('OUT', registry))], {
    env: { ...Bun.env, PATH: `${registry}/bin:${Bun.env.PATH}`, REGISTRY: registry, INDEX: index }
  })

  return { out: registry, exitCode: ran.exitCode, error: ran.stderr.toString(), calls: read(`${registry}/calls`) }
}

const published = {
  [index]: { manifests: [...indexEntries('amd64', amd64), ...indexEntries('arm64', arm64)] },
  [amd64.image]: image,
  [arm64.image]: image,
  [amd64.attestation]: attestation(amd64),
  [arm64.attestation]: attestation(arm64)
}

type Artifact = {
  readonly component: string
  readonly architecture: string
  readonly imageDigest: string
  readonly imageSize: number
  readonly sbomDigest: string
  readonly provenanceDigest: string
}

const otherArtifacts: readonly Artifact[] = ['api', 'web', 'site', 'worker', 'mcp', 'runner'].flatMap(component =>
  ['amd64', 'arm64'].map(architecture => ({
    component,
    architecture,
    imageDigest: digestOf('a'),
    imageSize: 1,
    sbomDigest: digestOf('b'),
    provenanceDigest: digestOf('c')
  }))
)

const manifestOf = (name: string, artifacts: readonly Artifact[]) => {
  const metadata = `${directory}/${name}-metadata.json`
  const manifest = `${directory}/${name}-manifest.json`

  write(metadata, JSON.stringify({ version: '1.2.3', sourceCommit: 'd'.repeat(40), artifacts }))

  const ran = Bun.spawnSync(['bun', 'scripts/platform-release.ts', '--manifest', metadata, manifest], { cwd: root })

  return {
    exitCode: ran.exitCode,
    output: `${ran.stdout.toString()}${ran.stderr.toString()}`,
    manifest: ran.exitCode === 0 ? JSON.parse(read(manifest)) : undefined
  }
}

describe('scripts/platform-images.sh publish', () => {
  test('gives the release manifest the digest of the Environment image for both architectures', () => {
    const { out, exitCode, error } = platformImages('published', published, 'publish', repository, 'OUT/release')

    expect(exitCode, error).toBe(0)

    const artifacts = JSON.parse(read(`${out}/release/environment-artifacts.json`))
    const { manifest, output } = manifestOf('whole', [...otherArtifacts, ...artifacts])

    expect(manifest?.components.environment.imageIndex.manifests, output).toMatchObject([
      { platform: { os: 'linux', architecture: 'amd64' }, digest: amd64.image },
      { platform: { os: 'linux', architecture: 'arm64' }, digest: arm64.image }
    ])
    expect(
      manifest.artifacts.filter(({ component }: { component: string }) => component === 'environment')
    ).toMatchObject([
      {
        architecture: 'amd64',
        imageDigest: amd64.image,
        imageSize: 127,
        sbomDigest: amd64.sbom,
        provenanceDigest: amd64.provenance
      },
      {
        architecture: 'arm64',
        imageDigest: arm64.image,
        imageSize: 127,
        sbomDigest: arm64.sbom,
        provenanceDigest: arm64.provenance
      }
    ])
  })

  test('names the image by its digest, for the Runners of the release, and gives it no tag', () => {
    const { out, calls } = platformImages('named', published, 'publish', repository, 'OUT/release', '--label', 'a=b')

    expect(read(`${out}/release/environment`)).toBe(`${repository}@sha256:${index}\n`)
    expect(calls).toContain('--platform linux/amd64,linux/arm64')
    expect(calls).toContain('push-by-digest=true')
    expect(calls).toContain('--label a=b')
    expect(calls).not.toMatch(/ (?:--tag|-t) /u)
  })

  test('fails when an architecture was not built', () => {
    const { out, exitCode } = platformImages(
      'partial',
      { ...published, [index]: { manifests: indexEntries('amd64', amd64) } },
      'publish',
      repository,
      'OUT/release'
    )

    expect(exitCode).not.toBe(0)
    expect(read(`${out}/release/environment`)).toBe('')
  })
})

describe('scripts/platform-images.sh merge', () => {
  test('reads the index digest from containerimage.descriptor.digest when imagetools omits containerimage.digest', () => {
    const { out, exitCode, error } = platformImages(
      'merged',
      published,
      'merge',
      repository,
      'OUT/release',
      `sha256:${amd64.image}`,
      `sha256:${arm64.image}`,
      'content-abc'
    )

    expect(exitCode, error).toBe(0)
    expect(read(`${out}/release/environment`)).toBe(`${repository}@sha256:${index}\n`)

    const artifacts = JSON.parse(read(`${out}/release/environment-artifacts.json`))
    const { manifest, output } = manifestOf('merged-whole', [...otherArtifacts, ...artifacts])

    expect(manifest?.components.environment.imageIndex.manifests, output).toMatchObject([
      { platform: { os: 'linux', architecture: 'amd64' }, digest: amd64.image },
      { platform: { os: 'linux', architecture: 'arm64' }, digest: arm64.image }
    ])
  })
})

test('a release without the Environment image has no manifest', () => {
  const { exitCode, output } = manifestOf('without', otherArtifacts)

  expect(exitCode).not.toBe(0)
  expect(output).toContain('missing_architecture:environment image')
})

test('scripts/platform-images.sh archive writes the archive an Engine boots, compressed, and leaves no image behind', () => {
  const { out, exitCode, calls, error } = platformImages('archived', {}, 'archive', 'OUT/images/environment.tar')

  expect(exitCode, error).toBe(0)
  expect(Bun.spawnSync(['gzip', '-dc', `${out}/images/environment.tar`]).stdout.toString()).toBe('archive')

  const [, built] = /--tag (\S+)/u.exec(calls) ?? []

  expect(built).toBeDefined()
  expect(calls).toContain(`image rm ${built}`)
})

describe('.github/workflows/images.yml', () => {
  test('goes on past the skipped environment-build when a release reuses the Environment image', () => {
    const read = Bun.spawnSync(['cat', `${root}/.github/workflows/images.yml`])
    const { jobs } = Effect.runSync(decodeWorkflow(Bun.YAML.parse(read.stdout.toString())))

    // GitHub skips every job after a skipped one, however far, unless its own condition calls a status function.
    for (const name of ['runner-binaries', 'image-api', 'image-manifest', 'smoke', 'publish']) {
      const job = jobs[name]

      expect(job?.if, name).toContain('!cancelled()')

      for (const need of [job?.needs ?? []].flat()) expect(job?.if, name).toContain(`needs.${need}.result == 'success'`)
    }
  })
})
