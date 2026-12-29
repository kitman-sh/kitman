import { redactedOutputTail } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import type * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import type { ChildProcessSpawner } from 'effect/process'
import { systemBundles } from './certificate-trust'
import { needsDocker } from './docker-command'
import type { CheckEnvironments } from './check-environments'
import type { EnvironmentReports } from './environment-reports'
import {
  CheckEnvironmentLost,
  endedBy,
  environmentRoot,
  type EnvironmentShell,
  lost,
  partBytes
} from './environment-shell'
import {
  EngineRefused,
  type EngineValue,
  EnvironmentImage,
  type EnvironmentNetwork,
  type EnvironmentPath,
  type EnvironmentSpec
} from './environment/engine'
import type { EngineFiles } from './environment/engine-files'

/** The image a project's base branch names for its Environments. */
export type ProjectImage =
  | { readonly image: EnvironmentImage }
  | {
      /** From the checkout's root. */
      readonly dockerfile: string
      /** Names the base branch's files, which the Dockerfile is built with: the same ones make the image once. */
      readonly tree: string
      /** A directory that holds those files, made when they are needed. */
      readonly files: Effect.Effect<
        string,
        CheckEnvironmentLost,
        FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
      >
    }

/** Names what a project's image is made of, before any build: a Dockerfile may copy any file of its tree. */
export const projectImageName = (project: ProjectImage) =>
  'image' in project ? project.image : `${project.dockerfile}@${project.tree}`

/** The project's own image cannot be used as the base branch states it, and will not be until that changes. */
export class ProjectImageRefused extends Data.TaggedError('ProjectImageRefused')<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

const refuse = (reason: string) => new ProjectImageRefused({ reason })

const nameOf = (project: ProjectImage) =>
  'image' in project ? `The project's image ${project.image}` : `The project's image, built from ${project.dockerfile},`

const registryOf = (image: string) => {
  const [first = '', ...rest] = image.split('/')

  return rest.length > 0 && /[.:]|^localhost$/u.test(first) ? first : 'docker.io'
}

const machinePlatform = `linux/${process.arch === 'x64' ? 'amd64' : process.arch}`

const problemReason = (project: ProjectImage, { image: problem, reason }: EngineRefused) => {
  switch (problem) {
    case undefined:
      return undefined
    case 'needs_login':
      return `${nameOf(project)} is in a registry that asks for a login, or does not exist there${'image' in project ? `: ${registryOf(project.image)}` : ''}. Kitman has no login for a project's image. Name one that anyone may pull. The registry said: ${reason}`
    case 'other_platform':
      return `${nameOf(project)} is for another CPU architecture or system than this Runner's, ${machinePlatform}. Name the digest of an image for ${machinePlatform}, or of one for several platforms with it. The Engine said: ${reason}`
    case 'no_shell':
      return `${nameOf(project)} is missing a shell, \`sh\`, so Kitman cannot look whether it has the rest it needs: glibc, git, a CA store and a normal user (uid 1000 or higher). Build it from an image with a shell, such as \`FROM debian:stable-slim\`.`
    case 'unusable':
      return `${nameOf(project)} cannot be started: ${reason}`
  }
}

/** A failure to make or start an Environment of `project`'s image: the image's own, or the Runner's, which may pass. */
export const imageFailure = (project: ProjectImage | undefined) =>
  Effect.mapError((error: { readonly message: string }) => {
    const reason = project !== undefined && error instanceof EngineRefused ? problemReason(project, error) : undefined

    return reason === undefined ? endedBy(error) : refuse(reason)
  })

/** What `lookForRequirements` looks for beside `programs`, as a refusal names it, with the packages that have it. */
const essentials = {
  glibc: { name: 'glibc', packages: [] },
  git: { name: 'git', packages: ['git'] },
  ca: { name: 'a CA store', packages: ['ca-certificates'] },
  user: { name: 'a normal user to run as (uid 1000 or higher)', packages: [] }
} as const

