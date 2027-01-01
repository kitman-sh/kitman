import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { VerificationWorkUnit } from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { toEpochMillis } from '@kitman/core/time'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import { agentStepExecutor } from './agent-step-executor'
import { engineRunningHere } from './check-engine.test-support'
import { CheckEnvironmentLost } from './check-environment'
import { refusal } from './check-environment.test-support'
import { makeCheckEnvironments } from './check-environments'
import { checkedOrigin, checkedWork, declaringCommands, syncWork } from './checked-origin.test-support'
import {
  type EngineValue,
  EnvironmentFileTooLarge,
  EnvironmentImage,
  type EnvironmentKind,
  type EnvironmentNetwork,
  GiB
} from './environment/engine'
import { engineFiles } from './environment/engine-files'
import type { InMemoryCommand } from './environment/in-memory-engine.test-support'
import { reportsHere } from './environment-reports.test-support'
import { makeEnvironmentRoom } from './environment-room'
import { type FollowNetworkHosts, makeNetworkHostWatch } from './network-host-watch'
import { verificationBudget } from './resource-budget'
import { afterMergeRunner, type EnvironmentSandbox, verificationExecutor } from './verification-executor'

const image = EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`)

const inVm = (engine: EngineValue): EnvironmentSandbox => ({
  backend: 'vm',
  apiUrl: 'https://kitman.test',
  engine,
  files: engineFiles('/nowhere', 'runner-1'),
  runnerId: 'runner-1',
  image,
  environments: makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' }),
  certificate: Effect.succeed('certificate'),
  otherwise: undefined
})

const privateHost = { host: '10.0.0.4:5432', private: true } as const

/** `engine`, noting what each Environment it makes is for, and the private hosts it may reach. */
const noting = (engine: EngineValue) => {
  const kinds: EnvironmentKind[] = []
  const privateHosts: (readonly string[] | undefined)[] = []

  const noted: EngineValue = {
    ...engine,
    create: spec =>
      Effect.andThen(
        Effect.sync(() => {
          kinds.push(spec.work.kind)
          privateHosts.push(spec.network?.privateHosts)
        }),
        engine.create(spec)
      )
  }

  return { engine: noted, kinds, privateHosts }
}

const verifying = Effect.fnUntraced(function* (
  engine: EngineValue | undefined,
  work: VerificationWorkUnit,
  room?: NonNullable<EnvironmentSandbox['room']>
) {
  const fs = yield* FileSystem.FileSystem
  const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-running-' })

  return yield* verificationExecutor({
    rootDir,
    known: () => Effect.die('it has no checks'),
    ...(engine === undefined
      ? undefined
      : { sandbox: { ...inVm(engine), ...(room === undefined ? undefined : { room }) } }),
    runsDeployScripts: true
  })(work)
})

const where = 'printf "%s" "${KITMAN_CHECK_SANDBOX:-host}"'

/** Changes, adds and deletes a file. */
const changesFiles = 'echo 2 >app/VERSION; echo added >added.txt; rm feature.txt'

const threeChanged = ['A\tadded.txt', 'M\tapp/VERSION', 'D\tfeature.txt']

/** `engine`, whose commands' patches are `patch` instead. */
const patching = (engine: EngineValue, patch: string): EngineValue => ({
  ...engine,
  readFile: (environment, path, limit) =>
    path.endsWith('/patch')
      ? Effect.succeed(new TextEncoder().encode(patch))
      : engine.readFile(environment, path, limit)
})

const addingFile = (path: string) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+planted\n`

