import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { defaultHostsGuide, withDefaultHosts } from '../src/docs/default-hosts-guide'
import { buildDocsIndex } from '../src/docs/docs-index-build'
import { docsIndexModule, readDocsSources, scopeTasksModule } from '../src/docs/docs-index-sources'

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dirname, '../../..')
  const guide = path.join(root, 'apps/web/content/docs', defaultHostsGuide)
  yield* fs.writeFileString(guide, yield* withDefaultHosts(yield* fs.readFileString(guide)))

  const sections = buildDocsIndex(yield* readDocsSources(root))
  const scopeTasks = yield* scopeTasksModule(sections)

  // The CLI and MCP of a version carry that version's docs, and search them offline.
  yield* fs.writeFileString(path.join(root, 'apps/mcp/src/docs/docs-index.generated.ts'), docsIndexModule(sections))
  yield* fs.writeFileString(path.join(root, 'packages/core/src/scope-tasks.generated.ts'), scopeTasks)
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)
