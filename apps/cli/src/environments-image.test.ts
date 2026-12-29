import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { CheckPostgresImage } from '@kitman/agent-runtime/check-postgres-container'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { checkOutInside, copyIn } from './checkout.test-support'
import { machineDockerWatch } from './checks-in-vm.test-support'
import { CliError } from './errors'
import { checkedWork, usesPostgres, verifications } from './environment-checks.test-support'
import {
  EngineFilesUnderTest,
  dockerObstacle,
  environmentWith,
  images,
  kitmanImage,
  realEngineTests
} from './environments.test-support'

/** Waits for the image's own Docker, makes an image from files the Environment has, and runs it on Docker's network. */
const dockerRun = `i=0
until docker info >/dev/null 2>&1; do i=$((i + 1)); [ $i -lt 60 ] || exit 9; sleep 1; done
tar -C / -c bin/busybox lib | docker import - local >/dev/null
docker run --rm local /bin/busybox sh -c 'echo hello from $(/bin/busybox hostname -i | /bin/busybox cut -d. -f1)'`

/** A shell in an Environment of Kitman's own image whose Docker has `alpine`, `arm64` and `binfmt`, as it reaches no registry. */
const environmentWithArm64Image = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-arm64-' })
  const loaded = { alpine: images.alpine, arm64: images.alpineArm64, binfmt: images.binfmt }

  for (const [name, image] of Object.entries(loaded)) {
    yield* runCommand('docker', ['pull', '--quiet', image])
    yield* runCommand('docker', ['save', '--output', `${directory}/${name}.tar`, image])
  }

  const target = '/mnt/images'
  const shell = yield* environmentWith(yield* kitmanImage, { env: {}, mounts: [{ source: directory, target }] })

  // An image saved by its digest has no name.
  const load = Object.keys(loaded).map(
    name => `docker tag "$(docker load -qi ${target}/${name}.tar | sed 's/^Loaded image[^:]*: //')" ${name}`
  )

  yield* shell(['set -e', ...load].join('\n')).pipe(
    Effect.filterOrFail(
      ({ exit }) => exit !== undefined && 'exitCode' in exit && exit.exitCode === 0,
      ({ output }) => new CliError({ message: `the images were not loaded: ${output}` })
    )
  )

  return shell
})

/** Mounts binfmt_misc in the Environment itself: what is registered in a container's own mount ends with the container. */
const mountBinfmt = `docker run --rm --privileged --pid=host alpine \
  nsenter -t 1 -m -- mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc`

const registerArm64 = 'docker run --rm --privileged binfmt --install arm64'

const arm64Container = 'docker run --rm --platform linux/arm64 arm64 uname -m'

/** Runs a container from files the Environment has, as it reaches no registry. */
const containerRun = `tar -chC / $(ldd /bin/sh | grep -o '/[^ ]*') bin/sh 2>/dev/null | docker import - local >/dev/null
docker run --rm local /bin/sh -c 'echo hello'`

/** Makes a repository of 2,000 files and two commits, with a program, a link and a name with a space, reading no Git settings. */
const generatedRepository = `export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q "$0" && cd "$0"
commit() { git add --all && git -c user.name=Kitman -c user.email=kitman@example.invalid commit -q -m "$1"; }
for directory in $(seq 20); do
  mkdir "$directory"
  for file in $(seq 100); do echo "$directory $file" >"$directory/$file.txt"; done
done
commit first
echo changed >1/1.txt
echo 'a b' >'a name.txt'
printf '#!/bin/sh\\n' >program && chmod +x program
ln -s 1/1.txt link
commit second`

/** Prints a checkout's commit, and one hash of each file's kind, name and content, and of which are programs. */
const checkoutContents = `git rev-parse HEAD
find . -name .git -prune -o ! -type d -printf '%y %p %l\\n' -type f -exec sha256sum {} + -perm -u=x -printf 'program %p\\n' | LC_ALL=C sort | sha256sum`

/** What mise finds a checkout to name, of tools it could not have fetched. */
const versionFiles = `mkdir -p /tmp/checkout && cd /tmp/checkout
echo 26.15.1 >.nvmrc
echo 3.14.11 >.python-version
echo 1.5.0 >.bun-version
printf '[tools]\\njq = "1.8.2"\\n' >mise.toml
MISE_OFFLINE=1 mise ls --current --no-header | awk '{ print $1, $2 }'`