// The scripts are written for the GNU tools of an Environment, and read Linux's /proc.
describe.skipIf(process.platform !== 'linux')('a command Step in an Environment', () => {
  const commanding = Effect.fnUntraced(function* (command: string, branch: string | undefined = 'changed') {
    const repository = yield* checkedOrigin({
      main: declaringCommands({ change: command }, [privateHost]),
      feature: {}
    })

    return {
      repository,
      work: {
        ...checkedWork(repository, []),
        command: { run: 'change', ...(branch === undefined ? undefined : { branch }) }
      } satisfies VerificationWorkUnit
    }
  })

  it.live('runs in one of its own at its revision, and has what it changed pushed', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const { engine, kinds, privateHosts } = noting(here.engine)
      const { repository, work } = yield* commanding(`${changesFiles}; git rev-parse HEAD; ${where}`)
      const outcome = yield* verifying(engine, work)

      expect(outcome).toMatchObject({
        status: 'completed',
        evidence: {
          head: { revision: repository.feature },
          commanded: { status: 'exited', exitCode: 0, outputTail: `${repository.feature}\nvm` },
          pushed: yield* repository.git('rev-parse', 'changed')
        }
      })
      expect(yield* repository.changed('changed')).toEqual(threeChanged)
      expect(yield* repository.git('rev-parse', 'changed^')).toBe(repository.feature)
      expect(kinds).toEqual(['command'])
      expect(privateHosts).toEqual([[privateHost.host]])
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('pushes nothing when it fails, names no branch, or changes nothing', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const before = ['feature', 'main', 'other']

      const failed = yield* commanding(`${changesFiles}; exit 3`)
      expect((yield* verifying(here.engine, failed.work)).evidence).toMatchObject({ commanded: { exitCode: 3 } })
      expect(yield* failed.repository.branches).toEqual(before)

      const kept = yield* commanding(changesFiles)
      const { command: _command, ...unbranched } = kept.work
      expect(
        (yield* verifying(here.engine, { ...unbranched, command: { run: 'change' } })).evidence?.pushed
      ).toBeUndefined()
      expect(yield* kept.repository.branches).toEqual(before)

      const same = yield* commanding('touch app/VERSION; mkdir empty')
      expect((yield* verifying(here.engine, same.work)).evidence?.pushed).toBeUndefined()
      expect(yield* same.repository.branches).toEqual(before)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('ends in what it printed last when it fails, with what it was refused only in the end of its output', () =>
    Effect.gen(function* () {
      let refuse: Effect.Effect<void> = Effect.void

      const here = yield* engineRunningHere({
        before: ({ command }) =>
          Effect.suspend(() => (command.some(word => word.includes('no version given')) ? refuse : Effect.void))
      })

      refuse = here.memory.refuseHost('environment-1', { host: 'telemetry.example', reason: 'not_allowed' })
      const { work } = yield* commanding(`echo '${refusal('registry.example.test')}'; echo no version given; exit 3`)

      expect((yield* verifying(here.engine, work)).evidence?.commanded).toMatchObject({
        exitCode: 3,
        lastLine: 'no version given',
        outputTail: expect.stringMatching(
          /no version given\nDocker was refused registry\.example\.test: .*\nnetwork_host_refused: .* telemetry\.example: /u
        )
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('brings back any file git can hold, whatever the command did to its repository, and none git ignores', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()

      const { repository, work } = yield* commanding(
        [
          'printf "\\000\\377\\001" >binary',
          'echo run >run.sh; chmod +x run.sh',
          'ln -s /etc/passwd link',
          'printf crlf\\\\r\\\\n >"with space é"',
          'rm feature.txt; mkdir feature.txt; echo in >feature.txt/in',
          'echo "*.log" >.gitignore; echo no >no.log',
          'git init --quiet nested; echo no >nested/file',
          'git init --quiet committed',
          'git -C committed -c user.name=A -c user.email=a@example.test commit --quiet --allow-empty -m nested',
          'git add run.sh; git -c user.name=A -c user.email=a@example.test commit --quiet -m own; rm -rf .git'
        ].join('; ')
      )

      expect((yield* verifying(here.engine, work)).failureSummary).toBeUndefined()
      expect((yield* repository.changed('changed')).toSorted()).toEqual(
        [
          'A\t.gitignore',
          'A\tbinary',
          'A\tfeature.txt/in',
          'A\tlink',
          'A\trun.sh',
          'A\t"with space \\303\\251"',
          'D\tfeature.txt'
        ].toSorted()
      )
      expect(yield* repository.git('ls-tree', 'changed', 'run.sh', 'link')).toMatch(/^120000 .*\n100755 /u)
      expect(yield* repository.git('cat-file', '-s', 'changed:binary')).toBe('3')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('deletes a file it put a FIFO in the place of, as it would outside an Environment', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()

      const { repository, work } = yield* commanding(
        'rm feature.txt; mkfifo feature.txt new; ln -s new link; echo 2 >app/VERSION'
      )

      for (const [branch, engine] of [
        ['inside', here.engine],
        ['outside', undefined]
      ] as const) {
        const outcome = yield* verifying(engine, { ...work, command: { ...work.command, branch } })
        expect(outcome.failureSummary).toBeUndefined()
        expect(yield* repository.changed(branch)).toEqual(['M\tapp/VERSION', 'D\tfeature.txt', 'A\tlink'])
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('changes submodules as it would outside an Environment', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()

      const { repository, work } = yield* commanding(
        [
          'git rm --quiet removed',
          'rmdir deleted',
          'rmdir file; echo file >file',
          'git rm --quiet directory; mkdir directory; echo in >directory/in',
          'commit() { git -C "$1" -c user.name=A -c user.email=a@example.test commit --quiet --allow-empty -m on; }',
          'git init --quiet checked-out; commit checked-out',
          'git init --quiet added; commit added',
          `git update-index --add --cacheinfo 160000,${'2'.repeat(40)},staged --cacheinfo 160000,${'2'.repeat(40)},added`
        ].join('; ')
      )

      const submodules = ['kept', 'removed', 'deleted', 'file', 'directory', 'checked-out', 'staged']

      for (const name of submodules) {
        yield* repository.git('config', '--file', '.gitmodules', `submodule.${name}.path`, name)
        yield* repository.git('config', '--file', '.gitmodules', `submodule.${name}.url`, `https://git.test/${name}`)
        yield* repository.git('config', '--file', '.gitmodules', `submodule.${name}.ignore`, 'all')
        yield* repository.git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},${name}`)
      }

      yield* repository.git('add', '.gitmodules')
      yield* repository.git('commit', '--quiet', '-m', 'submodules')
      const revision = yield* repository.git('rev-parse', 'HEAD')

      for (const [branch, engine] of [
        ['inside', here.engine],
        ['outside', undefined]
      ] as const) {
        const outcome = yield* verifying(engine, { ...work, revision, command: { ...work.command, branch } })
        expect(outcome.failureSummary).toBeUndefined()

        expect(
          (yield* repository.git('diff-tree', '-r', '--ignore-submodules=none', revision, branch))
            .split('\n')
            .map(line => line.replace(/^:(\d+) (\d+) \S+ (\S+) \S/u, '$1 $2 $3'))
            .filter(line => !line.endsWith('.gitmodules'))
        ).toEqual([
          `000000 160000 ${'2'.repeat(40)}\tadded`,
          `160000 000000 ${'0'.repeat(40)}\tdeleted`,
          `160000 000000 ${'0'.repeat(40)}\tdirectory`,
          expect.stringMatching(/^000000 100644 \w+\tdirectory\/in$/u),
          expect.stringMatching(/^160000 100644 \w+\tfile$/u),
          `160000 000000 ${'0'.repeat(40)}\tremoved`,
          `160000 160000 ${'2'.repeat(40)}\tstaged`
        ])
      }

      expect(yield* repository.git('rev-parse', 'inside^{tree}')).toBe(
        yield* repository.git('rev-parse', 'outside^{tree}')
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('has the tools version files name before it runs', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()

      const repository = yield* checkedOrigin({
        main: declaringCommands({ change: 'true' }),
        feature: { '.tool-versions': 'jq 1.8.2\n' }
      })

      yield* verifying(here.engine, { ...checkedWork(repository, []), command: { run: 'change' } })
      expect(yield* here.installed).toBe('installed jq 1.8.2\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const refusedPatches: readonly [string, string, RegExp][] = [
    ['names a path above the checkout', addingFile('../outside.txt'), /does not apply: .*\.\.\/outside\.txt/su],
    ['names a path in the repository itself', addingFile('.git/hooks/pre-push'), /does not apply: .*\.git\/hooks/su],
    ['does not fit', addingFile('feature.txt'), /does not apply: .*feature\.txt/su]
  ]

  it.live.each(refusedPatches)('fails, naming the reason, when its patch %s', ([, patch, reason]) =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const { repository, work } = yield* commanding(changesFiles)

      expect(yield* verifying(patching(here.engine, patch), work)).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(reason)
      })
      expect(yield* repository.branches).toEqual(['feature', 'main', 'other'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'fails, naming its size, when its patch is over 100 MiB',
    () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()
        const { repository, work } = yield* commanding('head -c 90000000 /dev/urandom >large')

        expect(yield* verifying(here.engine, work)).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringMatching(/its patch is 1\d\d MiB, and Kitman takes at most 100 MiB/u)
        })
        expect(yield* repository.branches).toEqual(['feature', 'main', 'other'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live('fails when its patch grew over 100 MiB after it was measured', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const { repository, work } = yield* commanding(changesFiles)

      const growing: EngineValue = {
        ...here.engine,
        readFile: (environment, path, limit) =>
          path.endsWith('/patch')
            ? Effect.fail(new EnvironmentFileTooLarge({ path, limit }))
            : here.engine.readFile(environment, path, limit)
      }

      expect(yield* verifying(growing, work)).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/its patch is over 100 MiB/u)
      })
      expect(yield* repository.branches).toEqual(['feature', 'main', 'other'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is lost, not failed, when its Environment ends under it, and leaves none when its Runner stops', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const { work } = yield* commanding('echo started; sleep 60')

      const started = (count: number) =>
        Effect.gen(function* () {
          while (here.memory.ran.filter(({ command }) => command.includes('echo started; sleep 60')).length < count)
            yield* Effect.sleep('20 millis')
        })

      const lost = yield* Effect.forkChild(Effect.flip(verifying(here.engine, work)))
      yield* started(1)
      yield* here.memory.kill('environment-1')
      expect(yield* Fiber.join(lost)).toEqual(new CheckEnvironmentLost({ reason: 'Environment environment-1 is gone' }))

      const stopped = yield* Effect.forkChild(verifying(here.engine, work))
      yield* started(2)
      yield* Fiber.interrupt(stopped)
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('ends as out of memory, not failed, when its VM had no memory left, and pushes nothing', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere({ runsOutOfMemory: ({ command }) => command.includes('exit 137') })
      const { repository, work } = yield* commanding('exit 137')

      expect(yield* verifying(here.engine, work)).toMatchObject({
        status: 'failed',
        outOfMemory: { work: { kind: 'command' } }
      })
      expect(yield* repository.branches).toEqual(['feature', 'main', 'other'])
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'makes none for a deploy, or one the repository does not have, and one that names Secrets holds references there',
    () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()

        const repository = yield* checkedOrigin({
          main: declaringCommands({ deploy: `${where}; echo; echo kitman-deploy: deployed`, smoke: where }),
          feature: {}
        })

        const work = checkedWork(repository, [])

        const deployed = yield* verifying(here.engine, { ...work, deploy: { tag: 'v1.0.0', runsScript: true } })
        const roomBack: string[] = []

        const room = {
          reserve: () => Effect.void,
          startsNone: (workUnitId: string) => Effect.sync(() => void roomBack.push(workUnitId))
        }

        const deploying = yield* verifying(here.engine, { ...work, command: { run: 'deploy' } }, room)
        expect(roomBack).toEqual([work.id])

        const secret = yield* verifying(
          here.engine,
          {
            ...work,
            command: {
              run: 'smoke',
              secrets: ['API_TOKEN'],
              secretValues: { API_TOKEN: 'value' },
              secretDestinations: { API_TOKEN: { scope: 'team', hosts: ['api.example.test'], version: 'v1' } }
            }
          },
          room
        )

        expect(roomBack).toEqual([work.id])

        expect(deployed.evidence?.deployed).toMatchObject({ status: 'deployed' })
        expect(deploying.evidence?.commanded).toMatchObject({ outputTail: expect.stringMatching(/^host\n/u) })
        expect(secret.evidence?.commanded).toMatchObject({ outputTail: 'vm' })
        expect(here.memory.ran.find(({ env }) => env?.['API_TOKEN'] !== undefined)?.env).toMatchObject({
          API_TOKEN: 'secret://team/API_TOKEN'
        })
        expect(here.memory.secretsGiven).toEqual([
          { 'secret://team/API_TOKEN': { value: 'value', hosts: ['api.example.test'] } },
          {}
        ])
        const ranWithSecret = here.memory.ran.length

        expect((yield* verifying(here.engine, { ...work, command: { run: 'missing' } })).evidence?.commanded).toEqual({
          status: 'missing'
        })
        expect(here.memory.ran).toHaveLength(ranWithSecret)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe.skipIf(process.platform !== 'linux')('a measure in an Environment', () => {
  it.live('gives both revisions one, prepared and sampled in turn, and brings back only their metrics', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const { engine, kinds } = noting(here.engine)
      const fs = yield* FileSystem.FileSystem
      const log = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-measured-' })}/sides`
      const repository = yield* checkedOrigin({ main: {}, feature: {} })
      const side = `if [ -f feature.txt ]; then echo head >>${log}; else echo base >>${log}; fi`

      const outcome = yield* verifying(engine, {
        ...checkedWork(repository, []),
        measure: {
          base: 'origin/main',
          plan: {
            prepare: `${side}; echo prepared >prepared`,
            command: `${side}; cat prepared; echo '{"queries": 7}'`,
            warmup: 1,
            metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }]
          },
          samples: 1,
          calibrate: true
        }
      })

      const sample = { queries: 7, wall_ms: expect.any(Number), cpu_ms: expect.any(Number) }

      expect(outcome.failureSummary).toBeUndefined()
      expect(outcome.evidence).toMatchObject({
        head: { revision: repository.feature, checks: [] },
        measurement: { base: [sample], head: [sample], baseAgain: [sample] }
      })
      expect((yield* fs.readFileString(log)).trim().split('\n')).toEqual(
        'base head base head base head base base'.split(' ')
      )
      expect(kinds).toEqual(['measure'])
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('ends as out of memory when a sample fails once its VM had no memory left', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere({
        runsOutOfMemory: ({ command }) => command.some(word => word.includes('exit 137'))
      })

      const outcome = yield* verifying(here.engine, {
        ...checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), []),
        measure: {
          base: 'origin/main',
          plan: {
            command: 'exit 137',
            warmup: 0,
            metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }]
          },
          samples: 1,
          calibrate: false
        }
      })

      expect(outcome).toMatchObject({ status: 'failed', outOfMemory: { work: { kind: 'measure' } } })
      expect(outcome.evidence).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe.skipIf(process.platform !== 'linux')("a base sync's after-merge in an Environment", () => {
  /** Leaves a file git ignores, one it does not, and a tracked one changed. */
  const leaves = 'echo built >built.log; echo left >left.txt; echo by setup >>secret.txt'

  const syncing = Effect.fnUntraced(function* (
    afterMerge: string,
    changed: (engine: EngineValue) => EngineValue,
    {
      setup = leaves,
      network = [],
      hosts = [],
      followHosts,
      room,
      reports,
      runsOutOfMemory,
      memory
    }: {
      readonly setup?: string
      /** The hosts its repository allows. */
      readonly network?: readonly string[]
      /** The hosts Kitman listed when it handed the Step out. */
      readonly hosts?: readonly string[]
      readonly followHosts?: FollowNetworkHosts
      readonly room?: NonNullable<EnvironmentSandbox['room']>
      readonly reports?: NonNullable<EnvironmentSandbox['reports']>
      readonly runsOutOfMemory?: (command: InMemoryCommand) => boolean
      readonly memory?: Parameters<typeof afterMergeRunner>[7]
    } = {}
  ) {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-syncing-' })
    const here = yield* engineRunningHere(runsOutOfMemory === undefined ? {} : { runsOutOfMemory })
    const { engine, kinds, privateHosts } = noting(changed(here.engine))
    const notes: string[] = []

    const repository = yield* checkedOrigin({
      main: {
        ...declaringCommands({ setup, 'after-merge': afterMerge }, [privateHost, ...network]),
        '.gitignore': '*.log\n'
      },
      feature: {}
    })

    const synced = agentStepExecutor({
      rootDir,
      heartbeat: () => Effect.succeed({ settled: false, cancelRequested: false, outputSubmitted: true }),
      runAgent: (_work, _worktree, session) =>
        Effect.as(
          Effect.sync(() => notes.push(...(session.notes ?? []))),
          { status: 'finished' as const }
        ),
      runAfterMerge: afterMergeRunner(
        {
          ...inVm(engine),
          ...(room === undefined ? undefined : { room }),
          ...(reports === undefined ? undefined : { reports })
        },
        undefined,
        undefined,
        memory === undefined
          ? undefined
          : verificationBudget({ cores: 2, totalMemoryBytes: 8 * 1024 ** 3, computeConcurrency: 2 }),
        undefined,
        undefined,
        followHosts,
        memory
      )
    })({ ...syncWork(repository), hosts }).pipe(Effect.provide(Compression.layer))

    return { repository, synced, here, kinds, notes, privateHosts }
  })

  const asItIs = (engine: EngineValue) => engine

  it.live('pushes what the command changed after the merge, without what setup left', () =>
    Effect.gen(function* () {
      const { repository, synced, here, kinds, notes, privateHosts } = yield* syncing(
        `grep -q built built.log && grep -q left left.txt && test "$(cat secret.txt)" = "of another Run" || exit 9
echo more >>left.txt; ${changesFiles}; true`,
        asItIs
      )

      expect(yield* synced).toMatchObject({ status: 'completed', cleanSync: 'merged' })
      expect(notes).toEqual([])
      expect(yield* repository.changed('synced')).toEqual(threeChanged)
      expect(yield* repository.git('rev-parse', 'synced^^2')).toBe(repository.other)
      expect(kinds).toEqual(['after_merge'])
      expect(privateHosts).toEqual([[privateHost.host]])
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  /** Has `after-merge` run out of memory each time before the `enough`th. */
  const outOfMemoryBefore = Effect.fnUntraced(function* (enough: number) {
    const fs = yield* FileSystem.FileSystem
    const runs = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-memory-' })}/runs`
    const memories: number[] = []

    return {
      memories,
      changed: (engine: EngineValue): EngineValue => ({
        ...engine,
        create: spec => {
          memories.push(spec.memory)

          return engine.create(spec)
        }
      }),
      afterMerge: `${changesFiles}; echo ran >>${runs}; [ "$(wc -l <${runs})" -ge ${enough} ] || exit 9`,
      runsOutOfMemory: ({ command }: InMemoryCommand) => command.some(word => word.includes(runs))
    }
  })

  it.live(
    'runs again with twice the memory from the same worktree once it ran out of that, and starts at what is expected',
    () =>
      Effect.gen(function* () {
        const { memories, changed, afterMerge, runsOutOfMemory } = yield* outOfMemoryBefore(2)

        const { repository, synced, here, notes } = yield* syncing(afterMerge, changed, {
          runsOutOfMemory,
          memory: { expectedMemoryMib: () => Effect.succeed(6 * 1024), machineMemoryBytes: 64 * 1024 ** 3 }
        })

        expect(yield* synced).toMatchObject({ status: 'completed', cleanSync: 'merged' })
        expect(memories).toEqual([6, 12])
        expect(notes).toEqual([])
        expect(yield* repository.changed('synced')).toEqual(threeChanged)
        expect(yield* here.engine.list({})).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    { name: 'a third time', machineGib: 64, ran: [4, 8, 16] },
    { name: 'with all its machine gives', machineGib: 10, ran: [4, 8] }
  ])('counts as failed once it ran out of memory $name, which its agent is told', ({ machineGib, ran }) =>
    Effect.gen(function* () {
      const { memories, changed, afterMerge, runsOutOfMemory } = yield* outOfMemoryBefore(9)

      const { synced, notes } = yield* syncing(afterMerge, changed, {
        runsOutOfMemory,
        memory: { expectedMemoryMib: () => Effect.undefined, machineMemoryBytes: machineGib * 1024 ** 3 }
      })

      yield* synced
      expect(memories).toEqual(ran)
      expect(notes.join('\n')).toContain(`The after merge ran out of memory with ${ran.at(-1)} GiB`)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts it only once the Runner has room for it, which it holds until it ends', () =>
    Effect.gen(function* () {
      const seen: string[] = []

      const { synced } = yield* syncing(
        'true',
        engine => ({
          ...engine,
          create: spec =>
            Effect.andThen(
              Effect.sync(() => seen.push('created')),
              engine.create(spec)
            ),
          remove: id =>
            Effect.andThen(
              Effect.sync(() => seen.push('removed')),
              engine.remove(id)
            )
        }),
        {
          room: {
            reserve: ({ kind }) =>
              Effect.acquireRelease(
                Effect.sync(() => void seen.push(`room for ${kind}`)),
                () => Effect.sync(() => void seen.push('room back'))
              ),
            startsNone: () => Effect.void
          }
        }
      )

      expect(yield* synced).toMatchObject({ status: 'completed' })
      expect(seen).toEqual(['room for after_merge', 'created', 'removed', 'room back'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is told to Kitman as wanted while it waits for memory, then as started and ended', () =>
    Effect.gen(function* () {
      const { told, toldOf, start } = yield* reportsHere({ list: () => Effect.succeed([]) })
      const created: string[] = []
      const gib = 1024 ** 3
      const running = { memoryMib: 6144, cores: 1, durationMillis: 1000 }

      const room = yield* makeEnvironmentRoom({
        engine: {
          list: () => Effect.succeed([]),
          sample: () => Effect.succeed({ cpuMillis: 0, pausedCpuMillis: 0, memoryMib: 0 })
        },
        runnerId: 'runner-1',
        readMemory: () => ({ totalBytes: 16 * gib, availableBytes: 10 * gib, swapTotalBytes: 0, swapFreeBytes: 0 }),
        pressure: () => ({ memorySaturated: false, memoryThrottled: false, cpuSaturated: false }),
        expectedSize: () => Effect.succeed(running),
        claimAgain: Effect.void
      })

      const { synced } = yield* syncing(
        'true',
        engine => ({
          ...engine,
          create: spec => Effect.tap(engine.create(spec), ({ id }) => Effect.sync(() => void created.push(id)))
        }),
        { room, reports: yield* start }
      )

      // SAFETY: the room reads only the claimed Work Unit's id and lease.
      const claimed = { id: 'claimed', lease: { leaseId: 'lease-1' } } as VerificationWorkUnit
      yield* room.claiming({ pool: 'compute', idempotencyKey: 'claim-1', heldOnly: false }, () =>
        Effect.succeed({ answer: { workUnit: claimed, expected: running }, sought: true })
      )

      const sync = yield* Effect.forkChild(synced)
      yield* toldOf(1)
      yield* Effect.sleep('200 millis')
      expect(told).toHaveLength(1)
      expect(created).toEqual([])
      const roomAt = yield* Clock.currentTimeMillis
      yield* room.finished('lease-1')

      expect(yield* Fiber.join(sync)).toMatchObject({ status: 'completed' })
      yield* toldOf(3)

      const [wantedAt = 0, startedAt = 0, endedAt = 0] = told.map(({ at }) => toEpochMillis(at))
      const unit = { id: told[0]?.id, kind: 'after_merge', repoBindingId: 'repo-1', workUnitId: 'attempt-1' }
      expect(told).toMatchObject([
        { ...unit, state: 'wanted' },
        { ...unit, state: 'started', environment: created[0] },
        { ...unit, state: 'ended' }
      ])
      expect(wantedAt).toBeLessThan(roomAt)
      expect(startedAt).toBeGreaterThanOrEqual(roomAt)
      expect(endedAt).toBeGreaterThanOrEqual(startedAt)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keeps the hosts its repository allows when the list of Kitman is read again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const applied = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-applied-' })}/applied`
      const networks: EnvironmentNetwork[] = []

      const watch = makeNetworkHostWatch(() =>
        Effect.succeed({ revision: 'revision-2', allowed: ['added.example'], blocked: [] })
      )

      const { synced } = yield* syncing(
        `until [ -e '${applied}' ]; do sleep 0.05; done; true`,
        engine => ({
          ...engine,
          create: spec =>
            Effect.andThen(
              Effect.sync(() => networks.push(spec.network ?? { allowed: [], blocked: [] })),
              engine.create(spec)
            ),
          setNetwork: (_environment, network) =>
            Effect.andThen(
              Effect.sync(() => networks.push(network)),
              Effect.orDie(fs.writeFileString(applied, ''))
            )
        }),
        {
          network: ['repository.example'],
          hosts: ['listed.example'],
          followHosts: work => Effect.tap(watch.follow(work), () => watch.changed(work.id))
        }
      )

      expect(yield* synced).toMatchObject({ status: 'completed', cleanSync: 'merged' })

      const own = ['repository.example', 'listed.example', 'added.example']
      expect(networks.map(({ allowed }) => own.filter(host => allowed.includes(host)))).toEqual([
        ['repository.example', 'listed.example'],
        ['repository.example', 'added.example']
      ])
      expect(networks.map(({ privateHosts }) => privateHosts)).toEqual([[privateHost.host], [privateHost.host]])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('brings nothing back from a command that fails, and gives the agent its output', () =>
    Effect.gen(function* () {
      const { repository, synced, notes } = yield* syncing(
        `fails() { ${changesFiles}; echo no; exit 3; }; fails`,
        asItIs
      )

      expect(yield* synced).toMatchObject({ status: 'completed' })
      expect(notes.join('\n')).toMatch(/it exited with 3.*no/su)
      expect(yield* repository.git('rev-parse', 'synced^2')).toBe(repository.other)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('does not run in a checkout its setup left locked, and tells the agent why', () =>
    Effect.gen(function* () {
      const { synced, notes } = yield* syncing('echo ran >ran.txt; exit 4', asItIs, {
        setup: 'touch .git/index.lock'
      })

      expect(yield* synced).toMatchObject({ status: 'completed' })
      expect(notes.join('\n')).toMatch(/it could not run.*could not be put back.*index\.lock/su)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails the Step, starting no agent, when its change does not come back', () =>
    Effect.gen(function* () {
      const { repository, synced, notes } = yield* syncing(`changes() { ${changesFiles}; }; changes`, engine =>
        patching(engine, addingFile('../outside.txt'))
      )

      expect(yield* synced).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/did not come back from its Environment: .*outside\.txt/su)
      })
      expect(notes).toEqual([])
      expect(yield* repository.branches).not.toContain('synced')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is lost, starting no agent, when no Environment starts', () =>
    Effect.gen(function* () {
      const { synced, notes } = yield* syncing('true', engine => ({
        ...engine,
        start: environment => Effect.andThen(engine.remove(environment), engine.start(environment))
      }))

      expect(yield* Effect.flip(synced)).toBeInstanceOf(CheckEnvironmentLost)
      expect(notes).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

it.live('a Runner that starts deletes every kind of Environment it left of its own, and no other', () =>
  Effect.gen(function* () {
    const { engine } = yield* engineRunningHere()

    const made = (runnerId: string, kind: Exclude<EnvironmentKind, 'spare'>) =>
      engine.create({
        runnerId,
        work: { kind, runId: 'run-1', workUnitId: 'unit-1', repoBindingId: 'repo-1' },
        image,
        cpus: 1,
        memory: GiB.make(1)
      })

    yield* Effect.forEach(['check', 'measure', 'command', 'after_merge', 'preparation', 'agent'] as const, kind =>
      made('runner-1', kind)
    )
    const others = [yield* made('runner-1', 'other'), yield* made('runner-2', 'agent')]
    yield* makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' }).sweep(() => Effect.succeed([]))

    expect((yield* engine.list({})).map(({ id }) => id).toSorted()).toEqual(others.map(({ id }) => id).toSorted())
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
)
