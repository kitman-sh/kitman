import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonString } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { StartCheckPostgres } from './check-postgres'
import { verificationExecutor } from './verification-executor'
import { repositoryConfig, withManifest, work } from './verification-executor.test-support'

/** A repository whose base branch declares `body`, and a Runner's directory to verify it in. */
const repositoryWith = (body: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const host = yield* withManifest({ 'kitman.config.ts': repositoryConfig(body) })
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

    return { work: work(host.origin, host.revision), rootDir }
  })

const postgres: StartCheckPostgres = id =>
  Effect.succeed({ container: `pg-${id}`, hostPort: 15_433, user: 'kitman', password: 'pw' })

/** A shared Runner's srt that keeps the settings of each command holding no Secret, then runs the command here. */
const recordingSandbox = (rootDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
    const runnerDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-config-' })
    const srt = `${dir}/srt`
    const srtStep = `${dir}/srt-step`

    // Builtins only: a host's tool shims can wrap coreutils and write warnings into the check output.
    yield* fs.writeFileString(
      srt,
      `n=0; for f in ${dir}/settings-*; do [ -e "$f" ] && n=$((n + 1)); done; while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < "$2" > ${dir}/settings-$n.json; shift 3; exec "$@"\n`
    )

    // Arguments: --settings <file> --secrets <registry> -- <command...>
    yield* fs.writeFileString(srtStep, 'shift 5; exec "$@"\n')

    const settings = Effect.gen(function* () {
      const files = (yield* fs.readDirectory(dir)).filter(file => file.startsWith('settings-')).sort()

      return yield* Effect.forEach(files, file =>
        fs.readFileString(`${dir}/${file}`).pipe(Effect.flatMap(decodeJsonString))
      )
    })

    return {
      sandbox: {
        backend: 'srt' as const,
        srtCommand: ['sh', srt] as const,
        srtStepCommand: ['sh', srtStep] as const,
        apiUrl: 'https://kitman.test',
        runner: {
          workRoot: rootDir,
          bundleCache: runnerDir,
          kitmanConfigDir: runnerDir,
          authStore: `${runnerDir}/auth.json`
        }
      },
      settings
    }
  })

describe('a suggested check that is part of an approved check (KIT-1613)', () => {
  it.live('gives a suggested check the Postgres of the approved check it is part of, and no other', () =>
    Effect.gen(function* () {
      const printsUrl = 'printf %s "$POSTGRES_URL"'

      const { work, rootDir } = yield* repositoryWith(
        "{ checks: { test: 'true' }, sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] } }"
      )

      const reproducer = { name: 'reproducer', command: printsUrl, suggested: true, partOf: 'test' }
      const unrelated = { name: 'unrelated', command: printsUrl, suggested: true }

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        postgres,
        resolveChecks: (_work, profile) =>
          Effect.succeed({ checks: [...(profile?.checks ?? []), reproducer, unrelated] })
      })(work)

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'test', status: 'passed' },
        { name: 'reproducer', outputTail: 'postgres://kitman:pw@127.0.0.1:15433/kitman' },
        { name: 'unrelated', outputTail: '' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts no Postgres for a suggested check that is part of no approved check that gets one', () =>
    Effect.gen(function* () {
      const printsUrl = 'printf %s "${POSTGRES_URL-unset}"'

      const { work, rootDir } = yield* repositoryWith(
        "{ checks: { test: 'true', lint: 'true' }, sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] } }"
      )

      const ofLint = { name: 'of-lint', command: printsUrl, suggested: true, partOf: 'lint' }
      const ofUnknown = { name: 'of-unknown', command: printsUrl, suggested: true, partOf: 'e2e' }

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        postgres: () => Effect.die('no check here gets a Postgres'),
        resolveChecks: () => Effect.succeed({ checks: [ofLint, ofUnknown] })
      })(work)

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'of-lint', outputTail: 'unset' },
        { name: 'of-unknown', outputTail: 'unset' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('never runs beside the approved check whose database it shares', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const database = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-shared-database-' })
      const usesAlone = `mkdir ${database}/in-use && sleep 1 && rmdir ${database}/in-use`

      const { work, rootDir } = yield* repositoryWith(
        `{ checks: { test: '${usesAlone}' }, sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] } }`
      )

      const reproducer = { name: 'reproducer', command: usesAlone, suggested: true, partOf: 'test' }

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        postgres,
        resolveChecks: (_work, profile) => Effect.succeed({ checks: [...(profile?.checks ?? []), reproducer] })
      })(work)

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'test', status: 'passed' },
        { name: 'reproducer', status: 'passed' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives a suggested check no Secret, and the same network hosts, as the approved check it is part of', () =>
    Effect.gen(function* () {
      const { work, rootDir } = yield* repositoryWith(
        "{ checks: { test: 'true', token: { command: 'true', secrets: ['API_TOKEN'] } }, network: ['listed.example'] }"
      )

      const srt = yield* recordingSandbox(rootDir)
      const printsToken = 'printf %s "${API_TOKEN-unset}"'
      const ofTest = { name: 'of-test', command: printsToken, suggested: true, partOf: 'test' }
      const ofToken = { name: 'of-token', command: printsToken, suggested: true, partOf: 'token' }

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        sandbox: srt.sandbox,
        resolveChecks: (_work, profile) =>
          Effect.succeed({
            checks: [...(profile?.checks ?? []), ofTest, ofToken],
            secretValues: { API_TOKEN: 'sekrit-value-123' },
            secretDestinations: { API_TOKEN: { scope: 'team', hosts: ['api.example.test'], version: 'v1' } }
          })
      })(work)

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'test', status: 'passed' },
        { name: 'token', status: 'passed' },
        { name: 'of-test', outputTail: 'unset' },
        { name: 'of-token', outputTail: 'unset' }
      ])

      // The check that holds a Secret runs through srt-step instead.
      const [test, ofTestNetwork, ofTokenNetwork] = (yield* srt.settings).map(settings =>
        RuntimeType.isJsonObject(settings) ? settings.network : undefined
      )

      expect(test).toMatchObject({ allowedDomains: expect.arrayContaining(['listed.example']) })
      expect(ofTestNetwork).toEqual(test)
      expect(ofTokenNetwork).toEqual(test)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
