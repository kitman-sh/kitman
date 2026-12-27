import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it, vi } from '@effect/vitest'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { environmentNetworkHosts, type ResolvedChecks, type VerificationWorkUnit } from '@kitman/core'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Result from 'effect/Result'
import * as Stream from 'effect/Stream'
import { engineRunningHere, inVm, kitmanTestImage as image, verifying } from './check-engine.test-support'
import { dockerCheckDaemon } from './check-docker'
import { CheckEnvironmentLost } from './check-environment'
import { makeCheckEnvironments } from './check-environments'
import { dockerCheckPostgres } from './check-postgres'
import { CheckPostgresImage } from './check-postgres-container'
import type { ReportedEnvironmentEnd } from '@kitman/core/runner-environment'
import { CheckStalled, makeCheckHistory } from './check-stall'
import { checkedOrigin, checkedWork, declaringCommands } from './checked-origin.test-support'
import { runCommand } from './command'
import { HarnessAdapters, harnessNetworkHosts, modelHosts } from './harness-adapters'
import { lfsObject, withLfsObject } from './git-lfs.test-support'
import { EngineUnavailable, EnvironmentImage, type EngineValue, type EnvironmentNetwork } from './environment/engine'
import { resolvesKit, unlinkAlways, unlinkedWorkspace, unlinkOnce } from './unlinked-workspace.test-support'
import type { VerificationSandbox } from './verification-executor'

type Options = Parameters<typeof verifying>[0]

/** What `environments` has to report of how they ended, which it then has reported. */
const reportedBy = (environments: ReturnType<typeof makeCheckEnvironments>) =>
  Effect.gen(function* () {
    const reported: ReportedEnvironmentEnd[] = []
    yield* environments.report(ends => Effect.sync(() => void reported.push(...ends)))

    return reported
  })

const gib = 1024 ** 3

const budget = {
  cpuCores: 2.71,
  cpuQuotaPercent: 271,
  workers: 2,
  memoryHighBytes: 4 * gib,
  memoryMaxBytes: 4.2 * gib,
  nodeMaxOldSpaceMb: 3072,
  containerNanoCpus: 2.71e9,
  containerMemoryBytes: 4.2 * gib
}

const none = { main: {}, feature: {} }

/** What Docker prints for an image of a registry that Egress refuses. */
const refusal = (host: string) =>
  `Error response from daemon: failed to resolve reference "${host}/a:1": failed to do request: Head "https://${host}/v2/a/manifests/1": read tcp 100.96.0.2:49024->198.18.0.2:443: read: connection reset by peer`

