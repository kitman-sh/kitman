import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { checkedOrigin, declaringCommands, syncWork } from '@kitman/agent-runtime/checked-origin.test-support'
import { decodeJsonStringSync } from '@kitman/core/json'
import { resolvesKit, unlinkedWorkspace, unlinkOnce } from '@kitman/agent-runtime/unlinked-workspace.test-support'
import { verificationBudget } from '@kitman/agent-runtime/resource-budget'
import { autoComputeConcurrency, type WorkUnitOutcome } from '@kitman/core'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { checkedWork, verifications } from './environment-checks.test-support'
import { EgressUnderTest, dockerObstacle, realEngineTests, required } from './environments.test-support'

const ResearchedProject = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.String,
    commit: Schema.String,
    steps: Schema.Array(Schema.Struct({ step: Schema.String, command: Schema.String }))
  })
)

/** An origin of the project that stands for `type` in docs/research/environments/project-types.md, at its commit. */
const researchedProject = Effect.fnUntraced(function* (type: string) {
  const fs = yield* FileSystem.FileSystem
  const file = `${import.meta.dirname}/../../../docs/research/environments/project-types/${type}.json`

  const { repository, commit, steps } = yield* Schema.decodeEffect(ResearchedProject)(yield* fs.readFileString(file))
  const url = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-project-' })
  const git = (...args: readonly string[]) => runCommand('git', ['-C', url, ...args], { timeout: '5 minutes' })

  yield* git('init', '--quiet', '--initial-branch', 'main')
  yield* git('fetch', '--quiet', repository, commit)
  yield* git('reset', '--quiet', '--hard', 'FETCH_HEAD')

  return { url, feature: commit, steps }
})

/** The evidence of a Verification, with only whether each check took time. */
const untimed = ({ evidence }: Pick<WorkUnitOutcome, 'evidence'>) =>
  [evidence?.head, evidence?.baseline].map(tree => ({
    ...tree,
    checks: tree?.checks.map(({ durationMs, ...check }) => ({ ...check, timed: durationMs > 0 }))
  }))

const machineOf32Gib = { cores: 24, totalMemoryBytes: 32 * 1024 ** 3 }

/** What one Verification may use on such a machine with every setting on `auto`, for which a VM gets 5 GiB. */
const defaultBudget = verificationBudget({
  ...machineOf32Gib,
  computeConcurrency: autoComputeConcurrency(machineOf32Gib.cores, machineOf32Gib.totalMemoryBytes)
})

/** An origin with this checkout's last commit as `main`, and a `feature` that adds a file oxlint refuses. */
const kitmanOrigin = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const url = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-linted-' })

  const git = (...args: readonly string[]) =>
    runCommand('git', ['-C', url, '-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])

  const commit = (name: string, content: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(`${url}/${name}`, content)
      yield* git('add', name)
      yield* git('commit', '--quiet', '-m', name)
    })

  yield* git('init', '--quiet', '--initial-branch', 'main')
  yield* git('fetch', '--quiet', `${import.meta.dirname}/../../..`, 'HEAD')
  yield* git('reset', '--quiet', '--hard', 'FETCH_HEAD')
  yield* commit('.tool-versions', 'bun 1.5.0\n')
  yield* git('checkout', '--quiet', '-b', 'feature')
  yield* commit('packages/core/src/planted.ts', 'export const planted = (given: unknown) => given\n')

  return { url, feature: (yield* git('rev-parse', 'HEAD')).trim() }
})

const changesFiles = 'echo 2 >app/VERSION; echo added >added.txt; rm feature.txt'

const threeChanged = ['A\tadded.txt', 'M\tapp/VERSION', 'D\tfeature.txt']

