import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { dockerCheckPostgres } from './check-postgres'
import { runCommand } from './command'
import { defaultLocalVerificationExecutor } from './local-verification-queue'

const skippedContractReport =
  '<testsuite><testcase file="packages/tasks/src/teams.contract.test.ts" classname="teams" name="creates a team"><skipped/></testcase></testsuite>'

describe('kitman verify run on a check whose real-Postgres tests skipped', () => {
  it.live('reports those tests as skipped, not the check as passed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-skipped-' })

      // A Bun workspace, so the check installs and runs with bun and needs no npm.
      yield* fs.writeFileString(
        `${checkout}/package.json`,
        '{ "name": "verify-fixture", "workspaces": ["fixture"], "scripts": { "test": "sh contract.sh" } }'
      )
      yield* fs.makeDirectory(`${checkout}/fixture`)
      yield* fs.writeFileString(`${checkout}/fixture/package.json`, '{ "name": "fixture" }')
      yield* fs.writeFileString(
        `${checkout}/bun.lock`,
        '{ "lockfileVersion": 2, "configVersion": 1, "workspaces": { "": { "name": "verify-fixture" }, "fixture": { "name": "fixture" } }, "packages": { "fixture": ["fixture@workspace:fixture"] } }'
      )
      yield* fs.writeFileString(
        `${checkout}/contract.sh`,
        `printf '%s' '${skippedContractReport}' > "$KITMAN_RUN_FILES_DIR/junit.xml"\n`
      )
      yield* runCommand('git', ['-C', checkout, 'init', '--initial-branch', 'main'])

      const outcome = yield* defaultLocalVerificationExecutor({
        platform: effect => effect.pipe(Effect.provide(BunServices.layer)),
        postgres: dockerCheckPostgres('runner-test', 'replica-test')
      })({ input: { checkout }, blockedHosts: [], onCheck: () => Effect.void, onOutput: () => Effect.void })

      const [result] = outcome.results

      expect(result?.name).toBe('test')
      expect(result?.status).toBe('skipped')
      expect(result?.skippedTestCount).toBe(1)
      expect(result?.skippedTests).toContainEqual(expect.stringContaining('creates a team'))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
