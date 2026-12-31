import { agentStepExecutor } from '@kitman/agent-runtime/agent-step-executor'
import { dockerCheckDaemon } from '@kitman/agent-runtime/check-docker'
import { type CheckEnvironments, makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { dockerCheckPostgres } from '@kitman/agent-runtime/check-postgres'
import { runCommand } from '@kitman/agent-runtime/command'
import type { EngineValue, EnvironmentImage } from '@kitman/agent-runtime/environment/engine'
import type { EngineFiles } from '@kitman/agent-runtime/environment/engine-files'
import type { EnvironmentSnapshots } from '@kitman/agent-runtime/environment-snapshots'
import { runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import {
  afterMergeRunner,
  type EnvironmentSandbox,
  verificationExecutor
} from '@kitman/agent-runtime/verification-executor'
import type { AgentStepWorkUnit, VerificationWorkUnit } from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Runs Verifications on this machine as a Runner of its own does, in `vm` on `engine` or in `srt`, and base syncs that
 * need no agent, with their `after-merge` in `vm`.
 */
export const verifyingOn = Effect.fnUntraced(function* (
  engine: EngineValue,
  {
    files,
    image,
    runnerId,
    environments,
    snapshots,
    hosts = [],
    authorityDirectory
  }: {
    files: EngineFiles
    image: EnvironmentImage
    runnerId: string
    environments?: CheckEnvironments
    snapshots?: EnvironmentSnapshots
    hosts?: readonly string[]
    /** Where the Runner keeps its authority; a directory of these tests' own by default. */
    authorityDirectory?: string
  }
) {
  const fs = yield* FileSystem.FileSystem
  const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checks-' })
  const kitmanConfigDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checks-config-' })
  const apiUrl = 'https://kitman.test'

  const srt = {
    backend: 'srt',
    apiUrl,
    runner: {
      workRoot: rootDir,
      bundleCache: `${kitmanConfigDir}/bundles`,
      kitmanConfigDir,
      authStore: `${kitmanConfigDir}/auth.json`
    }
  } as const

  const vm: EnvironmentSandbox = {
    backend: 'vm',
    apiUrl,
    hosts,
    engine,
    files,
    image,
    runnerId,
    environments: environments ?? makeCheckEnvironments({ engine, runnerId, noteKey: 'note-key' }),
    certificate: Effect.map(
      runnerAuthority(authorityDirectory ?? `${kitmanConfigDir}/authority`),
      ({ certificate }) => certificate
    ),
    ...(snapshots === undefined ? undefined : { snapshots }),
    otherwise: srt
  }

  const verify = (
    work: VerificationWorkUnit,
    options: Pick<
      Parameters<typeof verificationExecutor>[0],
      | 'budget'
      | 'environmentBudget'
      | 'checkHistory'
      | 'checkTimeout'
      | 'registryPush'
      | 'resolveChecks'
      | 'revokedSecrets'
      | 'revocationEvery'
    > & {
      readonly in?: 'srt' | 'vm'
      /** Has a `build` with `platforms` run in `vm`, wherever the rest does. */
      readonly imageBuildsInVm?: boolean
    } = {}
  ) => {
    const { in: backend = 'vm', imageBuildsInVm = false, ...rest } = options

    return verificationExecutor({
      rootDir,
      known: () => Effect.succeed([]),
      sandbox: backend === 'vm' ? vm : srt,
      postgres: dockerCheckPostgres(runnerId, 'replica-1'),
      docker: dockerCheckDaemon({ runnerId, replicaId: 'replica-1', image, registryImage: image }),
      ...(imageBuildsInVm ? { imageBuilds: () => Effect.succeed(vm) } : undefined),
      ...rest
    })(work)
  }

  const sync = (work: AgentStepWorkUnit) =>
    agentStepExecutor({
      rootDir,
      heartbeat: () => Effect.die('a sync that needs no agent asked for a heartbeat'),
      runAgent: (_work, _worktree, session) => Effect.die(new Error((session.notes ?? []).join('\n'))),
      runAfterMerge: afterMergeRunner(vm)
    })(work).pipe(Effect.provide(Compression.layer))

  return { verify, sync }
})

/**
 * Watches this machine's own Docker, and gives in `made` what `mine` names of the containers, networks and volumes it
 * made since. A network of the watch's own, made first and last, shows that it saw everything between.
 */
export const machineDockerWatch = Effect.fnUntraced(function* (mine: readonly string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const made: string[] = []

  const events = yield* spawner.spawn(
    ChildProcess.make('docker', [
      'events',
      ...['container', 'network', 'volume'].flatMap(type => ['--filter', `type=${type}`]),
      '--filter',
      'event=create',
      '--format',
      '{{.Type}} {{index .Actor.Attributes "name"}} {{.Actor.ID}}'
    ])
  )

  yield* Effect.forkScoped(
    Stream.runForEach(Stream.splitLines(Stream.decodeText(events.stdout)), line =>
      Effect.sync(() => void made.push(line))
    )
  )

  const control = `kitman-watch-${mine.join('-')}`

  const seen = (count: number) =>
    Effect.gen(function* () {
      yield* runCommand('docker', ['network', 'create', control])
      yield* runCommand('docker', ['network', 'rm', control])

      return made.filter(line => line.includes(control)).length >= count
    }).pipe(
      Effect.repeat({ until: enough => enough, schedule: Schedule.spaced('200 millis') }),
      Effect.timeout('30 seconds')
    )

  yield* seen(1)

  const madeSince = Effect.gen(function* () {
    yield* seen(made.filter(line => line.includes(control)).length + 1)

    return made.filter(line => !line.includes(control) && mine.some(name => line.includes(name)))
  })

  return { made: madeSince }
})

/** Ends the Docker of the Environment it runs in, from a container that sees the Environment's processes. */
export const killDocker = `docker info >/dev/null || exit 1
(cd / && tar -chf - usr/bin/dash lib*/ld-linux-* lib/*-linux-gnu/libc.so.6) | docker import - tools >/dev/null
for process in /proc/[0-9]*; do
  if [ "$(cat "$process/comm" 2>/dev/null)" = dockerd ]; then daemon=\${process#/proc/}; fi
done
docker run --rm --privileged --pid=host --network=none tools /usr/bin/dash -c "kill -9 $daemon"
i=0
while docker info >/dev/null 2>&1; do i=$((i + 1)); [ $i -lt 50 ] || exit 9; sleep 0.1; done
echo no Docker`
