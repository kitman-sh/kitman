import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { runScript, ScriptError } from './script'

const Closures = Schema.Record(
  Schema.String,
  Schema.Struct({ apps: Schema.Array(Schema.String), packages: Schema.Array(Schema.String) })
)

const decodeClosures = Schema.decodeUnknownEffect(Schema.fromJsonString(Closures))

const Manifest = Schema.Struct({
  name: Schema.String,
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String))
})

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))

export const validateContainerClosures = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('..', import.meta.url))
  const closures = yield* decodeClosures(yield* fs.readFileString(path.join(root, 'docker/app-closures.json')))
  const errors: string[] = []
  const workspaceDirs = new Map<string, string>()
  const dependedOn = new Set<string>()

  for (const group of ['apps', 'packages']) {
    for (const entry of yield* fs.readDirectory(path.join(root, group))) {
      const file = path.join(root, group, entry, 'package.json')

      if (!(yield* fs.exists(file))) continue

      const manifest = yield* decodeManifest(yield* fs.readFileString(file))

      workspaceDirs.set(manifest.name, `${group}/${entry}`)

      for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
        if (version.startsWith('workspace:')) dependedOn.add(name)
      }
    }
  }

  // bun install --frozen-lockfile fails when a workspace another one depends on has no manifest on disk.
  const requiredManifests = [...dependedOn].flatMap(name => workspaceDirs.get(name) ?? []).toSorted()

  for (const [component, closure] of Object.entries(closures)) {
    for (const [kind, values] of Object.entries({ apps: closure.apps, packages: closure.packages })) {
      if (values.toSorted().join('\n') !== values.join('\n')) errors.push(`${component}:${kind}:not_sorted`)

      if (new Set(values).size !== values.length) errors.push(`${component}:${kind}:duplicates`)
    }

    const dockerfile = yield* fs.readFileString(path.join(root, `apps/${component}/Dockerfile`))

    if (!dockerfile.includes(`# container-closure: ${component}`)) errors.push(`${component}:missing_closure_marker`)

    for (const dir of requiredManifests) {
      if (!dockerfile.includes(`COPY ${dir}/package.json ${dir}/package.json`))
        errors.push(`${component}:missing_workspace_manifest:${dir}`)
    }

    const copiesAll = /^COPY .*\s\. \.$/m.test(dockerfile)
    const copiesSource = (dir: string) => copiesAll || dockerfile.includes(` ${dir} ${dir}\n`)

    for (const app of closure.apps) {
      if (!copiesSource(`apps/${app}`)) errors.push(`${component}:missing_app_source:${app}`)
    }

    for (const pkg of closure.packages) {
      if (!copiesSource(`packages/${pkg}`)) errors.push(`${component}:missing_package_source:${pkg}`)
    }
  }

  return errors
})

if (import.meta.main)
  runScript(
    Effect.gen(function* () {
      const errors = yield* validateContainerClosures

      if (errors.length > 0) return yield* new ScriptError({ message: `container_closure_invalid:${errors.join(',')}` })

      yield* Console.log('Container source closures are valid.')
    })
  )