/** What Kitman's own scripts run in an Environment, with the package that has each. */
const programs = {
  tar: 'tar',
  setsid: 'util-linux',
  find: 'findutils',
  awk: 'gawk',
  sed: 'sed',
  grep: 'grep'
} as const

const installWith = new Map([
  ['apt-get', 'apt-get update && apt-get install -y'],
  ['dnf', 'dnf install -y'],
  ['microdnf', 'microdnf install -y'],
  ['zypper', 'zypper --non-interactive install'],
  ['pacman', 'pacman -Sy --noconfirm']
])

/** Prints a line for each thing the image it runs in lacks, and for what tells how to add it. */
const lookForRequirements = `has() { command -v "$1" >/dev/null 2>&1; }
glibc=
for loader in /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-aarch64.so.1; do
  [ -e "$loader" ] || continue
  if ! has grep || grep -q GLIBC_PRIVATE "$loader"; then glibc=found; fi
done
[ -n "$glibc" ] || echo 'missing glibc'
for loader in /lib/ld-musl-*; do
  if [ -e "$loader" ]; then echo musl; break; fi
done
has git || echo 'missing git'
store=
for bundle in ${systemBundles.join(' ')}; do
  if [ -s "$bundle" ]; then store=found; fi
done
[ -n "$store" ] || echo 'missing ca'
normal() { [ "$1" -ge 1000 ] 2>/dev/null && [ "$1" -ne 65534 ]; }
uid=$(id -u 2>/dev/null || echo 0)
if ! normal "$uid"; then
  echo 'missing user'
  while IFS=: read -r name _ other _; do
    if normal "$other"; then echo "user $name"; break; fi
  done </etc/passwd
fi
if [ "$uid" != 0 ]; then echo unprivileged; fi
for program in ${Object.keys(programs).join(' ')}; do
  has "$program" || echo "missing $program"
done
has git-lfs || git lfs version >/dev/null 2>&1 || echo 'missing git-lfs'
for manager in ${[...installWith.keys()].join(' ')}; do
  if has "$manager"; then echo "manager $manager"; break; fi
done`

const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** Why an image that `report`, of `lookForRequirements`, is of cannot be used; undefined when it lacks nothing. */
const requirementsRefusal = (project: ProjectImage, report: string, needsGitLfs: boolean) => {
  const lines = report.split('\n')
  const said = (key: string) => lines.find(line => line.startsWith(`${key} `))?.slice(key.length + 1)
  const lacks = (what: string) => lines.includes(`missing ${what}`)
  const lackedEssentials = Object.entries(essentials).flatMap(([what, essential]) => (lacks(what) ? [essential] : []))
  const needed = needsGitLfs ? { ...programs, 'git-lfs': 'git-lfs' } : programs
  const lackedPrograms = Object.entries(needed).filter(([program]) => lacks(program))

  const missing = [...lackedEssentials.map(({ name }) => name), ...lackedPrograms.map(([program]) => `\`${program}\``)]

  if (missing.length === 0) return undefined
  const named = `${nameOf(project)} is missing ${listed(missing)}.`

  if (lacks('glibc'))
    return lines.includes('musl')
      ? `${named} It is an Alpine or other musl image, which Kitman does not run a project in. Run it as a container in the default image instead: remove it from \`sandbox\` in kitman.config.ts, and start it with \`docker run\` in the checks that need it.`
      : `${named} Build it from an image with glibc, such as \`FROM debian:stable-slim\`.`

  const packages = [
    ...lackedEssentials.flatMap(essential => essential.packages),
    ...new Set(lackedPrograms.map(([, name]) => name))
  ]

  const install = installWith.get(said('manager') ?? '')
  const user = said('user')

  const added = [
    ...(packages.length > 0 && lines.includes('unprivileged') ? ['USER root'] : []),
    ...(packages.length === 0
      ? []
      : [install === undefined ? `# Install ${listed(packages)} here.` : `RUN ${install} ${packages.join(' ')}`]),
    ...(lacks('user')
      ? user === undefined
        ? ['RUN useradd --create-home --uid 1000 dev', 'USER dev']
        : [`USER ${user}`]
      : packages.length > 0 && lines.includes('unprivileged')
        ? ["# Then the image's own USER again."]
        : [])
  ]

  return 'image' in project
    ? `${named} Name a Dockerfile in \`sandbox.dockerfile\` instead of the image, with:\nFROM ${project.image}\n${added.join('\n')}`
    : `${named} Add to the end of ${project.dockerfile}:\n${added.join('\n')}`
}

