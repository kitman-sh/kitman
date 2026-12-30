import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine, type EngineValue } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { makeEnvironmentSnapshots } from '@kitman/agent-runtime/environment-snapshots'
import { runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { verifyingOn } from './checks-in-vm.test-support'
import { checkedWork, smallBudget } from './environment-checks.test-support'
import { EngineFilesUnderTest, Machines, kitmanImage } from './environments.test-support'
import { hostBehindAuthority } from './trusted-host.test-support'
import { freePort } from './user-unit'

const projectWithPostgres = {
  'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { setup: 'docker info --format installed' },
  checks: { docker: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['docker'] }] }
})
`
}

/** The line of a PEM block that no other has: it holds the serial number of a certificate, or a part of a key. */
const ownLine = (pem: string) => pem.trim().split('\n')[1] ?? ''

/**
 * Runs Verifications whose Egress finds `trusted.test` on this machine, behind a certificate of their Runner's
 * authority. `held` says what of the authority the files of each Environment had once it was saved, or else as it was
 * removed, and `containers` which its Docker ran before and after it came to trust the certificate.
 *
 * Kitman tries a snapshot in an Environment of its own before it uses it. Here that one is not started, as it takes
 * GitHub's runners a third of the time: `environments-snapshots.test.ts` has a real one, and what starts from this
 * snapshot does so in `environments-certificate-snapshot-starts.test.ts`.
 */
export const verificationsBehindAuthority = Effect.fnUntraced(function* ({
  snapshots: keepsSnapshots
}: {
  readonly snapshots: boolean
}) {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const machines = yield* Machines
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' })
  const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const authorityDirectory = `${directory}/authority`
  const madeAt = Math.floor((yield* Clock.currentTimeMillis) / 1000)
  const authority = yield* runnerAuthority(authorityDirectory)
  const { port, digest } = yield* hostBehindAuthority('trusted.test', authority)
  const egressFiles = egressFilesIn(`${directory}/egress`)
  yield* fs.makeDirectory(egressFiles.directory)

  yield* startEgress({
    files: egressFiles,
    authorities: authorityDirectory,
    port: yield* freePort(`egress-${runnerId}`),
    lookup: host => (host === 'trusted.test' ? Effect.succeed(['127.0.0.1']) : machineLookup(host)),
    // The server listens on this machine's loopback, which Egress otherwise never reaches.
    addressGuard: { allowedDomains: ['127.0.0.1'] },
    report: () => Effect.void
  })

  const engine = Context.get(yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))), Engine)

  const held: { readonly kind: string; readonly certificate: boolean; readonly key: boolean }[] = []
  const containers: { readonly before: string; readonly after: string }[] = []

  const asRoot = (environment: string, script: string) => Effect.orDie(machines.shell(environment, script, '0'))

  /** Which of the authority's certificate and key a file of the Environment holds. */
  const heldIn = (environment: string) => {
    const [certificate, key] = [ownLine(authority.certificate), ownLine(authority.key)]

    // One pass for both, over the files written since the authority was made: no older one can hold it, and those of the
    // image take GitHub's runners half a minute. A VM's clock may be a little behind.
    return asRoot(
      environment,
      `find / \\( -path /proc -o -path /sys \\) -prune -o -type f -newerct '@${madeAt - 60}' -print0 | xargs -0r grep -hosaF -e '${certificate}' -e '${key}' | sort -u`
    ).pipe(Effect.map(found => ({ certificate: found.includes(certificate), key: found.includes(key) })))
  }

  const running = (environment: string) =>
    asRoot(
      environment,
      "! command -v docker >/dev/null || docker ps --quiet | xargs -r docker inspect --format '{{.Id}} {{.State.StartedAt}}'"
    )

  const saved = new Set<string>()
  const untried = new Set<string>()

  const holds = (environment: string, kind: string) =>
    Effect.map(heldIn(environment), found => void held.push({ kind, ...found }))

  const watched: EngineValue = {
    ...engine,
    save: (environment, file) =>
      Effect.gen(function* () {
        yield* engine.save(environment, file)
        // Not before: what it reads would stay in the memory that is saved.
        yield* holds(environment, 'saved')
        saved.add(environment)
      }),
    restore: (file, spec) =>
      spec.work.kind === 'preparation'
        ? Effect.sync(() => {
            const id = `untried-${SecureRandom.uuidV4Unsafe()}`
            untried.add(id)

            return { id, runnerId, work: spec.work, state: 'created' as const }
          })
        : engine.restore(file, spec),
    start: environment => (untried.has(environment) ? Effect.void : engine.start(environment)),
    trust: (environment, certificate) =>
      Effect.gen(function* () {
        const before = yield* running(environment)
        yield* engine.trust(environment, certificate)
        containers.push({ before, after: yield* running(environment) })
      }),
    remove: environment =>
      Effect.gen(function* () {
        if (untried.has(environment)) return
        const listed = (yield* engine.list({ runnerId })).find(({ id }) => id === environment)

        if (listed?.state === 'running' && !saved.has(environment)) yield* holds(environment, listed.work.kind)

        yield* engine.remove(environment)
      })
  }

  const snapshotDirectory = `${files.snapshots}/${runnerId}`
  const snapshots = yield* makeEnvironmentSnapshots({ directory: snapshotDirectory })

  const { verify } = yield* verifyingOn(watched, {
    files,
    image: yield* kitmanImage,
    runnerId,
    ...(keepsSnapshots ? { snapshots } : undefined),
    hosts: [`trusted.test:${port}`],
    authorityDirectory
  })

  return {
    verify,
    /** The snapshot its Environments start from: of a base branch with a Postgres, which has no certificate. */
    snapshot: {
      name: 'certificate',
      store: snapshotDirectory,
      project: projectWithPostgres,
      first: (origin: Parameters<typeof checkedWork>[0]) =>
        verify(checkedWork(origin, []), {
          budget: smallBudget,
          resolveChecks: () => Effect.succeed({ checks: [{ name: 'first', command: 'true' }] })
        })
    },
    held,
    containers,
    host: `trusted.test:${port}`,
    digest,
    left: engine.list({ runnerId })
  }
})
