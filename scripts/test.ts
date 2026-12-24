// Runs bun test over the given paths or --files-from list, else the package it starts in; from the root, every
// workspace that moved off Vitest (docs/adr/0117).
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runScript, ScriptError } from './script'
import { bunTestPlan, envFilesBunReads, startedWithoutEnvFile } from './test-plan'

// Docker test stages without packages/db run without it.
const startTrashDrop = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const globalSetup = `${root}/packages/db/src/migration-test-global-setup.ts`

    if (!(yield* fs.exists(globalSetup))) return

    const { setup } = yield* Effect.promise(() => import(globalSetup))

    yield* Effect.sync(setup)
  })

runScript(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const presentEnvFiles = yield* Effect.filter(envFilesBunReads, name => fs.exists(path.resolve(process.cwd(), name)))

    if (!startedWithoutEnvFile(process.execArgv, presentEnvFiles))
      return yield* new ScriptError({
        message: `Bun may have loaded ${presentEnvFiles.join(', ') || 'an --env-file'} here: start scripts/test.ts as \`bun --no-env-file scripts/test.ts\`, since a .env's POSTGRES_URL would reach the tests, which drop tables in that database.`
      })

    const root = path.resolve(import.meta.dir, '..')

    const { args, env } = bunTestPlan(process.argv.slice(2), process.env, root, process.cwd())

    // The trash drop inherits process.env, and must load no .env either.
    yield* Effect.sync(() => Object.assign(process.env, env))

    yield* startTrashDrop(root)

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, args, {
        env,
        extendEnv: true,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        detached: false
      })
    )

    const exitCode = yield* child.exitCode

    yield* Effect.sync(() => (process.exitCode = exitCode))
  }).pipe(Effect.scoped)
)