const digestOf = (image: EnvironmentImage) =>
  /([a-f0-9]{64})(?:\.tar)?$/u.exec(image)?.[1] ?? digestSha256(image, 'hex')

const shortHash = (text: string) => digestSha256(text, 'hex').slice(0, 12)

/** What `timeout` exits with for a command it ended. */
const outOfTime = 124

const buildMinutes = 30

/** Builds the Dockerfile $2 with the files in $1/context; ended in there, a build that takes too long keeps its output. */
const buildImage = `cd "$1/context" &&
exec timeout --kill-after=10 ${buildMinutes}m docker buildx build --progress=plain --load --provenance=false --tag kitman-project --file "./$2" .`

/** What a registry says that may give the image when asked again, unlike a step of the Dockerfile that failed. */
const registryTrouble =
  /toomanyrequests|429 Too Many Requests|\b50[0234] (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)/iu

const failedOfRegistry = (output: string) => {
  const reason = output.slice(output.lastIndexOf('ERROR: '))

  return !reason.includes('did not complete successfully') && registryTrouble.test(reason)
}

/** Saves the image as the parts in $1/saved, and prints its digest. */
const saveImage = `set -e
mkdir "$1/saved"
{ docker save kitman-project || : >"$1/failed"; } | split -b ${partBytes} -a 6 -d - "$1/saved/"
[ ! -e "$1/failed" ]
docker image inspect --format '{{.Id}}' kitman-project`

/** Images a repository's base branches still use are kept; what is idle this long and older than those is not. */
const idleAfterMillis = 60 * 60 * 1000

const imagesKept = 3

/** What a build makes its image under. */
export const imageStagingPrefix = '.build-'

/** One build at a time for each repository, so Verifications that start together share it. */
const building = new Map<string, Semaphore.Semaphore>()

export type ProjectImageSpec = {
  readonly engine: EngineValue
  readonly environments: CheckEnvironments
  readonly reports?: EnvironmentReports | undefined
  readonly shell: EnvironmentShell
  readonly files: EngineFiles
  readonly project: ProjectImage
  /** Whether the checkouts have Git LFS objects, which only then need `git-lfs`. */
  readonly needsGitLfs: boolean
  /** The Environment a Dockerfile is built in, which has Docker. */
  readonly builder: Effect.Effect<
    Omit<EnvironmentSpec, 'work' | 'network'>,
    CheckEnvironmentLost,
    FileSystem.FileSystem | Path.Path
  >
  /** What a build may connect to when it starts. */
  readonly network: EnvironmentNetwork
  /** Holds an Environment made with `applied` to what it may connect to from then on. */
  readonly followNetwork: (environment: string, applied: EnvironmentNetwork) => Effect.Effect<void>
  readonly work: { readonly id: string; readonly runId: string; readonly repoBindingId: string }
}

/**
 * The image to boot for a project, which Kitman keeps by digest once built, and the look at what it has: `check` it in
 * its first Environment. An image found lacking before is refused at once.
 */
