import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { encodePrettyJsonString } from '@kitman/core/json'
import { createPlatformReleaseManifest, runnerCanonicalJson, sha256 } from '@kitman/core'
import { runCommand, runScript, ScriptError } from './script'

const Architecture = Schema.Literals(['amd64', 'arm64'])

const BuildMetadata = Schema.Struct({
  version: Schema.optionalKey(Schema.String),
  sourceCommit: Schema.optionalKey(Schema.String),
  lockfileDigest: Schema.optionalKey(Schema.String),
  baseImage: Schema.optionalKey(Schema.String),
  profileDigest: Schema.optionalKey(Schema.String),
  certificationDigest: Schema.optionalKey(Schema.String),
  signingConfigured: Schema.optionalKey(Schema.Boolean),
  nativeSmoke: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        architecture: Architecture,
        status: Schema.Literals(['verified', 'not_run']),
        executionMode: Schema.Literals(['native', 'emulated', 'not_run']),
        runnerId: Schema.optionalKey(Schema.String),
        note: Schema.String
      })
    )
  ),
  artifacts: Schema.Array(
    Schema.Struct({
      component: Schema.Literals(['api', 'web', 'site', 'worker', 'mcp', 'runner', 'environment']),
      architecture: Architecture,
      imageDigest: Schema.String,
      imageSize: Schema.Finite,
      sbomDigest: Schema.String,
      provenanceDigest: Schema.String,
      runnerPackageDigest: Schema.optionalKey(Schema.String),
      runnerPackageSize: Schema.optionalKey(Schema.Finite)
    })
  )
})

const decodeBuildMetadata = Schema.decodeUnknownEffect(Schema.fromJsonString(BuildMetadata))

const usage = 'usage: bun scripts/platform-release.ts --manifest <build-metadata.json> [output.json]'

const program = Effect.gen(function* () {
  const [command, metadataPath, outputPath] = process.argv.slice(2)

  if (command !== '--manifest' || metadataPath === undefined) return yield* new ScriptError({ message: usage })

  const fs = yield* FileSystem.FileSystem
  const metadata = yield* decodeBuildMetadata(yield* fs.readFileString(metadataPath))

  const version = metadata.version ?? (yield* Config.String('RELEASE_VERSION'))

  const sourceCommit =
    metadata.sourceCommit ??
    Option.getOrUndefined(yield* Config.option(Config.String('SOURCE_COMMIT'))) ??
    (yield* runCommand('git', ['rev-parse', 'HEAD']))

  const lockfileDigest = metadata.lockfileDigest ?? sha256(yield* fs.readFileString('bun.lock'))

  const baseImage =
    metadata.baseImage ??
    (yield* Config.String('BUN_IMAGE').pipe(
      Config.withDefault('oven/bun@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d')
    ))

  if (!/@sha256:[a-f0-9]{64}$/u.test(baseImage))
    return yield* new ScriptError({ message: 'base_image_digest_required' })

  const profileDigest =
    metadata.profileDigest ??
    (yield* Config.String('RUNNER_PROFILE_DIGEST').pipe(Config.withDefault(sha256('runner-profile:herdr:v1'))))

  const certificationDigest =
    metadata.certificationDigest ??
    (yield* Config.String('RUNNER_CERTIFICATION_DIGEST').pipe(
      Config.withDefault(
        sha256(
          runnerCanonicalJson({ contract: 'runner-trust-distribution.v1', sourceCommit, lockfileDigest, profileDigest })
        )
      )
    ))

  const manifest = yield* Effect.try({
    try: () =>
      createPlatformReleaseManifest({
        version,
        sourceCommit,
        lockfileDigest,
        baseImage,
        profileDigest,
        certificationDigest,
        artifacts: metadata.artifacts,
        ...(metadata.nativeSmoke === undefined ? undefined : { nativeSmoke: metadata.nativeSmoke }),
        ...(metadata.signingConfigured === undefined ? undefined : { signingConfigured: metadata.signingConfigured })
      }),
    catch: cause => new ScriptError({ message: cause instanceof Error ? cause.message : 'release_manifest_invalid' })
  })

  const output = `${yield* encodePrettyJsonString(manifest)}\n`

  if (outputPath === undefined) yield* Console.log(output.trimEnd())
  else yield* fs.writeFileString(outputPath, output)
})

runScript(program)
