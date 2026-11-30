import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { readUserConfig } from './config'
import { CliError } from './errors'
import { defaultKitName, officialMarketplaceReferences } from '@kitman/core'
import { loopSteps, scaffoldFiles, type Scaffold } from './scaffold-files'

/** Writes a new Kit into `directory`; refuses one that already holds a Kit. */
export const scaffoldKit = (directory: string, scaffold: Scaffold = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = path.resolve(directory)

    if (scaffold.fork !== undefined) {
      const loops = officialMarketplaceReferences.find(kit => kit.package === defaultKitName)?.loops ?? []

      if (!loops.some(loop => loop.id === scaffold.fork))
        return yield* new CliError({
          message: `${defaultKitName} has no Loop ${scaffold.fork}; fork one of ${loops.map(loop => loop.id).join(', ')}`
        })
    }

    for (const file of ['package.json', 'kitman.config.ts'])
      if (yield* fs.exists(path.join(root, file)))
        return yield* new CliError({
          message: `${path.join(root, file)} already exists; scaffold into a new directory`
        })

    const config = yield* readUserConfig().pipe(Effect.orElseSucceed(() => undefined))

    const name = path
      .basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9-._~]/g, '-')

    const files = scaffoldFiles(name, scaffold, {
      apiUrl: config?.apiUrl ?? '<Kitman API URL>',
      workspaceId: config?.activeWorkspaceId ?? '<workspace id>'
    })

    for (const [file, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), content)
    }

    if (scaffold.fork !== undefined) {
      const steps = loopSteps(scaffold.fork)

      yield* Console.log(
        steps.length === 0
          ? `${scaffold.fork} defines no Step of its own; the fork spreads it.`
          : [
              `${scaffold.fork} calls these Steps; the fork replaces the first of its own:`,
              ...steps.map(step => `  ${step.name}`)
            ].join('\n')
      )
    }

    yield* Console.log(
      `Scaffolded ${name} in ${root}. Run bun install and bun test there, then read README.md to deploy it.`
    )
  })