const tables = `docker run --rm --network host ${CheckPostgresImage} psql "$POSTGRES_URL" --tuples-only --no-align --quiet --command`

realEngineTests(it => {
  it.effect(
    "boots Kitman's own image, built here, with Docker, Git LFS and mise ready for a normal user",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const engine = yield* Engine

        const { id } = yield* Effect.acquireRelease(
          engine.create({
            runnerId: 'runner-1',
            work: { kind: 'other' },
            image: yield* kitmanImage,
            cpus: 2,
            memory: GiB.make(2)
          }),
          environment => Effect.orDie(engine.remove(environment.id))
        )

        const shell = (script: string) =>
          Effect.flatMap(engine.run(id, { command: ['sh', '-c', script] }), command => readCommandOutput(command))

        const succeeds = { exit: { exitCode: 0 } }

        yield* engine.start(id)

        expect(yield* shell('docker info >/dev/null 2>&1 && id -un')).toMatchObject({
          output: 'kitman\n',
          ...succeeds
        })
        expect(yield* shell(containerRun)).toMatchObject({ output: 'hello\n', ...succeeds })
        expect(yield* shell('git lfs version')).toMatchObject({
          output: expect.stringMatching(/^git-lfs\/\d/u),
          ...succeeds
        })
        expect(yield* shell('mise --version')).toMatchObject({
          output: expect.stringMatching(/^\d+\.\d+\.\d+ linux-/u),
          ...succeeds
        })
        expect(yield* shell('docker buildx version && docker compose version')).toMatchObject(succeeds)
        expect(yield* shell(versionFiles)).toMatchObject({
          output: 'bun 1.5.0\njq 1.8.2\nnode 26.15.1\npython 3.14.11\n',
          ...succeeds
        })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'brings a checkout into an Environment as its `.git` and a checkout inside, whole and with a clean `git status`',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checkout-' })
        yield* runCommand('bash', ['-ec', generatedRepository, directory])

        const engine = yield* Engine

        const { id } = yield* Effect.acquireRelease(
          engine.create({
            runnerId: 'runner-1',
            work: { kind: 'other' },
            image: yield* kitmanImage,
            cpus: 2,
            memory: GiB.make(2)
          }),
          environment => Effect.orDie(engine.remove(environment.id))
        )

        yield* engine.start(id)

        const machine = { files: yield* EngineFilesUnderTest, name: id }
        const to = '/home/kitman/project'

        for (const [program = '', ...args] of [
          copyIn(machine, { directory, entry: '.git', to }),
          checkOutInside(machine, to)
        ])
          yield* runCommand(program, args)

        const inside = (script: string) =>
          Effect.flatMap(engine.run(id, { command: ['sh', '-c', script], cwd: to }), command =>
            readCommandOutput(command)
          )

        expect(yield* inside('git status --porcelain')).toMatchObject({ output: '', exit: { exitCode: 0 } })
        expect(yield* inside('git ls-files | wc -l')).toMatchObject({ output: '2003\n' })
        expect(yield* inside(checkoutContents)).toMatchObject({
          output: yield* runCommand('sh', ['-c', checkoutContents], { cwd: directory }),
          exit: { exitCode: 0 }
        })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect('runs `docker run` inside an Environment', () =>
    Effect.gen(function* () {
      const engine = yield* Engine

      const { id } = yield* Effect.acquireRelease(
        engine.create({
          runnerId: 'runner-1',
          work: { kind: 'other' },
          image: images.docker,
          cpus: 2,
          memory: GiB.make(2)
        }),
        environment => Effect.orDie(engine.remove(environment.id))
      )

      yield* engine.start(id)
      const command = yield* engine.run(id, { command: ['sh', '-c', dockerRun] })

      expect(yield* readCommandOutput(command)).toMatchObject({
        output: 'hello from 172\n',
        exit: { exitCode: 0 }
      })
    })
  )

  it.effect(
    'runs a linux/arm64 container under emulation in an Environment, once binfmt_misc is mounted and QEMU registered',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const shell = yield* environmentWithArm64Image
        const succeeds = { exit: { exitCode: 0 } }

        expect((yield* shell(`${arm64Container} 2>&1`)).output).toContain('exec format error')
        expect(yield* shell(mountBinfmt)).toMatchObject(succeeds)
        expect(yield* shell(registerArm64)).toMatchObject(succeeds)
        expect(yield* shell(arm64Container)).toMatchObject({ output: 'aarch64\n', ...succeeds })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "gives a Verification's checks a Postgres from Docker Hub in their Environment, empty again for the baseline, makes nothing in this machine's Docker, and refuses a registry that is not listed",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left, runnerId } = yield* verifications
        const id = `postgres-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
        const madeHere = yield* machineDockerWatch([id, runnerId])

        const outcome = yield* verify(
          { ...checkedWork(yield* checkedOrigin(usesPostgres), []), id },
          {
            resolveChecks: () =>
              Effect.succeed({
                checks: [
                  { name: 'before', command: 'wc -l <../images-at-setup' },
                  {
                    name: 'database',
                    command: `${tables} "select count(*) from pg_tables where schemaname = 'public'" && ${tables} 'create table written (at vector(3))'`
                  },
                  { name: 'again', command: `${tables} 'select count(*) from written'` },
                  { name: 'none', command: 'echo "${POSTGRES_URL-none}"' },
                  { name: 'pulled', command: 'docker image ls --digests --no-trunc' },
                  { name: 'unlisted', command: `docker pull ${images.alpine}` }
                ]
              })
          }
        )

        expect(outcome.failureSummary).toBeUndefined()

        const expected = [
          // The heading alone.
          { name: 'before', status: 'passed', outputTail: '1\n' },
          { name: 'database', status: 'passed', outputTail: '0\n' },
          { name: 'again', status: 'passed', outputTail: '0\n' },
          { name: 'none', status: 'passed', outputTail: 'none\n' },
          {
            name: 'pulled',
            status: 'passed',
            outputTail: expect.stringMatching(
              new RegExp(`^pgvector/pgvector +.*${CheckPostgresImage.split('@')[1]}`, 'mu')
            )
          },
          {
            name: 'unlisted',
            status: 'failed',
            outputTail: expect.stringMatching(
              /request to https:\/\/mirror\.gcr\.io\S+ 403 Forbidden\nDocker was refused mirror\.gcr\.io/su
            )
          }
        ]

        expect(outcome.evidence?.head.checks).toMatchObject(expected)
        expect(outcome.evidence?.baseline?.checks.slice(1, 3)).toMatchObject(expected.slice(1, 3))
        expect(yield* madeHere.made).toEqual([])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    "builds and starts a pipeline check's container in its Environment, leaves none for the baseline's, and makes nothing in this machine's Docker",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left, runnerId } = yield* verifications
        const id = `pipeline-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
        const madeHere = yield* machineDockerWatch([id, runnerId])

        const origin = yield* checkedOrigin({
          main: { Dockerfile: 'FROM alpine:3.22\nRUN echo built >/built\n' },
          feature: {}
        })

        const starts =
          'docker build --quiet --tag app . >/dev/null && docker run --detach --name app --volume data:/data app sleep 600 >/dev/null && docker exec app cat /built'

        const outcome = yield* verify(
          { ...checkedWork(origin, []), id },
          {
            resolveChecks: () =>
              Effect.succeed({
                checks: [
                  { name: 'passes', command: starts, pipeline: true },
                  { name: 'fails', command: `${starts}; ! cat feature.txt`, pipeline: true },
                  { name: 'after', command: 'docker ps --all --quiet; docker volume ls --quiet' }
                ]
              })
          }
        )

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'passes', status: 'passed', outputTail: 'built\n' },
          { name: 'fails', status: 'failed', outputTail: 'built\nnew\n' },
          { name: 'after', status: 'passed', outputTail: '' }
        ])
        expect(outcome.evidence?.baseline?.checks).toMatchObject([
          { name: 'fails', status: 'passed', outputTail: expect.stringMatching(/^built\n/u) },
          { name: 'after', status: 'passed' }
        ])
        expect(yield* madeHere.made).toEqual([])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
