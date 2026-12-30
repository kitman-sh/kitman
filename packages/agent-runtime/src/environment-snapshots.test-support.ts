import type { VerificationWorkUnit } from '@kitman/core'
import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { RepositoryProfile } from '@kitman-sh/sdk/repository'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Logger from 'effect/Logger'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import { engineRunningHere, inVm, verifying } from './check-engine.test-support'
import { budget } from './check-environment.test-support'
import { EngineRefused, type EngineValue } from './environment/engine'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each test's own, as its Runner's would be
import { makeEnvironmentSnapshots, snapshotAboutFile } from './environment-snapshots'
import { budgetWithMemory } from './resource-budget'

export const declaring = (profile: RepositoryProfile) => ({
  'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository(${encodeUnknownJsonStringSync(profile)})
`
})

/** A setup that notes each lockfile it installed from in what it leaves. */
export const setup = 'mkdir -p node_modules && cat bun.lock >>node_modules/installed'

export const installed = {
  name: 'installed',
  command: 'cat node_modules/installed; git status --porcelain; git fsck --connectivity-only --no-dangling'
}

export const onPostgres = { name: 'database', command: 'printf %s "$POSTGRES_URL"' }

export const installing = {
  '.gitignore': 'node_modules\n',
  'bun.lock': 'lock of main\n',
  ...declaring({ commands: { setup } })
}

export const withPostgres = declaring({
  commands: { setup },
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database'] }] }
})

/** `engine` with no Environment of `restored` taking a file while `isBroken`. */
export const takingNoFiles = (
  engine: EngineValue,
  restored: readonly string[],
  isBroken: () => boolean
): EngineValue => ({
  ...engine,
  writeFile: (environment, path, bytes) =>
    isBroken() && restored.includes(environment)
      ? Effect.fail(new EngineRefused({ operation: 'write a file', reason: 'it was busy' }))
      : engine.writeFile(environment, path, bytes)
})

/** `engine` with each checkout in an Environment of `restored` failing while `isBroken`. */
export const checkingNothingOut = (
  engine: EngineValue,
  restored: readonly string[],
  isBroken: () => boolean
): EngineValue => ({
  ...engine,
  run: (environment, spec) =>
    engine.run(
      environment,
      isBroken() && restored.includes(environment) && spec.command.some(word => word.endsWith('/checkout-1'))
        ? { ...spec, command: ['sh', '-c', 'echo not removed; exit 1'] }
        : spec
    )
})

/** Adds to `said` what a Runner logs of each snapshot that did not come about. */
export const notBuiltSaid = (said: string[]) =>
  Logger.layer([
    Logger.make(({ message }) => {
      const text = encodeUnknownJsonStringSync(message)

      if (text.includes('environment_snapshot_not_built')) said.push(text)
    })
  ])

/** A Runner that keeps snapshots, and verifies one Work Unit after another. */
export const runner = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const here = yield* engineRunningHere()
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-snapshots-' })
  const snapshots = yield* makeEnvironmentSnapshots({ directory })
  let verified = 0

  /** Those that are whole, which may take a while. */
  const kept = Effect.map(fs.readDirectory(directory, { recursive: true }), names =>
    names.filter(name => name.endsWith('/about.json'))
  )

  return {
    here,
    snapshots,
    kept,
    /** Waits until the Runner has built `count` in all, and the last can be started from. */
    built: (count: number) =>
      Effect.gen(function* () {
        const last = here.saved.at(-1)

        if (here.saved.length !== count || last === undefined) return false

        const about = yield* fs
          .readFileString(path.join(path.dirname(last), snapshotAboutFile))
          .pipe(Effect.orElseSucceed(() => ''))

        // A file still being written does not decode.
        return Option.isSome(decodeJsonStringOption(about))
      }).pipe(
        Effect.repeat({ until: ready => ready, schedule: Schedule.spaced('20 millis') }),
        Effect.timeout('20 seconds')
      ),
    /** With Environments of `memoryGib`, or of the default size. */
    verify: (work: VerificationWorkUnit, memoryGib?: number) =>
      Effect.suspend(() => {
        verified += 1

        return verifying(
          {
            sandbox: inVm(here.engine, undefined, { snapshots }),
            resolveChecks: ({ checks }) => Effect.succeed({ checks }),
            ...(memoryGib === undefined
              ? undefined
              : { budget, environmentBudget: budgetWithMemory(budget, memoryGib * 1024 ** 3) })
          },
          { ...work, id: `verification-${verified}` }
        )
      })
  }
})
