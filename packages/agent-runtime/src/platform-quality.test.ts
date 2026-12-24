import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { dockerCheckDaemon } from './check-docker'
import { dockerCheckPostgres } from './check-postgres'
import { runCommand } from './command'
import { commandHostProbe, probeSandboxHost } from './sandbox-host'
import { verificationExecutor } from './verification-executor'

/** Opt-in, as it takes many minutes; runner.md lists the settings. */
const [daemonImage, registryImage, extraHosts, checkedRevision, keptLog, rootParent] = await Effect.runPromise(
  Effect.all([
    Config.option(Config.String('KITMAN_TEST_CHECK_DOCKER_IMAGE')),
    Config.option(Config.String('KITMAN_TEST_CHECK_REGISTRY_IMAGE')),
    Config.option(Config.String('KITMAN_TEST_CHECK_HOSTS')),
    Config.option(Config.String('KITMAN_TEST_CHECK_REVISION')),
    Config.option(Config.String('KITMAN_TEST_CHECK_LOG')),
    Config.option(Config.String('KITMAN_TEST_CHECK_ROOT'))
  ]).pipe(Effect.map(settings => settings.map(Option.getOrUndefined)))
)

/** Where in its checkout the check keeps the job's whole log; untracked, so gitlab-ci-local copies it into no job. */
const jobLog = '.kitman-job.log'

/**
 * `command`, its status kept, with the lines naming failed tests and errors before the end of its log: the evidence
 * keeps only the last 4,000 characters, and the suite's summary fills them.
 */
const namingFailures = (command: string) =>
  [
    `log=${jobLog}`,
    `{ ${command}; } >"$log" 2>&1`,
    'status=$?',
    String.raw`sed 's/\x1b\[[0-9;]*m//g; s/^.* | //' "$log" | grep -E ' FAIL |✗|×|Error:' | grep -v ' ✓ ' | cut -c1-200 | awk '!seen[$0]++' | head -40`,
    'echo ---',
    'tail -c 800 "$log"',
    'exit $status'
  ].join('\n')

describe.skipIf(daemonImage === undefined || registryImage === undefined)(
  'platform:quality as a pipeline check of this repository’s HEAD',
  () => {
    it.live(
      'passes in real srt through its own rootless daemon',
      ctx =>
        Effect.gen(function* () {
          if (!(yield* probeSandboxHost(yield* commandHostProbe)).backends.includes('srt')) return ctx.skip()

          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const origin = (yield* runCommand('git', ['rev-parse', '--show-toplevel'])).trim()

          const checked = `${checkedRevision ?? 'HEAD'}^{commit}`
          const revision = (yield* runCommand('git', ['rev-parse', '--verify', checked])).trim()

          const rootDir = yield* fs.makeTempDirectoryScoped({
            ...(rootParent === undefined ? undefined : { directory: rootParent }),
            prefix: 'kitman-platform-quality-'
          })

          const config = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-platform-quality-config-' })
          const bundleCache = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-platform-quality-bundles-' })

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            postgres: dockerCheckPostgres('test-runner', 'test-replica'),
            docker: dockerCheckDaemon({
              runnerId: 'test-runner',
              replicaId: 'test-replica',
              image: daemonImage ?? '',
              registryImage: registryImage ?? ''
            }),
            sandbox: {
              backend: 'srt',
              apiUrl: 'https://kitman.test',
              hosts: extraHosts?.split(',').map(host => host.trim()) ?? [],
              runner: {
                workRoot: rootDir,
                bundleCache,
                kitmanConfigDir: config,
                authStore: path.join(config, 'auth.json')
              }
            }
          })({
            kind: 'verification',
            resourceClass: 'compute',
            workspaceId: 'workspace-1',
            id: 'platform-quality',
            teamId: 'team-1',
            runId: 'run-1',
            stepKey: 'verify-head',
            lease: {
              leaseOwnerId: 'test-runner',
              runnerReplicaId: 'test-replica',
              leaseId: 'lease-1',
              attempt: 1,
              fencingToken: '1',
              capacitySlot: 'slot-1',
              leaseExpiresAt: '2999-01-01T00:00:00.000Z',
              lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
            },
            repoBinding: {
              id: 'kitman',
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: 'kitman',
              name: 'kitman',
              repositoryUrl: origin,
              defaultTargetBranch: 'master'
            },
            revision,
            checks: [
              {
                name: 'platform-quality',
                command: namingFailures('scripts/check.sh'),
                pipeline: true
              }
            ]
          })

          const [check] = outcome.evidence?.head.checks ?? []

          // The checkout is the work unit's worktree, which outlives the verification.
          if (keptLog !== undefined)
            yield* fs.copyFile(path.join(rootDir, 'runs', 'run-1', 'platform-quality', jobLog), keptLog)

          // One string, so a failure prints all of it, the check's output included.
          const evidence = [
            `revision ${revision}: ${outcome.status}`,
            outcome.failureSummary,
            `check: ${check?.status ?? 'not run'}`,
            check?.outputTail
          ]
            .filter(line => line !== undefined)
            .join('\n')

          expect(evidence).toMatch(/^check: passed$/m)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      3_600_000
    )
  }
)
