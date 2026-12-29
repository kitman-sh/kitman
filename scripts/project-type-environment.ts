import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { VmId } from '@kitman/agent-runtime/egress/policy'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { CommandEvent, Engine } from '@kitman/agent-runtime/environment/engine'
import { closedNetwork, engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { environmentImageArchive } from '@kitman/agent-runtime/environment/environment-image'
import * as Clock from 'effect/Clock'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { engineService } from '../apps/cli/src/engine-service.test-support'
import { mediatedMachines } from '../apps/cli/src/mediated-machines.test-support'
import { freePort } from '../apps/cli/src/user-unit'
import type { StepName } from './project-type-table'
import type { ProjectType } from './project-types'
import { runCommand, ScriptError } from './script'

export const projectVm = { cpus: 2, memoryMb: 4096 } as const

const ArchiveManifest = Schema.fromJsonString(Schema.Tuple([Schema.Struct({ Config: Schema.String })]))

/** Kitman's default image, built from this checkout into `archive`; gives the image's id. */
const buildImage = Effect.fnUntraced(function* (archive: string) {
  yield* runCommand(`${import.meta.dir}/platform-images.sh`, ['archive', archive])

  const [{ Config: config }] = yield* Schema.decodeEffect(ArchiveManifest)(
    yield* runCommand('tar', ['-xOf', archive, 'manifest.json'])
  )

  return `sha256:${config.replace(/^blobs\/sha256\//u, '').replace(/\.json$/u, '')}`
})

/** The project's files at its commit, in a directory that goes with the scope. */
const checkout = Effect.fnUntraced(function* ({ repository, commit }: ProjectType) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-project-' })
  const git = (...args: readonly string[]) => runCommand('git', ['-C', directory, ...args])

  yield* git('init', '--quiet')
  yield* git('fetch', '--quiet', '--depth=1', repository, commit)
  yield* git('checkout', '--quiet', 'FETCH_HEAD')

  return directory
})

/** After which a step has failed: some tools look for another way for hours when an address is refused. */
const stepMinutes = 20

const mounted = '/opt/project'

const project = '/home/kitman/project'

/** VMs of Kitman's default image with `type` in them, one after another, on an Engine and Egress of their own. */
export const projectEnvironments = Effect.fnUntraced(function* (type: ProjectType) {
  const fs = yield* FileSystem.FileSystem
  const source = yield* checkout(type)
  const { files } = yield* engineService()
  const archive = environmentImageArchive(files)
  const image = yield* buildImage(archive)
  const machines = mediatedMachines(files.socket)
  const egressFiles = egressFilesIn(yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' }))
  const control = egressControl(egressFiles.socket)
  const engine = yield* Effect.provide(Engine, engineLayer(files.socket, control))
  const contacted = new Set<string>()
  const refused = new Set<string>()
  const closed = new Set<string>()

  const egress = yield* startEgress({
    files: egressFiles,
    authorities: `${egressFiles.directory}/authorities`,
    port: yield* freePort(source),
    lookup: host => {
      contacted.add(host)

      return machineLookup(host)
    },
    report: ({ host, reason }) =>
      Effect.sync(() => {
        if (reason === 'not_allowed' && host !== undefined) refused.add(host)
        else closed.add(`${host ?? 'a connection without a name'} (${reason})`)
      })
  })

  const output = (environment: string, command: string) =>
    Effect.gen(function* () {
      const events = yield* Stream.runCollect(
        engine.follow(
          yield* engine.run(environment, {
            command: ['timeout', '--kill-after=10', `${stepMinutes}m`, 'bash', '-c', command],
            cwd: project
          })
        )
      )

      const decoder = new TextDecoder()

      const said = events.map(
        CommandEvent.$match({
          Output: ({ bytes }) => decoder.decode(bytes, { stream: true }),
          Exited: () => ''
        })
      )

      const [exitCode] = events.flatMap(
        CommandEvent.$match({ Output: () => [], Exited: ({ exit }) => [exit.exitCode] })
      )

      return exitCode === undefined
        ? yield* new ScriptError({ message: `${command} ended without an exit code` })
        : { exitCode, output: said.join('') }
    })

  const fresh = Effect.gen(function* () {
    const machine = yield* machines.create(archive, {
      ...projectVm,
      allowedHosts: closedNetwork.allowedHosts,
      diskVolumes: ['/var/lib/docker'],
      mounts: [{ source, target: mounted, readonly: true }]
    })

    const { mediationMachineId } = yield* machines.start(machine, {
      address: `127.0.0.1:${egress.port}`,
      token: egress.token,
      mediated: true
    })

    const vm = yield* Schema.decodeUnknownEffect(VmId)(mediationMachineId)
    yield* machines.shell(machine, `kitman-environment-ready && cp -r ${mounted} ${project}`)

    const run = (step: StepName, hosts: readonly string[]) =>
      Effect.gen(function* () {
        const command = type.steps.find(each => each.step === step)?.command ?? 'false'
        yield* control.setPolicy(vm, { allowed: hosts, blocked: [], work: { kind: 'other' } })
        contacted.clear()
        refused.clear()
        closed.clear()
        const started = yield* Clock.currentTimeMillis
        const ended = yield* output(machine, command)
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000

        const ran =
          seconds < stepMinutes * 60
            ? ended
            : { ...ended, output: `${ended.output}\nfailed: it did not end in ${stepMinutes} minutes` }

        yield* Console.log(
          [
            `  ${step} exited with ${ran.exitCode} after ${Math.round(seconds)} s; reached ${[...contacted].join(', ') || 'nothing'}; refused ${[...refused, ...closed].join(', ') || 'nothing'}`,
            ...ran.output.trimEnd().split('\n').slice(-12)
          ].join('\n    ')
        )

        return { ...ran, seconds, contacted: [...contacted], refused: [...refused], closed: [...closed] }
      }).pipe(
        Effect.timeoutOrElse({
          duration: `${stepMinutes + 1} minutes`,
          orElse: () => Effect.fail(new ScriptError({ message: `${step} did not stop after ${stepMinutes} minutes` }))
        })
      )

    return { run }
  })

  return { fresh, image, engine: pinnedEngine.version }
})
