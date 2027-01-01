import * as BunServices from '@effect/platform-bun/BunServices'
import { decodeJsonString, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { PackageRegistryHosts, type ProfileConstraints, type ProjectPlatform } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Option from 'effect/Option'
import { settleCheckout } from './checkout-git'
import { checkedOrigin, checkedWork, syncWork } from './checked-origin.test-support'
import { runCommand } from './command'
import { dockerContainerRunner, type ContainerRun, type ContainerRunner } from './docker-sandbox'
import { dockerCheckDaemon } from './check-docker'
import type { StartCheckPostgres } from './check-postgres'
import { freePort, lateDockerDaemon, portOf } from './half-close.test-support'
import { commandHostProbe, probeSandboxHost } from './sandbox-host'
import { pinnedSrtCommand } from './srt-sandbox'
import { afterMergeRunner, runLocalChecks, verificationExecutor } from './verification-executor'
import {
  asRunnerWithTmpdir,
  fakeDaemon,
  forge,
  givenChecks,
  pipelineCheck,
  postgresFor,
  withManifest,
  withRunnerEnv,
  work
} from './verification-executor.test-support'

/** The images pinned by digest a live check daemon needs and cannot pick for itself: `docker:*-dind-rootless`, `registry:3`. */
const [checkDaemonImage, checkRegistryImage] = await Effect.runPromise(
  Effect.all([
    Config.option(Config.String('KITMAN_TEST_CHECK_DOCKER_IMAGE')),
    Config.option(Config.String('KITMAN_TEST_CHECK_REGISTRY_IMAGE'))
  ]).pipe(Effect.map(images => images.map(Option.getOrUndefined)))
)

// oxlint-disable-next-line effecttsgo/process-env -- the Runner reads its own environment
const runnerEnv = (name: string) => process.env[name]

/** Stands in for the docker CLI: an \`exec\` runs its command on this host with only the variables it forwards by name. */
const fakeDocker = `#!/usr/bin/env bun
const args = process.argv.slice(2)
if (args[0] !== 'exec') process.exit(0)
const env = { PATH: process.env.PATH }
let at = 1
for (; at < args.length; at++) {
  if (args[at] === '--interactive') continue
  if (args[at] === '--workdir') { at++; continue }
  if (args[at] !== '--env') break
  const name = args[++at]
  if (process.env[name] !== undefined) env[name] = process.env[name]
}
const ran = Bun.spawnSync(['sh', '-c', args.at(-1)], { env, stdout: 'inherit', stderr: 'inherit' })
process.exit(ran.exitCode)
`

describe('verificationExecutor', () => {
  describe('on a shared Runner', () => {
    /** Where the Runner keeps what its checks must not read, under a temporary root. */
    const runnerState = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const config = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-config-' })
      const bundleCache = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-bundles-' })
      const authStore = path.join(config, 'auth.json')

      yield* fs.writeFileString(authStore, '{"privateKey":"runner-secret"}')

      return { rootDir, runner: { workRoot: rootDir, bundleCache, kitmanConfigDir: config, authStore } }
    })

    /** Stands in for srt: keeps each settings file it is given, then runs the command on this host. */
    const recordingSrt = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
      const script = `${dir}/srt`

      // Builtins only: a host's tool shims can wrap coreutils and write warnings into the check output.
      // `set -C` claims each number once, as checks run at the same time.
      yield* fs.writeFileString(
        script,
        `n=0; until (set -C; : > ${dir}/settings-$n.json) 2>/dev/null; do n=$((n + 1)); done; while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < "$2" > ${dir}/settings-$n.json; shift 3; exec "$@"\n`
      )

      const settings = Effect.gen(function* () {
        const files = (yield* fs.readDirectory(dir)).filter(file => file.startsWith('settings-')).sort()

        return yield* Effect.forEach(files, file =>
          fs.readFileString(`${dir}/${file}`).pipe(Effect.flatMap(decodeJsonString))
        )
      })

      return { srtCommand: ['sh', script] as const, settings }
    })

    /**
     * The real srt, for two commands: the second plans its mounts while those of the first are there, and mounts them
     * once the first's srt has ended. Each wait is bounded, so commands kept from overlapping run all the same.
     */
    const overlappingSrt = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-overlapping-srt-' })

      const waits = `waits() { n=0; until [ -e "${dir}/$1" ] || [ "$n" -ge 150 ]; do sleep 0.1; n=$((n + 1)); done; }`

      yield* fs.writeFileString(
        `${dir}/srt`,
        [
          waits,
          `if mkdir ${dir}/first 2>/dev/null; then turn=first; else turn=second; waits mounted; fi`,
          `SRT_TURN=$turn PATH="${dir}/bin:$PATH" "$@"`,
          'status=$?',
          `[ "$turn" = second ] || : > ${dir}/ended`,
          'exit $status'
        ].join('\n')
      )
      yield* fs.makeDirectory(`${dir}/bin`)
      yield* fs.writeFileString(
        `${dir}/bin/bwrap`,
        [
          '#!/bin/sh',
          waits,
          `bwrap=${Bun.which('bwrap')}`,
          // srt also asks bwrap for its version and what it can do, with no command after `--`.
          'case "$*" in *" -- "*) ;; *) exec "$bwrap" "$@" ;; esac',
          `if [ "$SRT_TURN" = second ]; then : > ${dir}/planned; waits ended; exec "$bwrap" "$@"; fi`,
          '"$bwrap" "$@"',
          'status=$?',
          `: > ${dir}/mounted`,
          'waits planned',
          'exit $status'
        ].join('\n')
      )
      yield* fs.chmod(`${dir}/bin/bwrap`, 0o755)

      return ['sh', `${dir}/srt`, ...pinnedSrtCommand()] as const
    })

    it.effect('tells a sandboxed check which sandbox it runs in', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt

        const unit = {
          ...work(host.origin, host.revision),
          checks: [{ name: 'sandbox', command: 'printf %s "$KITMAN_CHECK_SANDBOX"' }]
        }

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(unit)

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['srt'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect.each(['host', 'srt', 'docker'] as const)(
      'gives a check in %s the thread budget, over the Runner’s own values',
      backend =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const srt = yield* recordingSrt

          yield* withRunnerEnv('GOMAXPROCS', '64')

          const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-docker-' })

          yield* fs.writeFileString(`${bin}/docker`, fakeDocker)
          yield* fs.chmod(`${bin}/docker`, 0o755)
          yield* withRunnerEnv('PATH', `${bin}:${runnerEnv('PATH') ?? ''}`)

          const sandbox = {
            host: undefined,
            srt: { backend: 'srt' as const, srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner },
            docker: {
              backend: 'docker' as const,
              docker: { containers: yield* dockerContainerRunner, image: 'kitman/agent@sha256:abc' },
              runnerId: 'runner-1',
              apiUrl: 'https://kitman.test',
              runner
            }
          }[backend]

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            threadBudget: 3,
            ...(sandbox === undefined ? undefined : { sandbox })
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                name: 'env',
                command: 'printf %s "$GOMAXPROCS $RAYON_NUM_THREADS $UV_THREADPOOL_SIZE $VITEST_MAX_WORKERS"'
              }
            ]
          })

          expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['3 3 3 3'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('gives a check in srt the Runner’s PATH and HOME, and none of the rest of its environment', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt

        yield* withRunnerEnv('RUNNER_ONLY_TOKEN', 'runner-secret')

        const unit = {
          ...work(host.origin, host.revision),
          checks: [{ name: 'env', command: 'printf %s "${RUNNER_ONLY_TOKEN-unset} ${HOME:+home} ${PATH:+path}"' }]
        }

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(unit)

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['unset home path'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('runs each check through srt under its Run’s agent policy, at the head and the baseline', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt
        const unit = work(host.origin, host.revision)

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(unit)

        expect(outcome.evidence?.head.checks.map(check => [check.name, check.status, check.outputTail])).toEqual([
          ['test', 'passed', 'ok\n'],
          ['lint', 'failed', '[REDACTED:credential]\n'],
          ['version', 'passed', '1\n']
        ])

        const settings = yield* srt.settings
        const head = `${rootDir}/runs/run-1/verification-1`
        const baseline = `${rootDir}/runs/run-1/verification-1-baseline`

        expect(settings).toHaveLength(unit.checks.length * 2)
        expect(settings[0]).toMatchObject({
          network: {
            allowedDomains: ['kitman.test', ...PackageRegistryHosts, 'github.com'],
            strictAllowlist: true
          },
          filesystem: {
            denyRead: expect.arrayContaining(['~', '~/.ssh', rootDir, runner.bundleCache, runner.kitmanConfigDir]),
            allowRead: expect.arrayContaining([`${rootDir}/repos/repo-1`, head]),
            allowWrite: expect.arrayContaining([head])
          }
        })
        expect(settings.at(-1)).toMatchObject({
          filesystem: { allowRead: expect.arrayContaining([baseline]) }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('gives a check in srt a temp directory of its own to write, leaving srt the Runner’s', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt
        const launcherTmp = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-launcher-' })}/tmpdir`
        const runnerTmp = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-runner-tmp-' })

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: {
            backend: 'srt',
            srtCommand: [
              'sh',
              '-c',
              'printf %s "$TMPDIR" > "$0"; exec env TMPDIR=/tmp/srt "$@"',
              launcherTmp,
              ...srt.srtCommand
            ],
            apiUrl: 'https://kitman.test',
            runner
          }
        })({ ...work(host.origin, host.revision), checks: [{ name: 'scratch', command: 'printf %s "$TMPDIR"' }] }).pipe(
          asRunnerWithTmpdir(runnerTmp)
        )

        const own = outcome.evidence?.head.checks[0]?.outputTail ?? ''

        expect(own).not.toBe('/tmp/srt')
        expect(yield* fs.readFileString(launcherTmp)).toBe(runnerTmp)
        expect((yield* srt.settings)[0]).toMatchObject({ filesystem: { allowWrite: expect.arrayContaining([own]) } })
        expect(yield* fs.exists(own)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('lets a check in srt reach the hosts its Team and RepoBinding allow', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt
        const unit = { ...work(host.origin, host.revision), hosts: ['rune.example.com', '*.rune.dev'] }

        yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(unit)

        expect((yield* srt.settings)[0]).toMatchObject({
          network: { allowedDomains: expect.arrayContaining(['kitman.test', 'rune.example.com', '*.rune.dev']) }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live("lets a base sync's after-merge in srt reach what Kitman and its repository allow", () =>
      Effect.gen(function* () {
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt
        const repository = yield* checkedOrigin({ main: {}, feature: {} })
        yield* runCommand('git', ['clone', '--quiet', repository.url, `${rootDir}/worktree`])
        yield* settleCheckout(`${rootDir}/worktree`)

        yield* afterMergeRunner({
          backend: 'srt',
          srtCommand: srt.srtCommand,
          apiUrl: 'https://kitman.test',
          runner
        })(
          { ...syncWork(repository), hosts: ['listed.example'] },
          { hosts: ['repository.example'], privateHosts: [] },
          `${rootDir}/worktree`,
          { command: 'true' },
          [],
          undefined
        )

        expect((yield* srt.settings).at(-1)).toMatchObject({
          network: { allowedDomains: expect.arrayContaining(['listed.example', 'repository.example']) }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live("tells Kitman of a deploy's need of an SSH agent when it comes and when it goes, and not in between", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const { rootDir } = yield* runnerState
        const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-elsewhere-' })
        const told: ProfileConstraints[] = []

        const git = (...args: string[]) =>
          runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

        const declaring = (deploy: string) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(
              `${elsewhere}/kitman.config.ts`,
              `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ checks: { greet: 'printf hi' }, commands: { deploy: ${deploy} } })\n`
            )
            yield* git('add', '--all')
            yield* git('commit', '--quiet', '-m', 'config')
            yield* git('push', '--quiet', 'origin', 'main')
          })

        const verifying = (id: string, known: { readonly deployNeedsSshAgent?: true }) =>
          verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            resolveChecks: (_work, profile) => Effect.succeed({ checks: profile?.checks ?? [] }),
            holdConstraints: (_work, profile) => Effect.sync(() => (told.push(profile), { added: [] }))
          })({ ...work(host.origin, host.revision), id, baseline: 'origin/main', projectPlatform: 'linux', ...known })

        yield* runCommand('git', ['clone', '--quiet', host.origin, elsewhere])
        yield* declaring("{ command: '.kitman/deploy', sshAgent: true }")
        yield* verifying('new', {})
        yield* verifying('known', { deployNeedsSshAgent: true })
        expect(told).toEqual([
          {
            file: 'kitman.config.ts',
            constraints: [],
            platform: 'linux',
            subscriptionsBlocked: false,
            branch: 'main',
            deployNeedsSshAgent: true
          }
        ])

        yield* declaring("{ command: '.kitman/deploy' }")
        yield* verifying('gone', { deployNeedsSshAgent: true })
        expect(told.slice(1)).toEqual([
          { file: 'kitman.config.ts', constraints: [], platform: 'linux', subscriptionsBlocked: false, branch: 'main' }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      "lets a check, a command and a measure in srt reach the hosts the base branch's kitman.config.ts names, holding the Run to its constraints",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const srt = yield* recordingSrt
          const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-elsewhere-' })

          const git = (...args: string[]) =>
            runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

          yield* runCommand('git', ['clone', '--quiet', host.origin, elsewhere])
          yield* fs.writeFileString(
            `${elsewhere}/kitman.config.ts`,
            "import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ checks: { greet: 'printf hi' }, commands: { hello: 'printf hello' }, network: ['registry.acme.test'], constraints: ['No new dependencies'] })\n"
          )
          yield* git('add', '--all')
          yield* git('commit', '--quiet', '-m', 'config')
          yield* git('push', '--quiet', 'origin', 'main')

          const held: ProfileConstraints[] = []

          const executor = verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            resolveChecks: (_work, profile) => Effect.succeed({ checks: profile?.checks ?? [] }),
            holdConstraints: (_work, profile) => Effect.sync(() => (held.push(profile), { added: [] })),
            sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
          })

          const unit = { ...work(host.origin, host.revision), baseline: 'origin/main', hosts: ['rune.example.com'] }
          const checked = yield* executor(unit)
          const commanded = yield* executor({ ...unit, id: 'verification-2', checks: [], command: { run: 'hello' } })
          const commandSettings = (yield* srt.settings).length
          const absent = yield* executor({ ...unit, id: 'verification-4', checks: [], command: { run: 'absent' } })

          const measured = yield* executor({
            ...unit,
            id: 'verification-3',
            checks: [],
            measure: {
              base: 'origin/main',
              plan: { command: "echo '{}'", metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] },
              samples: 1,
              calibrate: false
            }
          })

          expect(checked.evidence?.head.checks).toMatchObject([{ name: 'greet', status: 'passed' }])
          expect(held).toEqual(
            Array.from({ length: 4 }, () => ({
              file: 'kitman.config.ts',
              constraints: ['No new dependencies'],
              platform: 'linux',
              subscriptionsBlocked: false,
              branch: 'main'
            }))
          )
          expect(absent.evidence?.commanded).toEqual({ status: 'missing' })
          expect(commanded.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
          expect(measured.failureSummary).toBeUndefined()
          expect((yield* srt.settings).length).toBeGreaterThan(commandSettings)

          const settings = yield* srt.settings

          expect(settings.length).toBeGreaterThan(1)

          for (const used of settings)
            expect(used).toMatchObject({
              network: { allowedDomains: expect.arrayContaining(['rune.example.com', 'registry.acme.test']) }
            })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live("reaches none of the repository's private hosts from srt, and says so where a check fails", () =>
      Effect.gen(function* () {
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt

        const repository = yield* checkedOrigin({
          main: {
            'kitman.config.ts':
              "import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ network: ['registry.acme.test', { host: '10.0.0.4:5432', private: true }] })\n"
          },
          feature: {}
        })

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          resolveChecks: ({ checks }) => Effect.succeed({ checks }),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(
          checkedWork(repository, [
            { name: 'passes', command: 'echo fine' },
            { name: 'fails', command: 'echo refused; exit 1' }
          ])
        )

        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'passes', status: 'passed', outputTail: 'fine\n' },
          {
            name: 'fails',
            status: 'failed',
            outputTail:
              'refused\nsrt ignores the private hosts in kitman.config.ts, which only the vm sandbox reaches: 10.0.0.4:5432\n'
          }
        ])

        for (const settings of yield* srt.settings) {
          expect(settings).toMatchObject({
            network: { allowedDomains: expect.arrayContaining(['registry.acme.test']) }
          })
          expect(settings).not.toMatchObject({ network: { allowedDomains: expect.arrayContaining(['10.0.0.4:5432']) } })
        }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      "runs a check, a command and a measure where the platform the base branch's kitman.config.ts names runs",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const srt = yield* recordingSrt
          const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-elsewhere-' })

          const git = (...args: string[]) =>
            runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

          yield* runCommand('git', ['clone', '--quiet', host.origin, elsewhere])
          yield* fs.writeFileString(
            `${elsewhere}/kitman.config.ts`,
            "import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ checks: { greet: 'printf hi' }, commands: { hello: 'printf hello' }, sandbox: { platform: 'macos' } })\n"
          )
          yield* git('add', '--all')
          yield* git('commit', '--quiet', '-m', 'config')
          yield* git('push', '--quiet', 'origin', 'main')

          const executorOf = (projectPlatforms: readonly ProjectPlatform[]) =>
            verificationExecutor({
              rootDir,
              known: () => Effect.succeed([]),
              resolveChecks: (_work, profile) => Effect.succeed({ checks: profile?.checks ?? [] }),
              projectPlatforms,
              sandbox: projectPlatform =>
                projectPlatform === 'macos'
                  ? { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
                  : undefined
            })

          const unit = { ...work(host.origin, host.revision), baseline: 'origin/main' }
          const ranInSrt = Effect.map(srt.settings, settings => settings.length)

          expect(yield* executorOf(['linux'])(unit)).toEqual({
            status: 'failed',
            failureSummary: expect.stringContaining('is a macOS project')
          })
          expect(yield* ranInSrt).toBe(0)

          const mac = executorOf(['macos', 'linux'])
          expect((yield* mac(unit)).evidence?.head.checks).toMatchObject([{ name: 'greet', status: 'passed' }])
          const afterChecks = yield* ranInSrt
          expect(afterChecks).toBeGreaterThan(0)

          yield* mac({ ...unit, id: 'verification-2', checks: [], command: { run: 'hello' } })
          const afterCommand = yield* ranInSrt
          expect(afterCommand).toBeGreaterThan(afterChecks)

          yield* mac({
            ...unit,
            id: 'verification-3',
            checks: [],
            measure: {
              base: 'origin/main',
              plan: { command: "echo '{}'", metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] },
              samples: 1,
              calibrate: false
            }
          })
          expect(yield* ranInSrt).toBeGreaterThan(afterCommand)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('runs each check in a docker container with its checkout and clone mounted, and the egress proxy', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState

        const execs: Array<{
          readonly container: string
          readonly workdir: string
          readonly command: readonly string[]
        }> = []

        const mounts: Array<ContainerRun['mounts']> = []
        const proxies: string[][] = []

        const containers: ContainerRunner = {
          cpuTime: () => Effect.undefined,
          createInternalNetwork: () => Effect.void,
          run: run =>
            Effect.sync(() =>
              run.name.startsWith('kitman-egress-') ? void proxies.push([...run.command]) : void mounts.push(run.mounts)
            ),
          exec: exec => Effect.sync(() => (execs.push(exec), { exitCode: 0, output: 'ran' })),
          connect: () => Effect.void,
          disconnect: () => Effect.void,
          removeLabelled: () => Effect.void
        }

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: {
            backend: 'docker',
            docker: { containers, image: 'kitman/agent@sha256:abc' },
            runnerId: 'runner-1',
            apiUrl: 'https://kitman.test',
            runner
          }
        })(work(host.origin, host.revision))

        const head = `${rootDir}/runs/run-1/verification-1`

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['ran', 'ran', 'ran'])
        expect(execs[2]).toMatchObject({ workdir: `${head}/app`, command: ['sh', '-c', 'cat VERSION'] })
        const clone = { source: `${rootDir}/repos/repo-1`, target: `${rootDir}/repos/repo-1`, readOnly: true }

        expect(mounts[0]).toContainEqual({ source: head, target: head })
        expect(mounts[0]).toContainEqual(clone)
        expect(mounts.at(-1)).toContainEqual(clone)
        expect(proxies[0]?.at(-1)).toBe(['kitman.test', ...PackageRegistryHosts, 'github.com'].join(','))
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(
      'in srt, gives a pipeline check its own daemon behind a tunnel, never the host’s socket, under the check’s allowlist',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
          const fake = fakeDaemon()

          // Keeps srt's settings and the tunnel it was given, then runs the check alone: sh -c <tunnel> sh <check>.
          yield* fs.writeFileString(
            `${dir}/srt`,
            `cat "$2" > ${dir}/settings.json; shift 3; printf %s "$3" > ${dir}/tunnel.sh; exec sh -c "$5"\n`
          )

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: fake.docker,
            sandbox: {
              backend: 'srt',
              srtCommand: ['sh', `${dir}/srt`],
              apiUrl: 'https://kitman.test',
              runner,
              hosts: ['deb.debian.org']
            }
          })({
            ...work(host.origin, host.revision),
            checks: [pipelineCheck],
            hosts: ['evil.example'],
            blockedHosts: [{ host: 'evil.example', level: 'workspace' }]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'passed', outputTail: 'tcp://127.0.0.1:2375' }
          ])

          // The tunnel is the half-close relay's encoder, to its decoder on the Runner's loopback, never the daemon itself.
          const relayPort = /half-close-relay\.ts' 2375 "\$HTTP_PROXY" (\d+)/.exec(
            yield* fs.readFileString(`${dir}/tunnel.sh`)
          )?.[1]

          expect(relayPort).toBeDefined()

          const settings = yield* Effect.flatMap(fs.readFileString(`${dir}/settings.json`), decodeJsonString)

          expect(settings).toMatchObject({
            network: {
              allowedDomains: expect.arrayContaining([`127.0.0.1:${relayPort}`]),
              deniedDomains: ['evil.example']
            },
            filesystem: { denyRead: expect.arrayContaining(['~', rootDir, runner.kitmanConfigDir]) }
          })
          expect(settings).not.toMatchObject({
            network: { allowedDomains: expect.arrayContaining(['127.0.0.1:23751']) }
          })
          expect(settings).not.toMatchObject({ network: { allowUnixSockets: expect.anything() } })
          expect(fake.started).toEqual([
            {
              id: 'verification-1',
              network: {
                hosts: ['kitman.test', ...PackageRegistryHosts, 'github.com', 'deb.debian.org'],
                blockedHosts: ['evil.example']
              }
            }
          ])
          expect(fake.stopped).toEqual(['verification-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'in srt, opens the Postgres tunnel and then the Docker one, and runs a pipeline check needing both inside them',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* withManifest(postgresFor([pipelineCheck.name]))
          const { rootDir, runner } = yield* runnerState
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
          const fake = fakeDaemon()
          // The fake srt shares the host's loopback, where the relay really listens.
          const dockerPort = yield* freePort

          const postgres: StartCheckPostgres = () =>
            Effect.succeed({ container: 'pg-1', hostPort: 15_433, user: 'kitman', password: 'pw' })

          // Stands in for socat: a listener records what it forwards, and each service answers as it is up.
          yield* fs.makeDirectory(`${dir}/bin`)
          yield* fs.writeFileString(
            `${dir}/bin/socat`,
            [
              '[ "$1" = -t ] && shift 2',
              'case "$1" in',
              `  TCP-LISTEN:*) printf '%s %s\\n' "\${1%%,*}" "$2" >> ${dir}/listeners; exec sleep 60 ;;`,
              `  -) case "$2" in *:5432) printf N ;; *:${dockerPort}) printf 'HTTP/1.0 200 OK\\r\\n\\r\\nOK' ;; esac ;;`,
              'esac'
            ].join('\n')
          )
          yield* runCommand('chmod', ['+x', `${dir}/bin/socat`])
          // Runs what it is given, tunnels and all, as srt would: sh -c <tunnel> sh <inner>.
          yield* fs.writeFileString(
            `${dir}/srt`,
            `shift 3; export HTTP_PROXY=http://127.0.0.1:1 PATH="${dir}/bin:$PATH"; exec "$@"\n`
          )

          const outcome = yield* verificationExecutor({
            rootDir,
            resolveChecks: givenChecks,
            known: () => Effect.succeed([]),
            postgres,
            docker: fake.docker,
            sandbox: {
              backend: 'srt',
              srtCommand: ['sh', `${dir}/srt`],
              apiUrl: 'https://kitman.test',
              runner,
              dockerPort
            }
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                ...pipelineCheck,
                command: `printf "%s|%s|" "$POSTGRES_URL" "$DOCKER_HOST"; socat - TCP:127.0.0.1:5432; socat - TCP:127.0.0.1:${dockerPort} | tail -c 2`
              }
            ]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            {
              status: 'passed',
              outputTail: `postgres://kitman:pw@127.0.0.1:5432/kitman|tcp://127.0.0.1:${dockerPort}|NOK`
            }
          ])

          const listener = (port: number, hostPort: number) =>
            `TCP-LISTEN:${port} PROXY:127.0.0.1:127.0.0.1:${hostPort},proxyport=1`

          // The first Postgres tunnel is the check of its reach before any check runs; the Docker one is the relay's.
          expect((yield* fs.readFileString(`${dir}/listeners`)).trim().split('\n')).toEqual([
            listener(5432, 15_433),
            listener(5432, 15_433)
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('in docker, puts a pipeline check’s daemon on the check’s network, where it reaches it by name', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const fake = fakeDaemon()
        const joined: string[] = []
        const execs: Array<Readonly<Record<string, string>>> = []
        const mounts: Array<ContainerRun['mounts']> = []

        const containers: ContainerRunner = {
          cpuTime: () => Effect.undefined,
          createInternalNetwork: () => Effect.void,
          run: run => Effect.sync(() => void (run.name.startsWith('kitman-agent-') && mounts.push(run.mounts))),
          exec: exec =>
            Effect.sync(() => (execs.push(exec.env), { exitCode: 0, output: exec.env['DOCKER_HOST'] ?? '' })),
          connect: input =>
            Effect.sync(() => void joined.push(`${input.container}@${input.network} as ${input.alias}`)),
          disconnect: () => Effect.void,
          removeLabelled: () => Effect.void
        }

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          docker: fake.docker,
          sandbox: {
            backend: 'docker',
            docker: { containers, image: 'kitman/agent@sha256:abc' },
            runnerId: 'runner-1',
            apiUrl: 'https://kitman.test',
            runner
          }
        })({ ...work(host.origin, host.revision), checks: [pipelineCheck] })

        expect(outcome.evidence?.head.checks).toMatchObject([
          { status: 'passed', outputTail: 'tcp://kitman-docker:2375' }
        ])
        expect(joined).toContain('dind-1@kitman-agent-net-verification-1 as kitman-docker')
        expect(execs[0]).toMatchObject({ NO_PROXY: 'localhost,127.0.0.1,kitman-docker' })
        // The check's container mounts no Docker socket of the host's.
        expect(encodeUnknownJsonStringSync(mounts)).not.toContain('docker.sock')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'in real srt, a pipeline check reaches its own daemon, and neither the host’s Docker socket nor the Runner’s files',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (!probed.backends.includes('srt')) return ctx.skip()
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState

          // Stands in for the daemon's API on the Runner's loopback: it answers each request as `_ping` does.
          const daemon = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.listen({
                hostname: '127.0.0.1',
                port: 0,
                socket: { data: socket => void socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nOK') }
              })
            ),
            server => Effect.sync(() => server.stop(true))
          )

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: () => Effect.succeed({ container: 'dind', hostPort: daemon.port, proxy: 'http://10.0.0.2:3128' }),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                ...pipelineCheck,
                command: [
                  'socat -u OPEN:/dev/null UNIX-CONNECT:/var/run/docker.sock 2>/dev/null && echo host-socket',
                  `cat ${runner.authStore} 2>/dev/null`,
                  `(printf 'GET /_ping HTTP/1.0\\r\\n\\r\\n'; sleep 1) | socat - TCP:127.0.0.1:2375 | tail -c 2`
                ].join('; ')
              }
            ]
          })

          const [check] = outcome.evidence?.head.checks ?? []

          expect(check).toMatchObject({ status: 'passed' })
          expect(check?.outputTail).toBe('OK')
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )

    it.live(
      'in real srt, a pipeline check gets what its daemon sends after the check has stopped sending, as an attached job’s output',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (!probed.backends.includes('srt')) return ctx.skip()
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState

          // Stands in for the daemon's API: `docker start --attach` gets its job's output a second after it has sent
          // the job's stdin and closed its side.
          const hostPort = yield* portOf(yield* lateDockerDaemon)

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: () => Effect.succeed({ container: 'dind', hostPort, proxy: 'http://10.0.0.2:3128' }),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, host.revision),
            checks: [{ ...pipelineCheck, command: 'printf job | socat -t 30 - TCP:127.0.0.1:2375' }]
          })

          const [check] = outcome.evidence?.head.checks ?? []

          expect(check).toMatchObject({ status: 'passed', outputTail: 'output of job' })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )

    it.live(
      'in real srt, a pipeline check gets a job’s attached output from its own rootless daemon, as gitlab-ci-local does',
      ctx =>
        Effect.gen(function* () {
          if (checkDaemonImage === undefined || checkRegistryImage === undefined) return ctx.skip()

          if (!(yield* probeSandboxHost(yield* commandHostProbe)).backends.includes('srt')) return ctx.skip()
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: dockerCheckDaemon({
              runnerId: 'test-runner',
              replicaId: 'test-replica',
              image: checkDaemonImage,
              registryImage: checkRegistryImage
            }),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                ...pipelineCheck,
                // gitlab-ci-local creates each job's container, then starts it attached with the job's script on stdin.
                command: [
                  'set -e',
                  'docker pull --quiet alpine:3 >/dev/null',
                  'job=$(docker create --interactive alpine:3 sh)',
                  `printf 'sleep 2; echo "output of job"\\n' | docker start --attach --interactive "$job"`,
                  'job=$(docker create alpine:3 sh -c \'sleep 2; echo "output of attached job"\')',
                  'docker start --attach "$job"'
                ].join('\n')
              }
            ]
          })

          const [check] = outcome.evidence?.head.checks ?? []

          expect({ outcome: outcome.status, failureSummary: outcome.failureSummary, check }).toMatchObject({
            check: { status: 'passed', outputTail: expect.stringMatching(/output of job\noutput of attached job\s*$/) }
          })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      1_200_000
    )

    it.effect('runs no checks without srt or docker, and says why', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.die('no evidence is asked for'),
          sandbox: { backend: undefined, apiUrl: 'https://kitman.test', runner }
        })(work(host.origin, host.revision))

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary: 'A shared Runner runs verifications only in `srt` or `docker`.',
          hostCause: 'sandbox'
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'in real srt, a check cannot read the Runner’s auth store, and runs and writes in its checkout',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (!probed.backends.includes('srt')) return ctx.skip()
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const main = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, main),
            checks: [
              { name: 'steal', command: `cat ${runner.authStore}` },
              { name: 'build', command: 'sh build.sh' }
            ]
          })

          const [steal, build] = outcome.evidence?.head.checks ?? []

          expect(steal?.status).toBe('failed')
          expect(steal?.outputTail).not.toContain('runner-secret')
          expect(build).toMatchObject({ status: 'passed', outputTail: 'built\n' })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )

    it.live(
      'in real srt, a check starts though another check of its checkout ends while it is starting',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (process.platform !== 'linux' || !probed.backends.includes('srt')) return ctx.skip()
          const fs = yield* FileSystem.FileSystem
          const { runner } = yield* runnerState
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-checkout-' })
          const srtCommand = yield* overlappingSrt

          const verify = (name: string) =>
            runLocalChecks({
              checkout,
              checks: [{ name, command: `echo ${name}` }],
              setup: undefined,
              network: { hosts: [], privateHosts: [] },
              secrets: {},
              repositoryHost: undefined,
              sandbox: { backend: 'srt', srtCommand, apiUrl: 'https://kitman.test', runner }
            })

          const ran = yield* Effect.all([verify('one'), verify('two')], { concurrency: 'unbounded' })

          expect(ran.flat().map(check => [check.name, check.status, check.outputTail])).toEqual([
            ['one', 'passed', 'one\n'],
            ['two', 'passed', 'two\n']
          ])
          expect(yield* fs.readDirectory(checkout)).toEqual([])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )

    it.live(
      'in real srt, two checks of one checkout started and ending together never lose shared placeholders across many runs',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (process.platform !== 'linux' || !probed.backends.includes('srt')) return ctx.skip()
          const fs = yield* FileSystem.FileSystem
          const { runner } = yield* runnerState
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-checkout-' })

          const verify = (name: string) =>
            runLocalChecks({
              checkout,
              checks: [{ name, command: `echo ${name}` }],
              setup: undefined,
              network: { hosts: [], privateHosts: [] },
              secrets: {},
              repositoryHost: undefined,
              sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
            })

          for (let attempt = 0; attempt < 10; attempt += 1) {
            const ran = yield* Effect.all([verify(`one-${attempt}`), verify(`two-${attempt}`)], {
              concurrency: 'unbounded'
            })

            expect(ran.flat().map(check => [check.name, check.status, check.outputTail])).toEqual([
              [`one-${attempt}`, 'passed', `one-${attempt}\n`],
              [`two-${attempt}`, 'passed', `two-${attempt}\n`]
            ])
            expect(yield* fs.readDirectory(checkout)).toEqual([])
          }
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )

    it.live(
      'in real srt, a check reaches the Runner’s loopback Postgres port through srt’s proxy',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (!probed.backends.includes('srt')) return ctx.skip()
          const host = yield* withManifest(postgresFor(['reach']))
          const { rootDir, runner } = yield* runnerState

          // Stands in for the Postgres docker would publish on loopback: it refuses SSL, as Postgres does, and echoes.
          const echo = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.listen({
                hostname: '127.0.0.1',
                port: 0,
                socket: {
                  data: (socket, data) => void socket.write(data.length === 8 && data[3] === 8 ? 'N' : data)
                }
              })
            ),
            server => Effect.sync(() => server.stop(true))
          )

          const outcome = yield* verificationExecutor({
            rootDir,
            resolveChecks: givenChecks,
            known: () => Effect.succeed([]),
            postgres: () => Effect.succeed({ container: 'pg', hostPort: echo.port, user: 'kitman', password: 'pw' }),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, host.revision),
            checks: [{ name: 'reach', command: '(printf ping; sleep 1) | socat - TCP:127.0.0.1:5432' }]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'ping' }])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )
  })
})