realEngineTests(it => {
  it.effect(
    "runs a Verification's checks in an Environment of their own with the evidence srt gives them, and measures its setup and each check",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, sizes, left } = yield* verifications

        const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
          { name: 'passes', command: 'cat app/VERSION' },
          { name: 'fails', command: 'echo broken >&2; exit 3' }
        ])

        const inVm = yield* verify(work)
        const inSrt = yield* verify(work, { in: 'srt' })

        expect(inVm.evidence?.head.checks).toMatchObject([
          { name: 'passes', status: 'passed', exitCode: 0 },
          { name: 'fails', status: 'failed', exitCode: 3, outputTail: 'broken\n' }
        ])
        expect(untimed(inVm)).toEqual(untimed(inSrt))
        expect(yield* left).toEqual([])

        yield* Effect.sync(() => sizes.length).pipe(
          Effect.repeat({ until: count => count === 6, schedule: Schedule.spaced('100 millis') }),
          Effect.timeout('20 seconds')
        )

        const sized = [{ kind: 'setup' }, { kind: 'check', check: 'passes' }, { kind: 'check', check: 'fails' }]
        expect(sizes.map(size => size.work)).toEqual([...sized, ...sized])

        for (const size of sizes) expect(size).toMatchObject({ workUnitId: work.id, repoBindingId: 'repo-1' })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  // It installs Kitman's dependencies four times, which takes minutes, so only `test:environments` runs it.
  if (required)
    it.effect(
      "lints Kitman's own repository with oxlint in an Environment of the default size, with the result srt gives",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify } = yield* verifications
          const origin = yield* kitmanOrigin

          const work = {
            ...checkedWork(origin, [{ name: 'lint', command: 'bun run lint:code' }]),
            // Another suite on this machine stops the processes of a Work Unit with the id it shares.
            id: `lint-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
          }

          const options = { budget: defaultBudget, resolveChecks: () => Effect.succeed({ checks: work.checks }) }
          const inVm = yield* verify(work, options)

          expect(inVm.failureSummary).toBeUndefined()
          expect(inVm.evidence).toMatchObject({
            head: {
              checks: [
                {
                  status: 'failed',
                  exitCode: 1,
                  outputTail: expect.stringContaining('packages/core/src/planted.ts:1:')
                }
              ]
            },
            baseline: { checks: [{ status: 'passed', exitCode: 0 }] }
          })
          expect(untimed(inVm)).toEqual(untimed(yield* verify(work, { ...options, in: 'srt' })))
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 1_200_000 }
    )

  it.effect(
    "gives a check in an Environment the tools only version files name and a clean checkout, and nothing of this machine's home directory",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const fs = yield* FileSystem.FileSystem
        const { verify } = yield* verifications

        const home = yield* fs.makeTempDirectoryScoped({
          directory: yield* Config.String('HOME'),
          prefix: '.kitman-test-'
        })

        yield* fs.writeFileString(`${home}/secret`, 'of this machine')

        const origin = yield* checkedOrigin({
          main: {},
          feature: { '.tool-versions': 'jq 1.8.2\nnode 26.15.1\n' }
        })

        const outcome = yield* verify(
          checkedWork(origin, [
            { name: 'tools', command: 'jq --version && node --version' },
            { name: 'clean', command: 'git status --porcelain && git rev-parse HEAD' },
            { name: 'home', command: `cat ${home}/secret` },
            { name: 'network', command: 'curl -sS --max-time 10 https://unlisted.example.com' }
          ])
        )

        const refused = (yield* (yield* EgressUnderTest).log)
          .split('\n')
          .filter(line => line.includes('"unlisted.example.com"'))

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'tools', status: 'passed', outputTail: 'jq-1.8.2\nv26.15.1\n' },
          { name: 'clean', status: 'passed', outputTail: `${origin.feature}\n` },
          { name: 'home', status: 'failed', outputTail: expect.stringContaining('No such file') },
          { name: 'network', status: 'failed' }
        ])
        expect(refused).not.toEqual([])

        for (const line of refused)
          expect(decodeJsonStringSync(line)).toMatchObject({
            event: 'egress_refused',
            host: 'unlisted.example.com',
            port: 443,
            reason: 'not_allowed'
          })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect.each(['node-pnpm', 'python-uv', 'dotnet'])(
    'installs and tests the %s project of the research in an Environment with nothing set',
    (type, { skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left } = yield* verifications
        const { steps, ...origin } = yield* researchedProject(type)

        const outcome = yield* verify({
          ...checkedWork(
            origin,
            steps.flatMap(({ step, command }) => (step === 'build' ? [] : [{ name: step, command }]))
          ),
          id: `${type}-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
        })

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'install', status: 'passed' },
          { name: 'test', status: 'passed' }
        ])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "runs a Verification's next check after one that removes its files, on dependencies its Bun install left unlinked",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify } = yield* verifications

        const origin = yield* checkedOrigin({
          main: {},
          feature: { ...unlinkedWorkspace(unlinkOnce), '.tool-versions': 'bun 1.5.0\n' }
        })

        const outcome = yield* verify(
          checkedWork(origin, [
            { name: 'removes', command: 'rm -rf "$KITMAN_RUN_FILES_DIR"' },
            { name: 'closes', command: 'chmod 000 "$KITMAN_RUN_FILES_DIR"' },
            resolvesKit
          ])
        )

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'removes', status: 'passed' },
          { name: 'closes', status: 'passed' },
          { name: 'resolves', status: 'passed' }
        ])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    "pushes what a base sync's after-merge changed in an Environment, without what its setup left",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { sync, left } = yield* verifications

        const origin = yield* checkedOrigin({
          main: declaringCommands({
            setup: 'echo left >left.txt; echo by setup >>secret.txt',
            'after-merge': `grep -q left left.txt && test "$(cat secret.txt)" = "of another Run" || exit 9
${changesFiles}; true`
          }),
          feature: {}
        })

        expect(yield* sync(syncWork(origin))).toMatchObject({ status: 'completed', cleanSync: 'merged' })
        expect(yield* origin.changed('synced')).toEqual(threeChanged)
        expect(yield* origin.git('show', 'synced:app/VERSION', 'synced:added.txt')).toBe('2\nadded')
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'pushes what a command Step changed in an Environment, and nothing when it fails',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left } = yield* verifications

        const origin = yield* checkedOrigin({
          main: declaringCommands({ works: changesFiles, fails: `${changesFiles}; exit 3` }),
          feature: {}
        })

        const commanded = (run: string) =>
          verify({ ...checkedWork(origin, []), id: `command-${run}`, command: { run, branch: run } })

        const worked = yield* commanded('works')
        expect(worked.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
        expect(worked.evidence?.pushed).toBe(yield* origin.git('rev-parse', 'works'))
        expect(yield* origin.changed('works')).toEqual(threeChanged)

        const failed = yield* commanded('fails')
        expect(failed.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 3 })
        expect(failed.evidence?.pushed).toBeUndefined()
        expect(yield* origin.branches).not.toContain('fails')
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'measures two revisions in one Environment, with the metrics srt gives',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left } = yield* verifications
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const work = {
          ...checkedWork(origin, []),
          measure: {
            base: 'origin/main',
            plan: {
              prepare: 'ls >files',
              command: `echo "{\\"files\\": $(wc -l <files)}"`,
              warmup: 1,
              metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }]
            },
            samples: 2,
            calibrate: true
          }
        } satisfies Parameters<typeof verify>[0]

        const inVm = yield* verify(work)
        const inSrt = yield* verify(work, { in: 'srt' })

        const side = (files: number, peak = {}) =>
          Array.from({ length: 2 }, () => ({
            files,
            wall_ms: expect.any(Number),
            cpu_ms: expect.any(Number),
            ...peak
          }))

        const peak = { peak_rss_kb: expect.any(Number) }

        expect(inVm.evidence).toEqual({
          head: { revision: origin.feature, tree: expect.any(String), checks: [] },
          measurement: { base: side(2, peak), head: side(3, peak), baseAgain: side(2, peak) }
        })
        expect(inSrt.evidence).toMatchObject(inVm.evidence === undefined ? {} : { head: inVm.evidence.head })
        // This machine may have no `time` program.
        expect(inSrt.evidence?.measurement).toMatchObject({ base: side(2), head: side(3), baseAgain: side(2) })
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )
})
