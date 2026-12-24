import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { kitmanConfig } from '@kitman/core/config-provider'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { gitRepositoryProbe, repositoryConfigDrafts } from '@kitman/db/repository-config-cutover'
import { evaluateDeclaredProfile } from './repository-config-evaluator'

/**
 * `bun run db:repository-config-drafts [directory]`, read-only against the control plane's POSTGRES_URL: writes each
 * RepoBinding's records as a kitman.config.ts draft under the directory, `kitman-config-drafts` by default.
 */
Effect.gen(function* () {
  const url = yield* Config.Redacted('POSTGRES_URL')
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const out = process.argv[2] ?? 'kitman-config-drafts'
  const probe = yield* gitRepositoryProbe(evaluateDeclaredProfile)

  const drafts = yield* repositoryConfigDrafts(probe).pipe(
    Effect.provide(kitmanPgClientLayer({ url, applicationName: 'kitman-repository-config-drafts' }))
  )

  for (const draft of drafts) {
    const file = path.join(out, draft.file)
    const inside = path.relative(out, file)

    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
      yield* Console.error(`RepoBinding ${draft.binding.id}: refused, its draft would be written outside ${out}`)
      process.exitCode = 1
      continue
    }

    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, draft.source)
    yield* Console.log(
      `${file}: RepoBinding ${draft.binding.id}${draft.unreadable === undefined ? '' : `; its base was unreadable (${draft.unreadable}), so it holds only Kitman's records`}`
    )
  }

  yield* Console.log(`Drafts written: ${drafts.length}`)
}).pipe(
  Effect.provide(Layer.mergeAll(kitmanConfig().pipe(Layer.provide(BunServices.layer)), BunServices.layer)),
  BunRuntime.runMain
)
