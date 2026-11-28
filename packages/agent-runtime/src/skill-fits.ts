// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Path has no glob matching
import { matchesGlob } from 'node:path'
import type { AgentSkillRequirement } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'

type Skill = Pick<AgentSkillRequirement, 'name' | 'appliesTo'>

const skipped = new Set(['.git', 'node_modules'])

const dependencyFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

/** Every file under the checkout, relative to it, leaving out `.git` and `node_modules`. */
const filesUnder = (root: string): Effect.Effect<readonly string[], never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files: string[] = []

    // ponytail: walks the whole checkout once per StepAttempt; cap or index it if a checkout makes launches slow.
    const walk = (relative: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entries = yield* fs
          .readDirectory(relative === '' ? root : `${root}/${relative}`)
          .pipe(Effect.orElseSucceed(() => []))

        for (const entry of entries.toSorted((a, b) => a.localeCompare(b))) {
          if (skipped.has(entry)) continue
          const path = relative === '' ? entry : `${relative}/${entry}`

          const type = yield* fs.stat(`${root}/${path}`).pipe(
            Effect.map(info => info.type),
            Effect.orElseSucceed(() => undefined)
          )

          if (type === 'Directory') yield* walk(path)
          else if (type === 'File') files.push(path)
        }
      })

    yield* walk('')

    return files
  })

/** The package names every `package.json` in the checkout depends on. */
const dependenciesOf = (root: string, files: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const names = new Set<string>()

    for (const file of files.filter(path => path === 'package.json' || path.endsWith('/package.json'))) {
      const manifest = yield* fs.readFileString(`${root}/${file}`).pipe(
        Effect.map(text => decodeJsonStringSync(text)),
        Effect.orElseSucceed(() => undefined)
      )

      if (!RuntimeType.isJsonObject(manifest)) continue

      for (const field of dependencyFields) {
        const dependencies = manifest[field]

        if (RuntimeType.isJsonObject(dependencies)) for (const name of Object.keys(dependencies)) names.add(name)
      }
    }

    return names
  })

/** The skills whose `appliesTo` matches the checkout, in the order given. */
export const fittingSkills = (root: string, skills: readonly Skill[]) =>
  Effect.gen(function* () {
    const declaring = skills.filter(skill => skill.appliesTo !== undefined)

    if (declaring.length === 0) return []
    const files = yield* filesUnder(root)
    const dependencies = [...(yield* dependenciesOf(root, files))]

    return declaring.flatMap(({ name, appliesTo }) =>
      (appliesTo?.dependencies ?? []).some(pattern =>
        dependencies.some(dependency => matchesGlob(dependency, pattern))
      ) || (appliesTo?.files ?? []).some(pattern => files.some(file => matchesGlob(file, pattern)))
        ? [name]
        : []
    )
  })

/** The brief's line naming the loadable skills that fit the checkout. */
export const fitsLine = (names: readonly string[]) =>
  names.length === 0 ? undefined : `This repository fits: ${names.join(', ')}. Load with skills.`