// The scripts are written for the GNU tools of an Environment, and read Linux's /proc.
describe.skipIf(process.platform !== 'linux')("a Verification's checks in an Environment", () => {
  const passing = { name: 'test', command: 'echo ok; echo again >&2' }
  const failing = { name: 'lint', command: 'cat feature.txt && exit 3' }
  const inApp = { name: 'version', command: 'cat VERSION', workingDirectory: 'app' }
  const nowhere = { name: 'gone', command: 'true', workingDirectory: 'no/such' }
  const sandboxed = { name: 'sandbox', command: 'printf "$KITMAN_CHECK_SANDBOX"' }

  it.live('give the evidence they give outside of one, at the head and at the baseline', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()
      const verification = checkedWork(repository, [passing, failing, inApp, nowhere])
      const outside = yield* verifying({}, verification)
      const inside = yield* verifying({ sandbox: inVm(here.engine) }, verification)

      // Outside, a check's two output streams are read from two pipes, so which of them comes first is chance.
      const sortedLines = (output?: string) => output?.split('\n').toSorted()

      const timeless = (outcome: typeof inside) => ({
        ...outcome,
        evidence: Object.fromEntries(
          Object.entries({ head: outcome.evidence?.head, baseline: outcome.evidence?.baseline }).map(([at, tree]) => [
            at,
            {
              ...tree,
              checks: tree?.checks.map(({ durationMs: _took, outputTail, ...check }) => ({
                ...check,
                output: sortedLines(outputTail)
              }))
            }
          ])
        )
      })

      expect(inside.evidence?.head.checks).toMatchObject([
        { name: 'test', status: 'passed', exitCode: 0, outputTail: 'ok\nagain\n' },
        { name: 'lint', status: 'failed', exitCode: 3, outputTail: 'new\n' },
        { name: 'version', status: 'passed', outputTail: '1\n' },
        { name: 'gone', status: 'failed', exitCode: 127 }
      ])
      expect(inside.evidence?.baseline?.checks).toMatchObject([
        { status: 'passed' },
        { status: 'failed', exitCode: 1 },
        { status: 'passed' },
        { status: 'failed' }
      ])
      expect(timeless(inside)).toEqual(timeless(outside))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('share one Environment of the size and network a Verification may use, deleted when they end', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const specs: unknown[] = []
      const here = yield* engineRunningHere()

      const recording: EngineValue = {
        ...here.engine,
        create: spec =>
          Effect.andThen(
            Effect.sync(() => specs.push(spec)),
            here.engine.create(spec)
          )
      }

      const outcome = yield* verifying(
        { sandbox: inVm(recording), budget },
        { ...checkedWork(repository, [sandboxed]), blockedHosts: [{ host: 'nodejs.org', level: 'team' }] }
      )

      expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'vm' }])
      expect(specs).toEqual([
        {
          runnerId: 'runner-1',
          work: { kind: 'check', runId: 'run-1', workUnitId: 'verification-1', repoBindingId: 'repo-1' },
          image,
          cpus: 3,
          memory: 5,
          network: {
            allowed: expect.arrayContaining([
              'kitman.test',
              'github.com',
              'registry.npmjs.org',
              'mirror.example.test',
              'mise-versions.jdx.dev'
            ]),
            blocked: [{ host: 'nodejs.org', level: 'team' }]
          }
        }
      ])
      expect(specs).not.toMatchObject([{ network: { allowed: expect.arrayContaining(['nodejs.org']) } }])
      expect(yield* here.engine.list({})).toEqual([])
      expect(here.removed).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("may not reach the model's hosts, which an agent Step in one may", () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const reached: string[] = []

      const recording: EngineValue = {
        ...here.engine,
        create: spec => {
          reached.push(...(spec.network?.allowed ?? []))

          return here.engine.create(spec)
        }
      }

      yield* verifying({ sandbox: inVm(recording) }, checkedWork(yield* checkedOrigin(none), [passing]))

      expect(reached).toContain('registry.npmjs.org')
      const everyModelHost = modelHosts(HarnessAdapters.map(({ id }) => id))
      expect(reached.filter(host => everyModelHost.includes(host))).toEqual([])

      for (const harness of HarnessAdapters) {
        const providerHosts = harnessNetworkHosts(harness)

        const agent = environmentNetworkHosts({
          apiUrl: 'https://kitman.test',
          repoBindingHost: 'github.com',
          providerHosts
        })

        expect(providerHosts).not.toEqual([])
        expect(agent).toEqual(expect.arrayContaining([...providerHosts, 'registry.npmjs.org', 'kitman.test']))
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('of a repository with private hosts', () => {
    const listing = (...hosts: readonly string[]) => ({
      'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({ network: ${encodeUnknownJsonStringSync(['plain.example.test', ...hosts.map(host => ({ host, private: true }))])} })
`
    })

    /** What the Environment of a Verification at `baseline` may reach. */
    const networkOf = Effect.fnUntraced(function* (
      files: Parameters<typeof checkedOrigin>[0],
      overrides: Partial<VerificationWorkUnit> = {}
    ) {
      const here = yield* engineRunningHere()
      const networks: EnvironmentNetwork[] = []

      const engine: EngineValue = {
        ...here.engine,
        create: spec => {
          if (spec.network !== undefined) networks.push(spec.network)

          return here.engine.create(spec)
        }
      }

      yield* verifying(
        { sandbox: inVm(engine), resolveChecks: ({ checks }) => Effect.succeed({ checks }) },
        { ...checkedWork(yield* checkedOrigin(files), [sandboxed]), ...overrides }
      )

      return networks
    })

    it.live('may reach those, beside its plain hosts', () =>
      Effect.gen(function* () {
        const blocked = [{ host: 'db.internal', level: 'team' }] as const
        const main = listing('DB.internal', '10.0.0.4:5432')

        expect(yield* networkOf({ main, feature: {} }, { blockedHosts: blocked })).toEqual([
          {
            allowed: expect.arrayContaining(['plain.example.test']),
            privateHosts: ['db.internal', '10.0.0.4:5432'],
            blocked
          }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('may reach only those the default branch lists too, whatever base the Run was given', () =>
      Effect.gen(function* () {
        const feature = listing('10.0.0.4:5432', '10.0.0.5:5432')

        expect(
          yield* networkOf({ main: listing('10.0.0.4:5432', '10.0.0.6:5432'), feature }, { baseline: 'origin/feature' })
        ).toMatchObject([{ privateHosts: ['10.0.0.4:5432'] }])

        const [unlisted] = yield* networkOf({ main: {}, feature }, { baseline: 'origin/feature' })

        expect(unlisted?.allowed).toContain('plain.example.test')
        expect(unlisted).not.toHaveProperty('privateHosts')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('leave them to no other repository, nor to a change that lists them itself', () =>
      Effect.gen(function* () {
        for (const files of [none, { main: {}, feature: listing('10.0.0.4:5432') }]) {
          const [network] = yield* networkOf(files)

          expect(network?.allowed).toContain('github.com')
          expect(network).not.toHaveProperty('privateHosts')
        }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  it.live('have a clean repository with the commits they need and nothing of another Run', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine) },
        {
          ...checkedWork(repository, [
            {
              name: 'status',
              command: 'git status --porcelain; git remote get-url origin; git rev-parse HEAD origin/HEAD'
            },
            { name: 'base', command: 'git log --format=%s "$KITMAN_BASE_REVISION"..HEAD' },
            { name: 'other', command: `git cat-file -e ${repository.other}` },
            { name: 'refs', command: 'git for-each-ref --format="%(refname)"' }
          ])
        }
      )

      expect(outcome.evidence?.head.checks).toMatchObject([
        { outputTail: `${repository.url}\n${repository.feature}\n${repository.main}\n` },
        { outputTail: 'feature\n' },
        { status: 'failed' },
        { outputTail: 'refs/remotes/origin/HEAD\nrefs/remotes/origin/main\n' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('ask the baseline only of the files of the tests a passing check skipped', () =>
    Effect.gen(function* () {
      const file = "it's.test.ts"
      const repository = yield* checkedOrigin({ main: { [file]: 'reads', 'other.test.ts': '' }, feature: {} })
      const here = yield* engineRunningHere()

      const junit = (body: string) =>
        `echo '<testcase file="it&apos;s.test.ts" name="reads">${body}</testcase>' > "$KITMAN_RUN_FILES_DIR/junit.xml"`

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine) },
        checkedWork(repository, [
          {
            name: 'test',
            command: `if test "$(git rev-parse HEAD)" = ${repository.feature}; then ${junit('<skipped/>')}; else ${junit('')}; git status --porcelain; git diff --name-only "$KITMAN_BASE_REVISION" HEAD; fi`,
            fullCommand: 'echo whole'
          }
        ])
      )

      expect(outcome.failureSummary).toBeUndefined()
      expect(outcome.evidence?.baseline?.checks).toMatchObject([{ status: 'passed', outputTail: `${file}\n` }])
      expect(outcome.evidence?.head.checks[0]?.tests?.skipsSince?.skippedSinceBaseline).toEqual([`${file} > reads`])

      const untold = yield* verifying(
        { sandbox: inVm(here.engine) },
        checkedWork(repository, [
          {
            name: 'test',
            command: `if test "$(git rev-parse HEAD)" = ${repository.feature}; then ${junit('<skipped/>')}; fi`,
            fullCommand: 'git rev-parse HEAD'
          }
        ])
      )

      expect(untold.evidence?.baseline?.checks).toMatchObject([
        { command: 'git rev-parse HEAD', outputTail: `${untold.evidence?.baseline?.revision}\n` }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('have the Git LFS objects the Runner fetched for their commits', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()
      const object = lfsObject

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine) },
        checkedWork(repository, [
          { name: 'large', command: `cat .git/${object} && ! test -L .git/${object} && find .git/lfs -type f | wc -l` }
        ])
      ).pipe(withLfsObject)

      expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'large1\n' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("install the tools version files name, then run the repository's setup, by name in each checkout", () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: {}, feature: { 'app/.tool-versions': 'jq 1.8.2' } })
      const here = yield* engineRunningHere()
      yield* verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, [passing, inApp]))

      expect((yield* here.installed).trim()).toBe('installed jq 1.8.2')
      expect(here.memory.ran.flatMap(({ name }) => (name === undefined ? [] : [name]))).toEqual([
        '@setup',
        'test',
        'version',
        '@setup',
        'test',
        'version'
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fail the Verification, naming the command, when setup fails', () =>
    Effect.gen(function* () {
      const devcontainer = encodeUnknownJsonStringSync({
        onCreateCommand: 'true',
        postCreateCommand: 'echo broken; exit 9'
      })

      const repository = yield* checkedOrigin({
        main: {},
        feature: { '.devcontainer/devcontainer.json': devcontainer }
      })

      const here = yield* engineRunningHere()

      expect(yield* verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, [passing]))).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/`echo broken; exit 9` failed.*broken/su)
      })
      expect(here.removed).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are read for their tests, and stop what they leave running', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()
      const report = '<testsuites><testsuite name="s"><testcase classname="s" name="works"/></testsuite></testsuites>'

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine) },
        checkedWork(repository, [
          {
            name: 'reports',
            command: `echo '${report}' >"$KITMAN_RUN_FILES_DIR/junit.xml"; ln -s /etc/passwd "$KITMAN_RUN_FILES_DIR/a.txt"
setsid sleep 300 >/dev/null 2>&1 & echo $! >/tmp/${repository.feature}`
          },
          { name: 'after', command: `p=$(cat /tmp/${repository.feature}); rm /tmp/${repository.feature}; ! kill -0 $p` }
        ])
      )

      expect(outcome.evidence?.head.checks).toMatchObject([
        { status: 'passed', tests: { ranDigests: [expect.any(String)] } },
        { status: 'passed' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keep their results when a check does away with the directory for its files', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine) },
        checkedWork(repository, [
          { name: 'removes', command: 'rm -rf "$KITMAN_RUN_FILES_DIR"; echo removed' },
          { name: 'removes-all', command: 'rm -rf "${KITMAN_RUN_FILES_DIR%/files}"; exit 4' },
          { name: 'closes', command: 'chmod 000 "$KITMAN_RUN_FILES_DIR"' },
          { name: 'replaces', command: 'rm -rf "$KITMAN_RUN_FILES_DIR"; echo a >"$KITMAN_RUN_FILES_DIR"' },
          { name: 'blocks', command: 'mkdir "${KITMAN_RUN_FILES_DIR%/files}/listed"' },
          passing
        ])
      )

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'removes', status: 'passed', outputTail: 'removed\n' },
        { name: 'removes-all', status: 'failed', exitCode: 4 },
        { name: 'closes', status: 'passed' },
        { name: 'replaces', status: 'passed' },
        { name: 'blocks', status: 'passed' },
        { name: 'test', status: 'passed' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are set up again when a Bun install left a dependency unlinked', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: {}, feature: unlinkedWorkspace(unlinkOnce) })
      const here = yield* engineRunningHere()
      const outcome = yield* verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, [resolvesKit]))

      expect(outcome.failureSummary).toBeUndefined()
      expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'resolves', status: 'passed' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fail the Verification, naming the dependency, when installing again leaves it unlinked', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: {}, feature: unlinkedWorkspace(unlinkAlways) })
      const here = yield* engineRunningHere()
      const outcome = yield* verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, [resolvesKit]))

      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(
          /`bun install --frozen-lockfile --force` failed.*utils cannot resolve kit/su
        )
      })
      expect(outcome.evidence).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fail the Verification when bun.lock cannot be read after the install', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: {}, feature: unlinkedWorkspace('echo broken >bun.lock') })
      const here = yield* engineRunningHere()

      expect(yield* verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, [resolvesKit]))).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/`reading bun.lock` failed.*bun.lock is not valid JSONC/su)
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('time out as anywhere else', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine), checkTimeout: '1 second' },
        checkedWork(repository, [{ name: 'slow', command: 'sleep 60' }, passing])
      )

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'slow', status: 'failed', outputTail: 'Timed out' },
        { name: 'test', status: 'passed' }
      ])
      expect(outcome.evidence?.head.checks[0]).not.toHaveProperty('exitCode')
      expect(here.removed).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('stall when they neither print nor use the processor', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()

      const stalled = yield* Effect.flip(
        verifying(
          { sandbox: inVm(here.engine), checkHistory: makeCheckHistory({ floor: '2 seconds' }) },
          checkedWork(repository, [
            { name: 'busy', command: 'timeout 4 sh -c "while :; do :; done" || :' },
            { name: 'quiet', command: 'sleep 60' }
          ])
        )
      )

      expect(stalled).toBeInstanceOf(CheckStalled)
      expect(stalled).toMatchObject({ check: 'quiet' })
      expect(here.removed).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are lost, and none fails, when their Environment ends under them', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()
      const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const verification = checkedWork(repository, [{ name: 'slow', command: 'sleep 60' }])

      const verifyingIt = yield* Effect.forkChild(
        Effect.flip(verifying({ sandbox: inVm(here.engine, undefined, { environments }) }, verification))
      )

      while (!here.memory.ran.some(({ name }) => name === 'slow')) yield* Effect.sleep('20 millis')
      yield* here.memory.kill('environment-1', 'out_of_memory')

      expect(yield* Fiber.join(verifyingIt)).toEqual(
        new CheckEnvironmentLost({ reason: 'Environment environment-1 is gone' })
      )
      expect(yield* here.engine.list({})).toEqual([])
      expect(yield* reportedBy(environments)).toEqual([
        {
          environment: 'environment-1',
          workUnitId: verification.id,
          backend: 'vm',
          end: 'lost',
          loss: 'out_of_memory'
        }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  for (const { returns, when } of [
    { returns: false, when: 'stays down' },
    { returns: true, when: 'is back before they end' }
  ])
    it.live(`are lost, and none fails, when Egress stops under one that then fails and ${when}`, () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        let stop: Effect.Effect<void> = Effect.void

        const here = yield* engineRunningHere({
          before: ({ name }) => Effect.suspend(() => (name === 'downloads' ? stop : Effect.void))
        })

        const { stopEgress, startEgress } = here.memory
        stop = returns ? Effect.andThen(stopEgress, startEgress) : stopEgress

        const checks = [passing, { name: 'downloads', command: 'echo refused; exit 7' }]
        const lost = yield* Effect.flip(verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, checks)))

        expect(lost).toBeInstanceOf(CheckEnvironmentLost)
        expect(String(lost)).toContain('Egress stopped')
        expect(yield* here.engine.list({})).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  it.live('keep the results of checks that pass while Egress is down', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      let stop: Effect.Effect<void> = Effect.void

      const here = yield* engineRunningHere({
        before: ({ name }) => Effect.suspend(() => (name === 'test' ? stop : Effect.void))
      })

      stop = here.memory.stopEgress
      const outcome = yield* verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, [passing]))

      expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'test', status: 'passed' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are lost when no Environment starts, which leaves none behind', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()

      const engine: EngineValue = {
        ...here.engine,
        start: environment => Effect.andThen(here.memory.kill(environment), here.engine.pause(environment))
      }

      expect(
        yield* Effect.flip(verifying({ sandbox: inVm(engine) }, checkedWork(repository, [passing])))
      ).toBeInstanceOf(CheckEnvironmentLost)
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leave no Environment when they are cancelled', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()

      const running = yield* Effect.forkChild(
        verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, [{ name: 'slow', command: 'sleep 60' }]))
      )

      while (!here.memory.ran.some(({ name }) => name === 'slow')) yield* Effect.sleep('20 millis')
      yield* Fiber.interrupt(running)

      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('make no Environment when Kitman has the evidence already', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()

      yield* verifying(
        {
          sandbox: inVm(here.engine),
          known: (_work, trees) => Effect.succeed(trees.map(tree => ({ tree, name: 'test', command: passing.command })))
        },
        checkedWork(repository, [passing])
      )

      expect(here.memory.ran).toEqual([])
      expect(here.removed).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("run as the base branch declares them, whatever the head's own definitions say", () =>
    Effect.gen(function* () {
      const config = (command: string) =>
        `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ checks: { greet: '${command}' } })\n`

      const repository = yield* checkedOrigin({
        main: { 'kitman.config.ts': config('printf base') },
        feature: { 'kitman.config.ts': config('printf head') }
      })

      const here = yield* engineRunningHere()

      const outcome = yield* verifying(
        {
          sandbox: inVm(here.engine),
          resolveChecks: (_work, profile) => Effect.succeed<ResolvedChecks>({ checks: profile?.checks ?? [] })
        },
        checkedWork(repository, [])
      )

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'greet', command: 'printf base', status: 'passed', outputTail: 'base' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('whose Runner stops', () => {
    const gated = (gate: string) => ({
      name: 'gated',
      command: `echo begun; while [ ! -e ${gate} ]; do sleep 0.05; done; echo done >&2`
    })

    const underWay = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const here = yield* engineRunningHere()
      const gate = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-gate-' })}/open`
      const names = () => here.memory.ran.flatMap(({ name }) => (name === undefined ? [] : [name]))

      return {
        here,
        gated: gated(gate),
        open: fs.writeFileString(gate, ''),
        names,
        /** Verifies until the check `name` runs, then stops as a Runner does. */
        stoppedDuring: (name: string, verification: VerificationWorkUnit, options: Options = {}) =>
          Effect.gen(function* () {
            const environments = makeCheckEnvironments({
              engine: here.engine,
              runnerId: 'runner-1',
              noteKey: 'note-key'
            })

            const running = yield* Effect.forkChild(
              verifying({ sandbox: inVm(here.engine, undefined, { environments }), ...options }, verification)
            )

            yield* Effect.sleep('20 millis').pipe(
              Effect.repeat({ while: () => !names().includes(name) }),
              Effect.raceFirst(Effect.andThen(Fiber.join(running), Effect.die(`${name} never ran`)))
            )
            yield* environments.leave(verification.id)
            yield* Fiber.interrupt(running)

            return yield* reportedBy(environments)
          }),
        again: (verification: VerificationWorkUnit, options: Options = {}) =>
          verifying({ sandbox: inVm(here.engine), ...options }, verification)
      }
    })

    it.live('are followed from the start of their output, none run twice', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const report = '<testsuites><testsuite name="s"><testcase classname="s" name="works"/></testsuite></testsuites>'
        const reports = { name: 'reports', command: `echo '${report}' >"$KITMAN_RUN_FILES_DIR/junit.xml"` }
        const verification = checkedWork(repository, [reports, check, failing])
        yield* stoppedDuring('gated', verification)

        expect(yield* here.engine.list({})).toMatchObject([{ id: 'environment-1', state: 'running' }])

        const carriedOn = yield* Effect.forkChild(again(verification))
        yield* Effect.sleep('1 second')
        yield* open
        const outcome = yield* Fiber.join(carriedOn)

        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'reports', status: 'passed', tests: { ranDigests: [expect.any(String)] } },
          { name: 'gated', status: 'passed', exitCode: 0, outputTail: 'begun\ndone\n' },
          { name: 'lint', status: 'failed', exitCode: 3, outputTail: 'new\n' }
        ])
        expect(outcome.evidence?.head.checks[1]?.durationMs).toBeGreaterThan(500)
        expect(names()).toEqual(['@setup', 'reports', 'gated', 'lint', '@setup', 'reports', 'gated', 'lint'])
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are not reported lost when another attempt adopts their Environment', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })

        expect(yield* stoppedDuring('gated', verification)).toEqual([])
        yield* open
        yield* again(verification, { sandbox: inVm(here.engine, undefined, { environments }) })

        expect(yield* reportedBy(environments)).toEqual([
          { environment: 'environment-1', workUnitId: verification.id, backend: 'vm', carriedOn: true, end: 'ended' }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('count when they finished while no Runner followed them', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* open
        const ended = Effect.map(here.engine.noted('environment-1'), noted => noted.at(-1)?.exit !== undefined)

        while (!(yield* ended)) yield* Effect.sleep('20 millis')
        yield* Effect.sleep('2 seconds')

        // Longer ago than a check may run.
        const outcome = yield* again(verification, { checkTimeout: '2 seconds' })

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'begun\ndone\n' }])
        expect(outcome.evidence?.head.checks[0]?.durationMs).toBeLessThan(2000)
        expect(names()).toEqual(['@setup', 'gated', '@setup', 'gated'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('carry on from their setup', () =>
      Effect.gen(function* () {
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay

        const repository = yield* checkedOrigin({
          main: {},
          feature: {
            '.devcontainer/devcontainer.json': encodeUnknownJsonStringSync({
              postCreateCommand: `echo set up >>set-up; ${check.command}`
            })
          }
        })

        const verification = checkedWork(repository, [{ name: 'shows', command: 'cat set-up' }])
        yield* stoppedDuring('@setup', verification)
        yield* open

        expect((yield* again(verification)).evidence?.head.checks).toMatchObject([{ outputTail: 'set up\n' }])
        expect(names().slice(0, 2)).toEqual(['@setup', 'shows'])
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('stay timed out', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [{ name: 'slow', command: 'echo slow; sleep 60' }, check])
        yield* stoppedDuring('gated', verification, { checkTimeout: '3 seconds' })
        yield* open

        expect((yield* again(verification, { checkTimeout: '3 seconds' })).evidence?.head.checks).toMatchObject([
          { name: 'slow', status: 'failed', outputTail: 'Timed out' },
          { name: 'gated', status: 'passed' }
        ])
        expect(names().slice(0, 4)).toEqual(['@setup', 'slow', 'gated', '@setup'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('keep the commits they began with when the target branch moves', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* runCommand('git', ['-C', repository.url, 'update-ref', 'refs/heads/main', repository.other])
        yield* open

        expect((yield* again(verification)).evidence?.baseline?.revision).toBe(repository.main)
        expect(names()).toEqual(['@setup', 'gated', '@setup', 'gated'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('carry on once an Engine that was away answers', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, again } = yield* underWay
        const verification = checkedWork(repository, [check])

        const away: EngineValue = {
          ...here.engine,
          follow: command =>
            names().includes('gated')
              ? Stream.fail(new EngineUnavailable({ reason: 'it restarts' }))
              : here.engine.follow(command)
        }

        const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })
        const end = { environment: 'environment-1', workUnitId: verification.id, backend: 'vm' }

        expect(
          yield* Effect.flip(verifying({ sandbox: inVm(away, undefined, { environments }) }, verification))
        ).toBeInstanceOf(CheckEnvironmentLost)
        expect(here.removed).toEqual([])
        expect(yield* reportedBy(environments)).toEqual([{ ...end, end: 'lost', loss: 'engine' }])
        yield* open

        expect(
          (yield* again(verification, { sandbox: inVm(here.engine, undefined, { environments }) })).evidence?.head
            .checks
        ).toMatchObject([{ outputTail: 'begun\ndone\n' }])
        expect(yield* reportedBy(environments)).toEqual([{ ...end, carriedOn: true, end: 'ended' }])
        expect(names()).toEqual(['@setup', 'gated', '@setup', 'gated'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('run anew from where Kitman asks for something else', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, names, stoppedDuring, again } = yield* underWay
        yield* stoppedDuring('gated', checkedWork(repository, [passing, check]))
        const left = yield* here.engine.noted('environment-1')

        expect((yield* again(checkedWork(repository, [passing, failing]))).evidence?.head.checks).toMatchObject([
          { name: 'test', outputTail: 'ok\nagain\n' },
          { name: 'lint', status: 'failed', exitCode: 3 }
        ])
        expect(left.at(-1)?.exit).toBeUndefined()
        expect(names().slice(0, 4)).toEqual(['@setup', 'test', 'gated', 'lint'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('have timed out when they ran for longer than they may while no Runner followed them', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* Effect.sleep('2500 millis')
        yield* open
        const ended = Effect.map(here.engine.noted('environment-1'), noted => noted.at(-1)?.exit !== undefined)

        while (!(yield* ended)) yield* Effect.sleep('20 millis')

        expect((yield* again(verification, { checkTimeout: '2 seconds' })).evidence?.head.checks).toMatchObject([
          { name: 'gated', status: 'failed', outputTail: 'Timed out' }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are lost, and none fails, when Egress restarted under one that failed while no Runner followed it', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [{ ...check, command: `${check.command}; exit 7` }])
        yield* stoppedDuring('gated', verification)
        yield* here.memory.stopEgress
        yield* here.memory.startEgress
        yield* open

        expect(yield* Effect.flip(again(verification))).toEqual(
          new CheckEnvironmentLost({ reason: 'its Egress stopped while it ran, and it failed' })
        )
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('keep a failure from before Egress restarted under a later one', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [failing, check])
        yield* stoppedDuring('gated', verification)
        yield* here.memory.stopEgress
        yield* here.memory.startEgress
        yield* open

        expect((yield* again(verification)).evidence?.head.checks).toMatchObject([
          { name: 'lint', status: 'failed', exitCode: 3 },
          { name: 'gated', status: 'passed' }
        ])
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('start over when a check wrote among the notes of what ran', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        const [opened] = yield* here.engine.noted('environment-1')
        const forged = opened?.note.replaceAll(repository.feature, repository.other) ?? ''
        expect(forged).toContain(repository.other)
        yield* here.engine.run('environment-1', { command: ['true'], note: forged })
        yield* open

        expect((yield* again(verification)).evidence?.head.revision).toBe(repository.feature)
        expect(names()).toHaveLength(6)
        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('start over when the note of a step is gone', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* open

        const without: EngineValue = {
          ...here.engine,
          noted: environment => Effect.map(here.engine.noted(environment), noted => noted.toSpliced(1, 1))
        }

        expect((yield* again(verification, { sandbox: inVm(without) })).evidence?.head.checks).toMatchObject([
          { status: 'passed' }
        ])
        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live.each([
      ['image', { sandbox: { image: EnvironmentImage.make(`registry.test/environment@sha256:${'1'.repeat(64)}`) } }],
      ['size', { budget }]
    ] as const)('start over when their Environment would now have another %s', ([, changed]) =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* open

        yield* again(verification, {
          ...changed,
          sandbox: { ...inVm(here.engine), ...('sandbox' in changed ? changed.sandbox : undefined) }
        })

        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    const onPostgres = { name: 'database', command: 'printf %s "$POSTGRES_URL"' }

    const withPostgres = {
      main: {
        'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database'] }] }
})
`
      },
      feature: {}
    }

    const postgresStarts = (calls: readonly string[]) => calls.filter(call => call.startsWith('run ')).length

    it.live('keep their Postgres', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(withPostgres)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const slow = { ...onPostgres, command: `${check.command}; ${onPostgres.command}` }
        const checks = [slow, { ...onPostgres, name: 'after' }]
        const options = { resolveChecks: () => Effect.succeed({ checks }) }
        const verification = checkedWork(repository, [])
        yield* stoppedDuring('database', verification, options)
        const left = yield* here.dockerCalls
        expect(postgresStarts(left)).toBe(1)
        expect(left.some(call => call.startsWith('rm '))).toBe(false)
        yield* open

        const outcome = yield* again(verification, options)

        expect(outcome.evidence?.head.checks).toMatchObject([
          { status: 'passed', outputTail: expect.stringMatching(/@127\.0\.0\.1:40001\/kitman$/u) },
          { status: 'passed' }
        ])
        expect(outcome.evidence?.baseline?.checks[0]?.outputTail).toContain(':40002/')
        expect(names().filter(name => name === 'database')).toHaveLength(2)
        const calls = yield* here.dockerCalls
        expect(postgresStarts(calls)).toBe(2)
        expect(calls.filter(call => call.startsWith('rm '))).toHaveLength(2)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are lost when one has to run on a Postgres that is gone', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(withPostgres)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay

        const resolving = (command: string) => ({
          resolveChecks: () => Effect.succeed({ checks: [{ name: 'database', command }] })
        })

        const verification = checkedWork(repository, [])
        yield* stoppedDuring('database', verification, resolving(check.command))
        yield* here.forgetContainers
        yield* open

        expect(yield* Effect.flip(again(verification, resolving(onPostgres.command)))).toEqual(
          new CheckEnvironmentLost({ reason: 'the Postgres of its checks is gone' })
        )
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live("leave the Environment's Docker as a pipeline check found it", () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const list = 'docker ps'

        const checks = [
          { name: 'keeps', command: 'docker create container kept' },
          {
            name: 'gated',
            command: `${list}; docker create container left; ${check.command}; exit 1`,
            pipeline: true
          }
        ]

        const verification = checkedWork(repository, checks)
        yield* stoppedDuring('gated', verification)
        yield* open
        const { evidence } = yield* again(verification)

        const pipelineOutput = (tree: NonNullable<typeof evidence>['head'] | undefined) =>
          tree?.checks.find(({ name }) => name === 'gated')?.outputTail

        expect(pipelineOutput(evidence?.head)).toBe('kept\nbegun\ndone\n')
        expect(pipelineOutput(evidence?.baseline)).not.toContain('left')
        const calls = yield* here.dockerCalls
        expect(calls.filter(call => call.startsWith('rm ')).every(call => call.endsWith(' left'))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('start over when they may now reach less', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* open
        yield* again({ ...verification, blockedHosts: [{ host: 'nodejs.org', level: 'team' }] })

        expect(names().slice(0, 4)).toEqual(['@setup', 'gated', '@setup', 'gated'])
        expect(names()).toHaveLength(6)
        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are held to the newest list of hosts when they are taken up', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = { ...checkedWork(repository, [check]), hosts: ['listed.example'] }
        yield* stoppedDuring('gated', verification)
        const madeWith = here.memory.spec('environment-1')?.network
        // As when a change was applied that Kitman took back while no Runner followed the list.
        yield* here.engine.setNetwork('environment-1', { allowed: ['since-removed.example'], blocked: [] })
        yield* open
        const applied: EnvironmentNetwork[] = []

        const engine: EngineValue = {
          ...here.engine,
          setNetwork: (environment, network) =>
            Effect.andThen(
              Effect.sync(() => applied.push(network)),
              here.engine.setNetwork(environment, network)
            )
        }

        yield* again(verification, { sandbox: inVm(engine) })

        expect(madeWith?.allowed).toContain('listed.example')
        expect(applied).toEqual([madeWith])
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('start over when their repository no longer lists a private host', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin({
          main: declaringCommands({}, [{ host: '10.0.0.4:5432', private: true }]),
          feature: {}
        })

        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const options: Options = { resolveChecks: ({ checks }) => Effect.succeed({ checks }) }
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification, options)
        yield* repository.git('checkout', '--quiet', 'main')
        yield* repository.git('rm', '--quiet', 'kitman.config.ts')
        yield* repository.git('commit', '--quiet', '-m', 'unlisted')
        yield* open
        yield* again(verification, options)

        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  describe('that need Postgres or Docker', () => {
    const onPostgres = { name: 'database', command: 'printf %s "$POSTGRES_URL"' }

    /** Verifies as a Runner whose own Docker no check may reach: each use of it is recorded, and fails. */
    const verifyingApart = Effect.fnUntraced(function* (options: Options, verification: VerificationWorkUnit) {
      const fs = yield* FileSystem.FileSystem
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-machine-' })
      yield* fs.writeFileString(`${bin}/docker`, `#!/bin/sh\necho "$*" >>"${bin}/used"\nexit 1\n`)
      yield* fs.chmod(`${bin}/docker`, 0o755)
      vi.stubEnv('PATH', `${bin}:${yield* Config.String('PATH')}`)

      const outcome = yield* Effect.result(
        verifying(
          {
            postgres: dockerCheckPostgres('runner-1', 'replica-1'),
            docker: dockerCheckDaemon({ runnerId: 'runner-1', replicaId: 'replica-1', image, registryImage: image }),
            ...options
          },
          verification
        )
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))

      return { outcome, machineDockerUsed: yield* fs.exists(`${bin}/used`) }
    })

    const resolving =
      (checks: VerificationWorkUnit['checks']): NonNullable<Options['resolveChecks']> =>
      () =>
        Effect.succeed({ checks })

    const withPostgres = {
      main: {
        'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database'] }] }
})
`
      },
      feature: {}
    }

    const completed = (outcome: Effect.Success<ReturnType<typeof verifyingApart>>['outcome']) =>
      Result.getOrThrow(outcome).evidence

    it.live("get a Postgres of each checkout's own from the Environment's Docker, and none of the machine's", () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()

        const { outcome, machineDockerUsed } = yield* verifyingApart(
          { sandbox: inVm(here.engine), resolveChecks: resolving([onPostgres, passing]) },
          checkedWork(yield* checkedOrigin(withPostgres), [])
        )

        const evidence = completed(outcome)
        const url = (port: number) => new RegExp(`^postgres://kitman:.*@127\\.0\\.0\\.1:${port}/kitman$`, 'u')
        expect(evidence?.head.checks).toMatchObject([{ outputTail: expect.stringMatching(url(40_001)) }, {}])
        expect(evidence?.baseline?.checks).toMatchObject([{ outputTail: expect.stringMatching(url(40_002)) }, {}])
        expect(machineDockerUsed).toBe(false)

        const calls = yield* here.dockerCalls
        const starts = calls.filter(call => /^(pull|run|rm) /u.test(call)).map(call => call.split(' ')[0])
        expect(starts).toEqual(['pull', 'run', 'rm', 'run', 'rm'])
        expect(calls.find(call => call.startsWith('pull '))).toContain(CheckPostgresImage)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('fail the Verification when their Postgres does not start, naming a registry that is not listed', () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()
        yield* here.refusePulls(refusal('registry-1.docker.io'))

        const { outcome, machineDockerUsed } = yield* verifyingApart(
          { sandbox: inVm(here.engine), resolveChecks: resolving([onPostgres]) },
          {
            ...checkedWork(yield* checkedOrigin(withPostgres), []),
            blockedHosts: [{ host: 'registry-1.docker.io', level: 'team' }]
          }
        )

        expect(Result.getOrThrow(outcome)).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringMatching(
            /^The checks need a Postgres, which this Runner could not start: docker pull failed.*Docker was refused registry-1\.docker\.io/su
          ),
          hostCause: 'docker'
        })
        expect(machineDockerUsed).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are lost, and none fails, when Egress stops under the pull of their Postgres', () =>
      Effect.gen(function* () {
        let stop: Effect.Effect<void> = Effect.void

        const here = yield* engineRunningHere({
          before: ({ command }) => Effect.suspend(() => (command[1] === 'pull' ? stop : Effect.void))
        })

        stop = here.memory.stopEgress
        yield* here.refusePulls(refusal('registry-1.docker.io'))

        const { outcome } = yield* verifyingApart(
          { sandbox: inVm(here.engine), resolveChecks: resolving([onPostgres]) },
          checkedWork(yield* checkedOrigin(withPostgres), [])
        )

        expect(outcome).toEqual(
          Result.fail(new CheckEnvironmentLost({ reason: 'its Egress stopped while it ran, and it failed' }))
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live("leave the Environment's Docker as a pipeline check found it, for the baseline's", () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()
        const kinds = ['container', 'network', 'volume', 'image']
        const make = (name: string) => kinds.map(kind => `docker create ${kind} ${name}`).join('; ')
        const list = 'docker ps; docker network ls; docker volume ls; docker image ls'

        const { outcome, machineDockerUsed } = yield* verifyingApart(
          {
            sandbox: inVm(here.engine),
            resolveChecks: resolving([
              { name: 'keeps', command: make('kept') },
              { name: 'pipeline', command: `${list}; ${make('left')}; exit 1`, pipeline: true }
            ])
          },
          checkedWork(yield* checkedOrigin(none), [])
        )

        const evidence = completed(outcome)

        const found = (tree: NonNullable<typeof evidence>['head'] | undefined) =>
          tree?.checks.find(({ name }) => name === 'pipeline')?.outputTail

        expect(found(evidence?.head)).toBe('kept\n'.repeat(4))
        expect(found(evidence?.baseline)).not.toContain('left')
        expect(machineDockerUsed).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are lost, and none fails, when that Docker does not answer in time', () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()

        const { outcome } = yield* verifyingApart(
          {
            sandbox: { ...inVm(here.engine), dockerReadyWithin: '1 second' },
            resolveChecks: resolving([
              { name: 'stops', command: 'docker stop' },
              { ...passing, pipeline: true }
            ])
          },
          checkedWork(yield* checkedOrigin(none), [])
        )

        expect(outcome).toEqual(
          Result.fail(
            new CheckEnvironmentLost({
              reason: 'its Docker did not answer within 1s: Cannot connect to the Docker daemon'
            })
          )
        )
        expect(here.removed).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('say which registry a pull was refused, unless it is listed or the check passes', () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()
        const pull = (host: string) => `echo '${refusal(host)}' >&2`

        const outcome = yield* verifying(
          { sandbox: inVm(here.engine) },
          checkedWork(yield* checkedOrigin(none), [
            { name: 'unlisted', command: `${pull('registry.example.test')}; exit 1` },
            { name: 'listed', command: `${pull('mirror.example.test')}; exit 1` },
            { name: 'passes', command: pull('registry.example.test') }
          ])
        )

        expect(outcome.evidence?.head.checks).toMatchObject([
          { outputTail: expect.stringMatching(/Docker was refused registry\.example\.test: .*`network`/u) },
          { outputTail: expect.not.stringContaining('Docker was refused') },
          { outputTail: expect.not.stringContaining('Docker was refused') }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  describe('what cannot run in one yet', () => {
    const named = { ...passing, secrets: ['API_TOKEN'] }

    it.live('runs where the Runner runs without vm, as a command and checks that name Secrets do', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const here = yield* engineRunningHere()

        const resolved: ResolvedChecks = {
          checks: [named, sandboxed],
          secretValues: { API_TOKEN: 'value' },
          secretDestinations: { API_TOKEN: { scope: 'team', hosts: ['api.example.test'], version: 'v1' } }
        }

        const checked = yield* verifying(
          { sandbox: inVm(here.engine), resolveChecks: () => Effect.succeed(resolved) },
          checkedWork(repository, [])
        )

        const commanded = yield* verifying(
          { sandbox: inVm(here.engine) },
          { ...checkedWork(repository, []), command: { run: 'missing' } }
        )

        expect(checked.evidence?.head.checks).toMatchObject([
          { status: 'passed' },
          { status: 'passed', outputTail: '' }
        ])
        expect(commanded.evidence?.commanded).toEqual({ status: 'missing' })
        expect(here.memory.ran).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('is refused on a shared Runner with no other sandbox, never run on its host', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const here = yield* engineRunningHere()

        const nothing: VerificationSandbox = {
          backend: undefined,
          apiUrl: 'https://kitman.test',
          runner: { workRoot: '/nowhere', bundleCache: '/nowhere', kitmanConfigDir: '/nowhere', authStore: '/nowhere' }
        }

        const sandbox = inVm(here.engine, nothing)

        expect(yield* verifying({ sandbox }, checkedWork(repository, [named]))).toMatchObject({
          status: 'failed',
          hostCause: 'sandbox'
        })
        expect((yield* verifying({ sandbox }, checkedWork(repository, [passing]))).status).toBe('completed')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })
})
