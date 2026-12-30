import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { environmentNetworkHosts, type ResolvedChecks, type VerificationWorkUnit } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { engineRunningHere, inVm, kitmanTestImage as image, verifying } from './check-engine.test-support'
import { CheckEnvironmentLost } from './check-environment'
import { budget, failing, none, passing, reportedBy, sandboxed } from './check-environment.test-support'
import { makeCheckEnvironments } from './check-environments'
import { CheckStalled, makeCheckHistory } from './check-stall'
import { checkedOrigin, checkedWork, checkedWorkId } from './checked-origin.test-support'
import { processAlive } from './detached-process.test-support'
import { HarnessAdapters, harnessNetworkHosts, modelHosts } from './harness-adapters'
import { lfsObject, withLfsObject } from './git-lfs.test-support'
import { type EngineValue, type EnvironmentNetwork } from './environment/engine'
import { budgetWithMemory } from './resource-budget'
import { runFileCapability } from './run-file-capability.test-support'
import { resolvesKit, unlinkAlways, unlinkedWorkspace, unlinkOnce } from './unlinked-workspace.test-support'

// The scripts are written for the GNU tools of an Environment, and read Linux's /proc.
describe.skipIf(process.platform !== 'linux')("a Verification's checks in an Environment", () => {
  const inApp = { name: 'version', command: 'cat VERSION', workingDirectory: 'app' }
  const nowhere = { name: 'gone', command: 'true', workingDirectory: 'no/such' }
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
          work: { kind: 'check', runId: 'run-1', workUnitId: checkedWorkId, repoBindingId: 'repo-1' },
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

  it.live('have an Environment with the memory given for one, not that of work on the host', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const memory: number[] = []

      const recording: EngineValue = {
        ...here.engine,
        create: spec => {
          memory.push(spec.memory)

          return here.engine.create(spec)
        }
      }

      const outcome = yield* verifying(
        { sandbox: inVm(recording), budget, environmentBudget: budgetWithMemory(budget, 8 * 1024 ** 3) },
        checkedWork(yield* checkedOrigin(none), [{ name: 'heap', command: 'echo "$NODE_OPTIONS"' }])
      )

      expect(memory).toEqual([8])
      expect(outcome.evidence?.head.checks).toMatchObject([{ outputTail: '--max-old-space-size=5222\n' }])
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

      const repository = yield* checkedOrigin({
        main: { [file]: 'reads', 'other.test.ts': '' },
        feature: { 'feature.txt': '' }
      })

      const here = yield* engineRunningHere()

      const junit = (body: string) =>
        `echo '<testcase file="it&apos;s.test.ts" name="reads">${body}</testcase>' > "$KITMAN_RUN_FILES_DIR/junit.xml"`

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine) },
        checkedWork(repository, [
          {
            name: 'test',
            command: `if test -f feature.txt; then ${junit('<skipped/>')}; else ${junit('')}; git status --porcelain; git diff --name-only "$KITMAN_BASE_REVISION" HEAD; fi`,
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
            command: `if test -f feature.txt; then ${junit('<skipped/>')}; fi`,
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
          {
            name: 'after',
            // A stopped process stays a zombie until its parent reaps it, which a busy machine delays.
            command: `p=$(cat /tmp/${repository.feature}); rm /tmp/${repository.feature}
case $(sed 's/^.*) //' "/proc/$p/stat" 2>/dev/null) in '' | [ZX]*) ;; *) exit 1 ;; esac`
          }
        ])
      )

      expect(outcome.evidence?.head.checks).toMatchObject([
        { status: 'passed', tests: { ranDigests: [expect.any(String)] } },
        { status: 'passed' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  // Linux shows no environment while a process starts a program, and its many arguments make each start last longer.
  it.live(
    'stop what they leave running while it starts another program',
    () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const here = yield* engineRunningHere()

        const leaving = Array.from({ length: 20 }, (_, index) => ({
          name: `leaves-${index}`,
          command: `set -- $(yes | head -n 100000)
setsid ${'/usr/bin/env '.repeat(80)} /bin/sh -c 'exec /bin/sleep 300' "$@" >/dev/null 2>&1 & echo $!`
        }))

        const outcome = yield* verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, leaving))
        const checks = outcome.evidence?.head.checks ?? []
        const left = checks.map(({ outputTail }) => Number(outputTail))

        expect(checks.map(({ status }) => status)).toEqual(leaving.map(() => 'passed'))
        expect(left.every(pid => Number.isInteger(pid) && pid > 0)).toBe(true)
        expect(left.filter(processAlive)).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000
  )

  it.live('let what they leave running finish its cleanup when stopped', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()
      const cleaned = `/tmp/${repository.feature}-cleaned`
      const ready = `/tmp/${repository.feature}-ready`

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine) },
        checkedWork(repository, [
          {
            name: 'leaves',
            command: `setsid sh -c 'trap "sh -c \\"sleep 1; echo cleaned >${cleaned}\\"; exit" TERM
: >${ready}
while :; do sleep 0.1; done' >/dev/null 2>&1 &
until [ -e ${ready} ]; do sleep 0.1; done`
          },
          { name: 'after', command: `rm ${ready}; cat ${cleaned} && rm ${cleaned}` }
        ])
      )

      expect(outcome.evidence?.head.checks.map(({ status, outputTail }) => [status, outputTail?.trim()])).toEqual([
        ['passed', ''],
        ['passed', 'cleaned']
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
        checkedWork(repository, [{ name: 'slow', command: 'echo started; sleep 60' }, passing])
      )

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'slow', status: 'failed', outputTail: 'started\nTimed out' },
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

  const ranOut = (check: string) => ({
    status: 'failed',
    failureSummary: `Check "${check}" ran out of memory with 5 GiB`,
    outOfMemory: { work: { kind: 'check', check }, memoryMib: 5 * 1024 }
  })

  it.live('end as out of memory, with no evidence, when one fails once its VM had no memory left', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere({ runsOutOfMemory: ({ name }) => name === 'lint' || name === 'test' })
      const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const verification = checkedWork(repository, [passing, failing])

      expect(
        yield* verifying({ sandbox: inVm(here.engine, undefined, { environments }), budget }, verification)
      ).toEqual(ranOut('lint'))
      expect(yield* here.engine.list({})).toEqual([])
      expect(yield* reportedBy(environments)).toMatchObject([{ workUnitId: verification.id, end: 'ended' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('end as out of memory when one waits in vain for a process the kernel ended', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere({ runsOutOfMemory: ({ name }) => name === 'slow' })

      expect(
        yield* verifying(
          { sandbox: inVm(here.engine), checkTimeout: '1 second', budget },
          checkedWork(repository, [{ name: 'slow', command: 'sleep 60' }])
        )
      ).toEqual(ranOut('slow'))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('end as out of memory when their setup, or one at the baseline, runs out', () =>
    Effect.gen(function* () {
      const failingSetup = { '.devcontainer/devcontainer.json': '{"postCreateCommand": "exit 9"}' }
      const inSetup = yield* engineRunningHere({ runsOutOfMemory: ({ name }) => name === '@setup' })

      expect(
        yield* verifying(
          { sandbox: inVm(inSetup.engine), budget },
          checkedWork(yield* checkedOrigin({ main: failingSetup, feature: {} }), [passing])
        )
      ).toEqual({
        status: 'failed',
        failureSummary: 'The setup ran out of memory with 5 GiB',
        outOfMemory: { work: { kind: 'setup' }, memoryMib: 5 * 1024 }
      })

      const atBaseline = yield* engineRunningHere({ runsOutOfMemory: ({ name }) => name === 'feature' })

      expect(
        yield* verifying(
          { sandbox: inVm(atBaseline.engine), budget },
          checkedWork(yield* checkedOrigin(none), [{ name: 'feature', command: 'cat feature.txt' }])
        )
      ).toEqual(ranOut('feature'))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('end as out of memory when the machine ends their VM for memory', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()
      const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const verification = checkedWork(repository, [{ name: 'slow', command: 'sleep 60' }])

      const verifyingIt = yield* Effect.forkChild(
        verifying({ sandbox: inVm(here.engine, undefined, { environments }), budget }, verification)
      )

      while (!here.memory.ran.some(({ name }) => name === 'slow')) yield* Effect.sleep('20 millis')
      yield* here.memory.kill('environment-1', 'out_of_memory')

      expect(yield* Fiber.join(verifyingIt)).toEqual(ranOut('slow'))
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

  it.live('are lost, and none fails, when their Environment ends under them', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const here = yield* engineRunningHere()

      const verifyingIt = yield* Effect.forkChild(
        Effect.flip(
          verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, [{ name: 'slow', command: 'sleep 60' }]))
        )
      )

      while (!here.memory.ran.some(({ name }) => name === 'slow')) yield* Effect.sleep('20 millis')
      yield* here.memory.kill('environment-1')

      expect(yield* Fiber.join(verifyingIt)).toEqual(
        new CheckEnvironmentLost({ reason: 'Environment environment-1 is gone' })
      )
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

  it.live('name each host they were refused once, in the output of the check that was refused it', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      let refuse: (host: string) => Effect.Effect<void> = () => Effect.void

      const here = yield* engineRunningHere({
        before: ({ name }) =>
          name === 'first' || name === 'second'
            ? Effect.suspend(() =>
                Effect.forEach(['same.example', 'same.example', `${name}.example`], host => refuse(host), {
                  discard: true
                })
              )
            : Effect.void
      })

      refuse = host => here.memory.refuseHost('environment-1', { host, reason: 'not_allowed' })

      const checks = [
        { name: 'first', command: 'echo one' },
        { name: 'quiet', command: 'echo nothing' },
        { name: 'second', command: 'echo two; exit 1' }
      ]

      const outcome = yield* verifying({ sandbox: inVm(here.engine) }, checkedWork(repository, checks))

      const refused = (host: string, other: string) =>
        `network_host_refused: Kitman refused the connection to ${host}: it is not on the list of hosts and ports this work may reach. A person can allow it in the Workspace's or the Team's settings. Refused for the same reason: ${other}.\n`

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'first', status: 'passed', outputTail: `one\n${refused('same.example', 'first.example')}` },
        { name: 'quiet', status: 'passed', outputTail: 'nothing\n' },
        { name: 'second', status: 'failed', outputTail: `two\n${refused('same.example', 'second.example')}` }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keep what a failed check printed last in its evidence, and every host it was refused in its log', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin(none)
      const hosts = Array.from({ length: 100 }, (_, nth) => `telemetry-${nth}.example`)
      const reasons = ['not_allowed', 'blocked_by_workspace', 'blocked_by_team', 'private_address'] as const
      const { runFiles, storage, body } = runFileCapability()
      let refuseAll: Effect.Effect<void> = Effect.void

      const here = yield* engineRunningHere({
        before: ({ name }) => Effect.suspend(() => (name === 'fails' ? refuseAll : Effect.void))
      })

      refuseAll = Effect.forEach(
        hosts,
        (host, nth) => here.memory.refuseHost('environment-1', { host, reason: reasons[nth % 4] ?? 'not_allowed' }),
        { discard: true }
      )

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine), runFiles: { client: runFiles, storage } },
        checkedWork(repository, [{ name: 'fails', command: "printf 'why it failed %.0s' $(seq 100); exit 1" }])
      )

      const [check] = outcome.evidence?.head.checks ?? []
      expect(check?.outputTail?.match(/why it failed/gu)?.length).toBeGreaterThan(90)
      expect(check?.outputTail?.match(/^network_host_refused: /gmu)).toHaveLength(4)

      const logged = body('fails.log')

      for (const host of hosts)
        expect(logged).toContain(`network_host_refused: Kitman refused the connection to ${host}: `)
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
})
