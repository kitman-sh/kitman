import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { ResolvedChecks, VerificationWorkUnit } from '@kitman/core'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Queue from 'effect/Queue'
import * as SubscriptionRef from 'effect/SubscriptionRef'
import { engineRunningHere, inVm, type StandInImage, verifying } from './check-engine.test-support'
import { makeCheckEnvironments } from './check-environments'
import { checkedOrigin, checkedWork, checkedWorkId } from './checked-origin.test-support'
import { runCommand } from './command'
import { type EngineValue, EngineRefused, type EnvironmentNetwork, type ImageProblem } from './environment/engine'
import { engineFiles } from './environment/engine-files'
import { reportsHere } from './environment-reports.test-support'
import { withLfsObject } from './git-lfs.test-support'
import type { ListedHosts } from './network-host-watch'
import { awaitDocker } from './project-image'

const image = `registry.example.test/acme/dev@sha256:${'a'.repeat(64)}`

const config = (sandbox: string, checks = '{}') =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ checks: ${checks}, sandbox: ${sandbox} })\n`

const named = { 'kitman.config.ts': config(`{ image: '${image}' }`) }

const built = (dockerfile: string) => ({
  'kitman.config.ts': config("{ dockerfile: 'docker/dev.Dockerfile' }"),
  'docker/dev.Dockerfile': dockerfile
})

const tool = { name: 'tool', command: 'project-tool' }

type Options = Parameters<typeof verifying>[0]

/** `tool` has passed on every tree, in checkouts set up as `setup` says. */
const passedIn = (setup: string | undefined): Options => ({
  known: (_work, trees) =>
    Effect.succeed(
      trees.map(tree => ({
        tree,
        name: tool.name,
        command: tool.command,
        ...(setup === undefined ? undefined : { setup })
      }))
    )
})

/** A project whose base branch is `main`, on a Runner whose Engine keeps images in a directory of its own. */
const project = Effect.fnUntraced(function* (
  files: Parameters<typeof checkedOrigin>[0],
  projectImage: StandInImage,
  changed: (
    engine: EngineValue,
    memory: Effect.Success<ReturnType<typeof engineRunningHere>>['memory']
  ) => EngineValue = engine => engine
) {
  const fs = yield* FileSystem.FileSystem
  const repository = yield* checkedOrigin(files)
  const here = yield* engineRunningHere({ projectImage })
  const data = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-images-' })
  const enginesFiles = engineFiles(data, 'runner-1')
  const sandbox = inVm(changed(here.engine, here.memory), undefined, { files: enginesFiles })

  return {
    here,
    repository,
    sandbox,
    images: enginesFiles.images,
    verify: (checks: VerificationWorkUnit['checks'], options: Options = {}) =>
      verifying(
        {
          sandbox,
          resolveChecks: () => Effect.succeed<ResolvedChecks>({ checks }),
          ...options
        },
        checkedWork(repository, [])
      )
  }
})

describe.skipIf(process.platform !== 'linux')("a project's own image", () => {
  it.live('runs the checks, and is looked at once', () =>
    Effect.gen(function* () {
      const { here, verify } = yield* project({ main: named, feature: {} }, {})
      const looks = () => here.memory.ran.filter(({ command }) => command.join(' ').includes('ld-musl')).length

      expect((yield* verify([tool])).evidence?.head.checks).toMatchObject([
        { status: 'passed', outputTail: 'of the project\n' }
      ])
      expect(looks()).toBe(1)
      expect((yield* verify([tool])).status).toBe('completed')
      expect(looks()).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is the one the base branch names, never the change', () =>
    Effect.gen(function* () {
      const other = `registry.example.test/acme/other@sha256:${'b'.repeat(64)}`
      const created: string[] = []

      const { verify } = yield* project(
        { main: named, feature: { 'kitman.config.ts': config(`{ image: '${other}' }`) } },
        {},
        engine => ({
          ...engine,
          create: spec =>
            Effect.suspend(() => {
              created.push(spec.image)

              return engine.create(spec)
            })
        })
      )

      yield* verify([tool])
      expect(created).toEqual([image])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is refused when it is an Alpine image, with what to do instead', () =>
    Effect.gen(function* () {
      const { here, verify } = yield* project({ main: named, feature: {} }, { musl: true, lacks: ['git'], uid: 0 })

      const refused = {
        status: 'failed',
        failureSummary: expect.stringMatching(
          /missing glibc, git and a normal user.*Alpine or other musl image.*as a container in the default image/su
        )
      }

      expect(yield* verify([tool])).toMatchObject(refused)
      expect(here.removed).toHaveLength(1)
      // What was found is kept, so no Environment is made to find it again.
      expect(yield* verify([tool])).toMatchObject(refused)
      expect(here.removed).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names all it is missing in one message, with the lines to add', () =>
    Effect.gen(function* () {
      const { verify } = yield* project(
        { main: named, feature: {} },
        { lacks: ['git'], uid: 0, packageManager: 'apt-get' }
      )

      expect((yield* verify([tool])).failureSummary).toBe(
        [
          `The project's image ${image} is missing git and a normal user to run as (uid 1000 or higher). Name a Dockerfile in \`sandbox.dockerfile\` instead of the image, with:`,
          `FROM ${image}`,
          'RUN apt-get update && apt-get install -y git',
          'RUN useradd --create-home --uid 1000 dev',
          'USER dev'
        ].join('\n')
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, StandInImage, RegExp]>([
    [
      'the normal user it has but does not run as',
      {
        uid: 0,
        passwd: 'root:x:0:0::/root:/bin/sh\nnobody:x:65534:65534::/:/bin/false\nnode:x:1000:1000::/home/node:/bin/sh\n'
      },
      /missing a normal user.*\nUSER node$/su
    ],
    ['nobody, who is no normal user', { uid: 65534 }, /missing a normal user/u],
    [
      'root for an install, where it runs as another',
      { certificates: false, packageManager: 'dnf' },
      /missing a CA store\..*\nUSER root\nRUN dnf install -y ca-certificates\n/su
    ],
    [
      'programs that Kitman runs',
      { lacks: ['setsid', 'tar'] },
      /missing `tar` and `setsid`\..*\n# Install tar and util-linux here\./su
    ]
  ])('names %s', ([, has, message]) =>
    Effect.gen(function* () {
      const { verify } = yield* project({ main: named, feature: {} }, has)

      expect(yield* verify([tool])).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(message)
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [ImageProblem, RegExp]>([
    ['needs_login', /asks for a login.*registry\.example\.test.*Kitman has no login/su],
    ['other_platform', /another CPU architecture.*linux\/(?:amd64|arm64)/su],
    ['no_shell', /missing a shell.*glibc, git, a CA store and a normal user/su],
    ['unusable', /cannot be started: as the Engine said/u]
  ])('that the Engine refuses as %s is refused by name', ([problem, message]) =>
    Effect.gen(function* () {
      const { verify, here } = yield* project({ main: named, feature: {} }, {}, engine => ({
        ...engine,
        start: () =>
          Effect.fail(
            new EngineRefused({ operation: 'start an Environment', reason: 'as the Engine said', image: problem })
          )
      }))

      const outcome = yield* verify([tool])
      expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringMatching(message) })
      expect(outcome.failureSummary).toContain(image)
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("is built from the base branch's Dockerfile and files, and used again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const { here, images, repository, verify } = yield* project(
        { main: built('FROM base\n'), feature: built('FROM change\nRUN fail\n') },
        {}
      )

      const ran = yield* verify([tool])
      expect(ran.failureSummary).toBeUndefined()
      expect(ran.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'of the project\n' }])
      yield* verify([tool])

      const kept = (yield* fs.readDirectory(`${images}/projects/repo-1`)).filter(name => name.endsWith('.tar'))
      expect(kept).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.tar$/u)])
      expect(yield* fs.readFileString(`${images}/projects/repo-1/${kept[0]}`)).toBe('FROM base\n')
      expect((yield* here.contexts).trim().split('\n')).toEqual(['app', 'docker', 'kitman.config.ts'])
      expect(repository.main).not.toBe(repository.feature)
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('has Kitman told of the Environment it is built in, and of none once it is kept', () =>
    Effect.gen(function* () {
      const { here, sandbox, verify } = yield* project({ main: built('FROM base\n'), feature: {} }, {})
      const { told, toldOf, start } = yield* reportsHere(here.engine)
      const reporting = { sandbox: { ...sandbox, reports: yield* start } }

      yield* verify([tool], reporting)
      yield* verify([tool], reporting)
      yield* toldOf(3)

      const of = { id: told[0]?.id, kind: 'preparation', repoBindingId: 'repo-1', at: expect.any(String) }
      expect(told).toEqual([
        { ...of, state: 'wanted' },
        { ...of, state: 'started', environment: here.removed[0] },
        { ...of, state: 'ended' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is built with a host blocked meanwhile out of reach', () =>
    Effect.gen(function* () {
      const listed = yield* SubscriptionRef.make<ListedHosts>({ allowed: ['listed.example'], blocked: [] })
      const applied = yield* Queue.unbounded<EnvironmentNetwork>()
      const blocked = [{ host: 'listed.example', level: 'workspace' }] as const
      let duringBuild: EnvironmentNetwork | undefined

      const { verify } = yield* project({ main: built('FROM base\n'), feature: {} }, {}, engine => ({
        ...engine,
        setNetwork: (environment, network) =>
          Effect.andThen(engine.setNetwork(environment, network), Queue.offer(applied, network)),
        start: environment =>
          Effect.gen(function* () {
            yield* engine.start(environment)

            if (duringBuild !== undefined) return
            yield* SubscriptionRef.set(listed, { allowed: [], blocked })
            duringBuild = yield* Queue.take(applied).pipe(Effect.timeout('5 seconds'), Effect.orDie)
          })
      }))

      const ran = yield* verify([tool], { followHosts: () => Effect.succeed(listed) })
      expect(ran.status).toBe('completed')
      expect(duringBuild?.blocked).toEqual(blocked)
      expect(duringBuild?.allowed).not.toContain('listed.example')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves the images used last when another is built, and nothing of older ones', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { images, verify } = yield* project({ main: built('FROM base\n'), feature: {} }, {})
      const directory = `${images}/projects/repo-1`
      const now = (yield* Clock.currentTimeMillis) / 1000
      const hoursAgo = (hours: number) => now - hours * 3600
      yield* fs.makeDirectory(`${directory}/.build-crashed`, { recursive: true })
      yield* fs.utimes(`${directory}/.build-crashed`, hoursAgo(9), hoursAgo(9))

      for (const [name, hours] of [
        ['a', 2],
        ['b', 3],
        ['c', 4]
      ] as const) {
        yield* fs.writeFileString(`${directory}/${name}.tar`, name)
        yield* fs.writeFileString(`${directory}/tree-${name}`, name)

        for (const file of [`${name}.tar`, `tree-${name}`])
          yield* fs.utimes(`${directory}/${file}`, hoursAgo(hours), hoursAgo(hours))
      }

      expect((yield* verify([tool])).status).toBe('completed')
      const left = yield* fs.readDirectory(directory)
      expect(left).toHaveLength(6)
      expect(left).toEqual(expect.arrayContaining(['a.tar', 'b.tar', 'tree-a', 'tree-b']))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('that cannot be built fails with the last lines of the build', () =>
    Effect.gen(function* () {
      const { here, verify } = yield* project({ main: built('FROM base\nRUN fail\n'), feature: {} }, {})

      expect(yield* verify([tool])).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/could not be built.*docker\/dev\.Dockerfile.*did not complete/su)
      })
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('that takes too long to build fails with the last lines of the build', () =>
    Effect.gen(function* () {
      const { verify } = yield* project({ main: built('FROM base\nRUN hang\n'), feature: {} }, {})

      expect(yield* verify([tool])).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/could not be built.*longer than 30 minutes.*still at RUN hang/su)
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('that a registry in trouble keeps from being built loses the Environment, not the Verification', () =>
    Effect.gen(function* () {
      const { here, verify } = yield* project({ main: built('FROM limited\n'), feature: {} }, {})

      const failure = yield* Effect.flip(verify([tool]))
      expect(failure.message).toMatch(/lost its Environment.*toomanyrequests/su)
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('that was built is told what to add to its Dockerfile', () =>
    Effect.gen(function* () {
      const { verify } = yield* project(
        { main: built('FROM base\n'), feature: {} },
        { lacks: ['git'], packageManager: 'apt-get' }
      )

      expect((yield* verify([tool])).failureSummary).toMatch(
        /missing git\. Add to the end of docker\/dev\.Dockerfile:\nUSER root\nRUN apt-get/u
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is refused when the base branch lacks the Dockerfile it names', () =>
    Effect.gen(function* () {
      const { verify } = yield* project(
        { main: { 'kitman.config.ts': config("{ dockerfile: 'gone' }") }, feature: { gone: 'FROM change\n' } },
        {}
      )

      expect(yield* verify([tool])).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/names gone, which main does not have/u)
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('without Docker fails a check that needs it by name, before any starts', () =>
    Effect.gen(function* () {
      const { here, verify } = yield* project({ main: named, feature: {} }, {})
      const containers = { name: 'containers', command: 'cd app && CI=1 docker compose up' }

      expect(yield* verify([tool, containers])).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/The check containers needs Docker/u)
      })
      expect(here.memory.ran.flatMap(({ name }) => name ?? [])).toEqual([])
      expect((yield* verify([{ name: 'words', command: 'echo docker' }])).status).toBe('completed')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('ends as out of memory when the machine ends its VM for memory while its Docker is waited for', () =>
    Effect.gen(function* () {
      const { verify } = yield* project({ main: named, feature: {} }, {}, (engine, memory) => ({
        ...engine,
        run: (environment, spec) =>
          spec.command.includes(awaitDocker)
            ? Effect.andThen(memory.kill(environment, 'out_of_memory'), engine.run(environment, spec))
            : engine.run(environment, spec)
      }))

      expect(yield* verify([{ name: 'containers', command: 'docker compose up' }])).toMatchObject({
        status: 'failed',
        outOfMemory: { work: { kind: 'setup' } }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('without Docker fails a check that is given a Postgres and a pipeline check by name, before any starts', () =>
    Effect.gen(function* () {
      const services = `{ image: '${image}', services: [{ kind: 'postgres', checks: ['database'] }] }`

      const { here, verify } = yield* project(
        { main: { 'kitman.config.ts': config(services, "{ database: 'true' }") }, feature: {} },
        {}
      )

      const pipeline = { name: 'pipeline', command: './pipeline.sh', pipeline: true }

      expect(yield* verify([tool, { name: 'database', command: 'true' }, pipeline])).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/The checks database and pipeline need Docker/u)
      })
      expect(here.memory.ran.flatMap(({ name }) => name ?? [])).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('whose Docker never answers fails a check that needs it by name, once the wait is over', () =>
    Effect.gen(function* () {
      const { sandbox, verify } = yield* project({ main: named, feature: {} }, { docker: 'hangs' })

      const outcome = yield* verify([{ name: 'containers', command: 'docker ps' }], {
        sandbox: { ...sandbox, dockerReadyWithin: '1 second' }
      })

      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/The check containers needs Docker/u)
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('with Docker runs a check that needs it', () =>
    Effect.gen(function* () {
      const { verify } = yield* project({ main: named, feature: {} }, { docker: true })

      expect((yield* verify([{ name: 'containers', command: 'docker ps' }])).evidence?.head.checks).toMatchObject([
        { status: 'passed', outputTail: 'docker ps\n' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is carried on in by the checks a stopped Runner left, until the base branch changes it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { here, repository, sandbox, verify } = yield* project({ main: built('FROM base\n'), feature: {} }, {})
      const gate = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-gate-' })}/open`

      const gated = {
        name: 'gated',
        command: `echo begun; while [ ! -e ${gate} ]; do sleep 0.1; done; echo done`
      }

      const timesRun = () => here.memory.ran.filter(({ name }) => name === gated.name).length

      const stopped = Effect.gen(function* () {
        const before = timesRun()
        const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })
        const running = yield* Effect.forkChild(verify([gated], { sandbox: { ...sandbox, environments } }))

        yield* Effect.sleep('20 millis').pipe(
          Effect.repeat({ while: () => timesRun() === before }),
          Effect.raceFirst(Effect.andThen(Fiber.join(running), Effect.die('the check never ran')))
        )
        yield* environments.leave(checkedWorkId)
        yield* Fiber.interrupt(running)

        const [left] = yield* here.engine.list({ kind: 'check' })

        return yield* Effect.fromNullishOr(left)
      })

      const { id: carriedOn } = yield* stopped
      yield* fs.writeFileString(gate, '')

      expect((yield* verify([gated])).evidence?.head.checks).toMatchObject([
        { status: 'passed', outputTail: 'begun\ndone\n' }
      ])
      // The build's and the checks'.
      expect(here.removed).toEqual([expect.any(String), carriedOn])

      yield* fs.remove(gate)
      const { id: outdated } = yield* stopped
      yield* runCommand('git', ['-C', repository.url, 'update-ref', 'refs/heads/main', repository.other])
      yield* fs.writeFileString(gate, '')

      expect((yield* verify([gated])).status).toBe('completed')
      // It, and then a build's and the checks'.
      expect(here.removed[2]).toBe(outdated)
      expect(here.removed).toHaveLength(5)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves what was shown in another image to be shown again', () =>
    Effect.gen(function* () {
      const { here, verify } = yield* project({ main: named, feature: {} }, {})
      const first = yield* verify([tool])

      const before = here.removed.length
      yield* verify([tool], passedIn(first.evidence?.head.setup))
      expect(here.removed).toHaveLength(before)
      yield* verify([tool], passedIn('of the default image'))
      expect(here.removed).toHaveLength(before + 1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves what was shown to be shown again once the base branch changes a file its Dockerfile may copy', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const { here, repository, verify } = yield* project(
        { main: built('FROM base\nCOPY app/VERSION /version\n'), feature: {} },
        {}
      )

      const passed = passedIn((yield* verify([tool])).evidence?.head.setup)
      const git = (...args: readonly string[]) => runCommand('git', ['-C', repository.url, ...args])

      const before = here.removed.length
      yield* verify([tool], passed)
      expect(here.removed).toHaveLength(before)

      yield* git('checkout', '--quiet', 'main')
      yield* fs.writeFileString(`${repository.url}/app/VERSION`, '2\n')
      yield* git(
        '-c',
        'user.name=Kitman',
        '-c',
        'user.email=kitman@example.test',
        'commit',
        '--quiet',
        '-am',
        'version'
      )

      expect((yield* verify([tool], passed)).evidence?.head.checks).toMatchObject([
        { status: 'passed', outputTail: 'of the project\n' }
      ])
      // The Environment that built the image anew, and the one that ran the check.
      expect(here.removed).toHaveLength(before + 2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('needs Git LFS only for a repository that has its objects', () =>
    Effect.gen(function* () {
      const { here, verify } = yield* project(
        { main: named, feature: {} },
        { lacks: ['git-lfs'], packageManager: 'apt-get' }
      )

      expect((yield* verify([tool])).status).toBe('completed')
      const before = here.removed.length

      expect(yield* verify([tool]).pipe(withLfsObject)).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(
          /missing `git-lfs`\..*\nRUN apt-get update && apt-get install -y git-lfs\n/su
        )
      })
      expect(here.removed).toHaveLength(before)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
