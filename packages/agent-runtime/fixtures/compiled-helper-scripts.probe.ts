import * as BunServices from '@effect/platform-bun/BunServices'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { homedir } from 'node:os'
import { dockerCheckDaemon } from '../src/check-docker'
import { dockerContainerRunner, startDockerSandbox } from '../src/docker-sandbox'
import { helperScriptPath } from '../src/helper-scripts'
import { pipelineDaemon } from '../src/verification-executor'

/**
 * The CLI, or with `probe` a pipeline check's daemon in srt and a docker sandbox, each with an allowlisted network,
 * against the `docker` on PATH. It prints how each ended, the check's half-close encoder and
 * where the scripts of an Environment's link probe are.
 */
const outcome = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.exit(effect).pipe(
    Effect.map(exit => (Exit.isSuccess(exit) ? 'started' : `failed: ${Exit.isFailure(exit) ? String(exit.cause) : ''}`))
  )

const network = { hosts: ['registry.example.com'] }

const program = Effect.gen(function* () {
  let halfCloseEncoder: readonly string[] = []

  const checkDocker = yield* outcome(
    pipelineDaemon(
      {
        id: 'check-probe',
        backend: 'srt',
        platform: 'linux',
        postgres: undefined,
        network,
        docker: dockerCheckDaemon({
          runnerId: 'runner-probe',
          replicaId: 'replica-probe',
          image: yield* Config.String('KITMAN_RUNNER_CHECK_DOCKER_IMAGE').pipe(
            Config.withDefault('docker@sha256:probe')
          ),
          registryImage: yield* Config.String('KITMAN_RUNNER_CHECK_REGISTRY_IMAGE').pipe(
            Config.withDefault('registry@sha256:probe')
          )
        })
      },
      'probe'
    ).pipe(
      Effect.tap(daemon =>
        Effect.sync(() => {
          if (daemon.route.kind === 'relay') halfCloseEncoder = daemon.route.encoder
        })
      ),
      Effect.scoped
    )
  )

  const dockerSandbox = yield* outcome(
    startDockerSandbox({
      docker: { containers: yield* dockerContainerRunner, image: 'agent@sha256:probe' },
      runnerId: 'runner-probe',
      attemptId: 'attempt-probe',
      policy: { writablePaths: [], readDeniedPaths: [], readAllowedPaths: [], network, environment: {} },
      workspace: '/workspace',
      configDir: `${homedir()}/probe-config`
    }).pipe(Effect.scoped)
  )

  const linkProbe = yield* Effect.forEach(['unresolved-dependencies.ts', 'jsonc.ts'] as const, helperScriptPath)

  return { checkDocker, dockerSandbox, halfCloseEncoder, linkProbe }
})

if (process.argv[2] === 'probe')
  process.stdout.write(
    `${encodeJsonStringSync(await Effect.runPromise(program.pipe(Effect.provide(BunServices.layer))))}\n`
  )
else await import('../../../apps/cli/src/index')