export const projectImage = (spec: ProjectImageSpec) =>
  Effect.gen(function* () {
    const { engine, environments, shell, project, work } = spec
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const kept = path.join(spec.files.images, 'projects')

    const touched = (file: string) =>
      Effect.gen(function* () {
        const nowSeconds = (yield* Clock.currentTimeMillis) / 1000
        yield* fs.utimes(file, nowSeconds, nowSeconds)

        return true
      }).pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed(false)))

    const keptText = (file: string) =>
      fs.readFileString(file).pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.undefined))

    /** Writes `file` whole, for another Verification may read it meanwhile. */
    const keepText = (file: string, text: string) =>
      Effect.gen(function* () {
        const directory = path.dirname(file)
        yield* fs.makeDirectory(directory, { recursive: true })
        const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: imageStagingPrefix })
        yield* fs.writeFileString(path.join(staging, 'text'), text)
        yield* fs.rename(path.join(staging, 'text'), file)
      }).pipe(Effect.scoped)

    /** Removes the archives of `directory` no base branch used of late, their records, and what a crash left of a build. */
    const removeUnused = (directory: string) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const remove = (name: string) => fs.remove(path.join(directory, name), { recursive: true, force: true })

        const entries = yield* Effect.forEach(yield* fs.readDirectory(directory), name =>
          Effect.map(fs.stat(path.join(directory, name)), ({ mtime }) => ({
            name,
            usedAt: Option.match(mtime, { onNone: () => now, onSome: at => at.getTime() })
          }))
        )

        const archives = entries.filter(({ name }) => name.endsWith('.tar')).toSorted((a, b) => b.usedAt - a.usedAt)
        const builds = entries.filter(({ name }) => name.startsWith(imageStagingPrefix))
        const records = entries.filter(entry => !archives.includes(entry) && !builds.includes(entry))

        for (const { name, usedAt } of [...archives.slice(imagesKept), ...builds])
          if (now - usedAt > idleAfterMillis) yield* remove(name)

        for (const { name } of records) {
          const digest = yield* keptText(path.join(directory, name))

          if (!(yield* fs.exists(path.join(directory, `${digest}.tar`)))) yield* remove(name)
        }
      }).pipe(Effect.catch(({ message }) => Effect.logWarning('project_images_not_removed', message)))

    /** Builds the Dockerfile in an Environment of its own, and gives the image's digest once `directory` has it. */
    const build = (from: Extract<ProjectImage, { readonly dockerfile: string }>, directory: string) =>
      Effect.gen(function* () {
        const { id: workUnitId, ...rest } = work

        const wanted = yield* (
          spec.reports?.want({ kind: 'preparation', repoBindingId: work.repoBindingId }) ?? Effect.undefined
        )

        const id = yield* environments.using(
          { workUnitId, kind: 'preparation' },
          lost(
            engine.create({
              ...(yield* spec.builder),
              work: { kind: 'preparation', workUnitId, ...rest },
              network: spec.network
            })
          ).pipe(Effect.map(environment => environment.id))
        )

        yield* Effect.forkScoped(spec.followNetwork(id, spec.network))
        yield* lost(engine.start(id))
        yield* wanted?.started(id) ?? Effect.void
        // What git has of the base branch is no part of its files.
        yield* shell.bringDirectory(id, yield* from.files, 'context', ['--exclude=./.git'])

        const built = yield* shell
          .executed(id, { command: ['sh', '-c', buildImage, 'sh', environmentRoot, from.dockerfile] })
          .pipe(
            shell.unlessEgressStopped,
            Effect.timeoutOrElse({
              duration: Duration.minutes(buildMinutes + 1),
              orElse: () => new CheckEnvironmentLost({ reason: "the build of the project's image did not end in time" })
            })
          )

        if (built.exitCode !== 0 && failedOfRegistry(built.output))
          return yield* new CheckEnvironmentLost({
            reason: `a registry did not give what ${from.dockerfile} needs: ${redactedOutputTail(built.output, 2_000)}`
          })

        if (built.exitCode !== 0)
          return yield* refuse(
            `The project's image could not be built from the base branch's ${from.dockerfile}${built.exitCode === outOfTime ? `: it took longer than ${buildMinutes} minutes` : ''}. The build may reach Docker Hub and the hosts a check may reach; \`network\` in kitman.config.ts adds others. It ended with:\n${redactedOutputTail(built.output, 2_000)}`
          )

        const digest = /^sha256:([a-f0-9]{64})$/mu.exec(yield* shell.own(id, saveImage, environmentRoot))?.[1]

        if (digest === undefined)
          return yield* new CheckEnvironmentLost({ reason: 'Docker gave no digest of the image it built' })

        const saved = (yield* shell.own(id, 'ls "$1/saved"', environmentRoot)).split('\n').filter(Boolean)
        const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: imageStagingPrefix })
        const archive = path.join(staging, 'image.tar')

        yield* Effect.scoped(
          Effect.gen(function* () {
            const sink = yield* fs.open(archive, { flag: 'w' })

            for (const name of saved) {
              const part: EnvironmentPath = `${environmentRoot}/saved/${name}`
              yield* sink.writeAll(yield* lost(engine.readFile(id, part, partBytes)))
              yield* shell.own(id, 'rm -f "$1"', part)
            }
          })
        )

        yield* fs.rename(archive, path.join(directory, `${digest}.tar`))

        return digest
      }).pipe(Effect.scoped)

    /** The image of a Dockerfile: the one kept for the same files, or else one built now. */
    const built = (from: Extract<ProjectImage, { readonly dockerfile: string }>) => {
      const directory = path.join(kept, work.repoBindingId)
      const permit = building.get(directory) ?? Semaphore.makeUnsafe(1)
      building.set(directory, permit)
      const record = path.join(directory, `${from.tree}-${shortHash(from.dockerfile)}`)
      const archiveOf = (digest: string) => EnvironmentImage.make(path.join(directory, `${digest}.tar`))

      return Effect.gen(function* () {
        const before = yield* keptText(record)

        if (before !== undefined && (yield* touched(archiveOf(before)))) {
          yield* touched(record)

          return archiveOf(before)
        }

        yield* fs.makeDirectory(directory, { recursive: true })
        const digest = yield* build(from, directory)
        yield* keepText(record, digest)
        yield* removeUnused(directory)

        return archiveOf(digest)
      }).pipe(permit.withPermits(1))
    }

    const image = 'image' in project ? project.image : yield* built(project)
    // Its name changes with what is looked for, so another version of Kitman looks again.
    const report = path.join(kept, 'checked', `${digestOf(image)}-${shortHash(lookForRequirements)}`)

    const refuseLacking = (found: string) => {
      const reason = requirementsRefusal(project, found, spec.needsGitLfs)

      return reason === undefined ? Effect.void : Effect.fail(refuse(reason))
    }

    const before = yield* keptText(report)

    if (before !== undefined) yield* refuseLacking(before)

    return {
      image,
      check: (environment: string) =>
        before === undefined
          ? Effect.gen(function* () {
              const found = yield* shell.own(environment, lookForRequirements)
              yield* keepText(report, found)
              yield* refuseLacking(found)
            })
          : Effect.void
    }
  })

/** Exits with 0 once the Environment's Docker answers, and with 1 when there is none; who runs it bounds the wait. */
export const awaitDocker = `command -v docker >/dev/null 2>&1 || exit 1
until docker info >/dev/null 2>&1; do sleep 1; done`

/** A check, and whether Kitman gives it something of the Environment's Docker whatever its command says. */
export type DockerNeed = { readonly name: string; readonly command: string; readonly givenDocker: boolean }

/** Refuses those of `checks` that need Docker, by name, where `answers` says the project's image has none. */
export const refuseWithoutDocker = <E, R>(
  project: ProjectImage,
  checks: readonly DockerNeed[],
  answers: Effect.Effect<boolean, E, R>
) =>
  Effect.gen(function* () {
    const needing = checks.flatMap(({ name, command, givenDocker }) =>
      givenDocker || needsDocker(command) ? [name] : []
    )

    if (needing.length === 0 || (yield* answers)) return

    return yield* refuse(
      `${needing.length === 1 ? 'The check' : 'The checks'} ${listed(needing)} ${needing.length === 1 ? 'needs' : 'need'} Docker, and no Docker answers in the project's image. Have the image start one, or remove the image from \`sandbox\` in kitman.config.ts: the default image has Docker.`
    )
  })
